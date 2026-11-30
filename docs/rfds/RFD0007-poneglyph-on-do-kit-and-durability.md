# RFD0007: Poneglyph on do-kit and Durability

## Status

Superseded by [RFD0008](RFD0008-fast-state-facts.md) (2026-11-30), which drops graph-wide snapshot reads at the latest write: that is the answer to [question 1](#before-acceptance) this evaluation assumed would be "keep". Kept for its account of today's write rounds and of what do-kit and Durability offer. Nothing in it is built.

Proposal (2026-11-28). An evaluation: nothing in it is built. It needs one decision before any code is written: whether Poneglyph keeps graph-wide snapshot reads ([question 1](#before-acceptance)). The recommendation below assumes it does.

## Summary

Build Poneglyph's storage on [do-kit](https://github.com/leostera/do-kit)'s `ShardedObject`, and keep Poneglyph's transaction protocol on top of it. Each of a graph's 16 owner roots becomes one do-kit sharded object that splits itself by load and by size. That replaces the leaf/router prefix tree, the directory walk on every read and write, the 8 GB accounting and preflight, and the hand-triggered page-by-page split, copy and cutover protocol: about 1,100 of the 5,800 lines in `packages/poneglyph/src/storage/`. The transaction protocol, the owner publication gates and the facade's safe vector stay Poneglyph's, because do-kit has nothing that makes a write across shards visible all at once, and that is what Poneglyph promises. Two changes become possible once splits no longer need epoch fences: read leases go (a shard refuses a cut older than its retention floor instead), and `field + value` lookups get a value index whose entries are ordinary transaction participants, so "who points at X" is at most 16 calls instead of a scan of up to 256 leaves. The ledger itself moves onto [Durability](https://github.com/avenceslau/durability): a transaction becomes a durable operation keyed by its `txId`, and the steps of the protocol become memoized checkpoints. That replaces the ledger's own phase table, recovery alarm, retry loop, payload-mismatch check and client request tokens, about 400 more lines. Durability also gives Poneglyph a change feed it does not have (`DurabilityLog`, flushed to R2) and typed browser push (`DurabilitySocket`). The protocol itself stays Poneglyph's: reservations, publication gates, revisions, the safe vector, and what a fact shard does when it prepares and commits.

Recommended: adopt both, in five slices, each checked against the conformance oracle and measured against the current deployment.

## Context

### What a write does today

`DistributedTransaction.advance` ([`transaction.ts`](../../packages/poneglyph/src/storage/transaction.ts)) drives a committed write through these rounds after the facade hands it to a ledger. A round is one or more Durable Object calls the ledger waits for; "sequential" means one call per owner or entity, one after another.

| Round | Calls | Code |
| --- | --- | --- |
| Owner directory | one per owner, parallel | `planOwners` → `_tree-directory` |
| Route each entity to its leaf | one or more per **distinct entity**, sequential | `planParticipants` → `resolveKeyLeaf` → router nodes |
| Capacity preflight | one per participant, parallel | `preflight` → `_preflight` |
| Entity reservations | one per owner, sequential | `_tree-lock` |
| Prepare | one per participant, parallel | `_prepare` |
| Publication gates | one per owner, sequential | `acquirePublicationGates` → `_tree-gate` |
| Apply | one per participant, parallel | `applyParticipants` → `_commit` |
| Owner publication | one per owner, sequential | `publish` → `_tree-finish` |
| Safe vector | one | `publishSafeVector` → `_publish-vector` |
| Release gates | one per owner, sequential | `releasePublicationGates` |
| Finalize | one per participant, parallel | `finalize` |

A write of two entities on two owners waits on about 16 rounds. Routing is the one that grows with the batch: `planParticipants` awaits `resolveKeyLeaf` inside its loop over facts, once per distinct entity, and there is no route cache across requests (RFD0004, "Routing and directory"). A batch touching 100 entities waits on 100 sequential routing calls before it reaches its first reservation.

### What a query does today

`GraphCoordinatorDO.acquireReadCut` ([`coordinator-facade.ts`](../../packages/poneglyph/src/storage/coordinator-facade.ts)) reads the safe vector from memory, then calls `_tree-read` on every owner root the query touches, all 16 for an unbound clause. Each call is a SQLite write: `GraphTreeDO.beginReadLease` ([`coordinator.ts`](../../packages/poneglyph/src/storage/coordinator.ts)) inserts a lease row. The scan then lists the leaves of each root by walking its router nodes (`listShardLeaves`, [`routing.ts`](../../packages/poneglyph/src/storage/routing.ts)), scans them, and `releaseParallelReadCut` makes another 16 writes to delete the leases. An unbound query costs 32 write transactions before and after its scans. The leases exist for two reasons: an old parent leaf must outlive the readers of its directory epoch after a split, and pruning must not remove versions a reader still needs. Pruning only runs during splits today.

### What a split does today

Nothing splits a leaf on its own. Preflight reports `shouldSplit` once a leaf reaches 5 GB (`SHARD_SPLIT_TRIGGER_BYTES`), and the write is refused with `split-required`; a split happens only when something calls the facade's internal `/_split`, and no Worker route does. (`MAX_SPLITS_PER_WRITE` is declared and unused.) The split fences the whole owner root (`topology_op_id`): `OwnerWrites.reserve` refuses new writes with 423 and `beginReadLease` refuses new reads with 423, so a sixteenth of the graph, and every write that touches it, is unavailable until the split finishes. The copy sends 128-row pages over RPC (`SPLIT_COPY_PAGE_SIZE`), then turns the leaf into a router and keeps the parent read-only until old-epoch leases drain. There is no split by load.

### Measured

| | Value | Where |
| --- | --- | --- |
| Hosted reads, concurrency 128 | about 546 complete reads/s | RFD0004, rollback checkpoint, deployment `b45f2acb` |
| Hosted compound query of 8, native / service binding | p99 333 / 327 ms | RFD0004, "Maintained direct hosted read transport" |
| Local writes, concurrency 32, three waves of 1,000 two-fact transactions | p50 151–184 ms, p99 1,087–1,284 ms | RFD0004, "2026-10-21 local Datalog/mixed-traffic evidence" |
| Local snapshot acquisition, 128 concurrent reads | p99 70–127 ms | RFD0004, graph partition-count sweep |

None of these were measured under the same conditions as do-kit's numbers below; they are the baseline the slices must beat, not a comparison.

## What do-kit provides

Read in the source at `e6a7ded` (`@leostera/do-kit` 0.4.0). Numbers are do-kit's own, measured on Cloudflare (its README and `docs/performance.md`).

| Need | do-kit | Mechanism |
| --- | --- | --- |
| Routing without a directory walk | `sharded(ns, name)` routes each key on the caller, from a map of splits kept in the isolate and the colo cache; a stale map costs one `moved` hop | `ShardedClient.loadCache`/`saveCache`, [`src/sharded/client.ts`](https://github.com/leostera/do-kit/blob/main/src/sharded/client.ts) |
| One entity's facts together | `routeOf(key)`: keys with one route never part, through every split | `ShardedObject.routeOf`, `routeHash` |
| Splits that keep serving | Only writes to the half that moves wait; reads go on. 1 GiB splits in 29.5 s with write p99 359 ms | `split`, `copyAndClaim`, storage snapshot (`durable_object_snapshots`) |
| Splits by load and by size | Above 400 calls/s over 5 s, or at 1 GiB; refuses growth with `ShardFull` at 1.1 GiB | `DEFAULT_SPLIT_POLICY`, `DEFAULT_SPLIT_AT_BYTES`, `REFUSE_MARGIN` |
| Our own tables in a shard | `transact(keys, fn)` fences a write against splits; every table is copied; `cleanupForeign`, `owns` and `ownedHashRange` handle the half given away | `transact`, `copyRows`, `copiedHash`, `cleanupForeign` |
| Keys grouped by shard | `client.call(keys, method, payloads)` sends each shard its share of the keys and payloads, in parallel; `read` does the same for methods that write nothing | `ShardedClient.call`, `read` |
| Every shard, once | `client.scan(method, ...args)` visits each leaf, 32 at a time, through splits | `ShardedClient.scan` |
| Refusals a caller can act on | `Overloaded` with `retryAfterMs` and a scope | RFD0013, `src/sharded/overload.ts` |
| What a call cost | `onCall(stats)`: shard calls, retries by kind, slowest shard | `CallStats` |
| Data residency | A jurisdiction on the namespace holds for every shard splits create | `sharded(env.X.jurisdiction("eu"), …)` |

What do-kit does not provide, and Poneglyph needs:

- **Visibility across shards.** `atomically` (RFD0008) makes a write to several shards all-or-nothing, but each shard applies its share when it hears the outcome, so a reader can see one shard's share and not another's. Reads across shards "are not a snapshot" (do-kit README, "What is atomic").
- **Atomic calls over our own tables.** `AtomicMethod.check` and `apply` see and write the base class's key/value rows (`V`), not a subclass's SQL tables, and `ShardedTable` is `ShardedObject<Env, never>`, so it has none.
- **Global indexes that respect a snapshot.** `IndexedTable` entries carry the latest row and are delivered through an outbox; they have no revision to read at a cut. Ordered (range) global indexes are designed (RFD0012) but refused by `defineTable` (`partition 0 (by range) is not built yet`).

## What Durability provides

Read in the source at `1b6de82` (`durability` 5.5.1 on npm, ISC). Experimental parts (`durability/experimental`) can change in a minor release; Poneglyph pins an exact version.

| Need | Durability | Notes |
| --- | --- | --- |
| A transaction that survives crashes and is retried until it finishes | `Durability` operations: registration commits exactly once per `id`; the handler runs at least once, with retries and a timeout per attempt | `maxAttempts` must be finite; `Number.MAX_SAFE_INTEGER` is accepted |
| The same `txId` with a different batch is an error | Registering an `id` with a different payload throws `DuplicateDurablePayloadError`; the same payload is a no-op | Today's 409 |
| Resume a transaction where it stopped | `memoize(key, fn)`: a step that succeeded returns its saved result on every later attempt | 1,000 keys and 1 MiB a key per operation |
| Answer the caller when the transaction finishes | `DurabilityTracker` handles with `wait({ timeoutMs })`, or `onLifecycleEvent` with `includeResults` | The tracker is experimental; waiting is in memory |
| One alarm for several kinds of work | `DurabilityScheduler` | Owns the object's `alarm()` |
| Our own SQL schemas, with downgrades | `migrate(storage, migrations)`: up and down scripts, one transaction a batch, a history table | Replaces `poneglyph_schema` |
| A retained, replayable feed | `DurabilityLog`: idempotent `append` by key, offsets, consumer cursors, leases, flush to cold storage and read back | Hot window at most 1 GiB a log (`maxLogBytes`) |
| Browser push | `DurabilitySocket`: typed WebSocket calls and replayable events over hibernatable sockets | |
| Latest state pushed to many readers | `DurabilityOutbox`: newest version of a key, retried until the sink takes it | Experimental |

What it does not provide, and Poneglyph keeps: anything about how shards are found, split or read (do-kit), and anything about visibility. Durability is "not an event-sourcing, replay-log, or workflow-orchestration engine" (its README); it retries one object's work, and the protocol that work runs is ours.

## Goals

- Keep every contract users see: the HTTP and RPC API, append-only facts with retractions, `txId` idempotency, a multi-entity write visible all at once, one committed cut per query, the bounded Datalog, and the existing limits.
- Remove the routing, directory, size accounting and split protocol Poneglyph wrote for itself, in favour of do-kit's, and the ledger's retry, recovery and idempotency machinery, in favour of Durability's.
- Make a write's round trips independent of how many entities it touches.
- Make a query read-only: no writes to start or end it.
- Answer `field + value` without asking every leaf.
- Change nothing whose cost has not been measured before and after.

## Non-goals

- A faster safe vector. Every write publishes to, and every query reads from, one `GraphCoordinatorDO` per graph. That is the price of a graph-wide cut, and this RFD keeps it (see [Consequences](#consequences)).
- Ordered range queries across a graph (`<`, `startsWith` without an entity). They need RFD0012's range splits in do-kit first.
- Migrating existing deployed graphs in place. The cutover uses new namespaces and reloads the corpus.
- Changing the ledger's recovery, the entity reservations, or the publication gates beyond what the routing change forces.

## Design

### A write, on do-kit

Alice's agent writes two facts: `task:42 owner person:ada` and `person:ada assigned task:42`. `task:42` hashes to owner root `0011`, `person:ada` to `1010`.

1. The ledger records the batch, as today.
2. It reserves the entities on owner roots `0011` and `1010` (`_tree-lock`). No directory call comes first: an owner root no longer has directory epochs.
3. It prepares the facts on the shards that hold the entities: `sharded(env.GRAPH_FACTS, "g/0011").call(["task:42"], "prepare", …)` and the same on `g/1010`. The client routes each entity on the spot from its cached map. Batches of 100 entities are still one round: the client groups them by shard and calls the shards in parallel.
4. It takes both publication gates and gets each owner's next revision, applies the facts at those revisions (`commit`), finishes both owners, publishes both revisions into the safe vector in one facade transaction, releases the gates and answers. These steps are unchanged, and `specs/write-publication.ts` already checks them.
5. The value index gets two entries, `(owner, person:ada)` and `(assigned, task:42)`, written as two more participants in steps 3 and 4, each carrying the revision of its entity's owner.

Rounds the ledger waits on, counted from `advance`, with per-owner rounds one after another and routing at one hop per entity:

| Write | Today | On do-kit |
| --- | --- | --- |
| 2 entities, 2 owners | 16 | 12 |
| 100 entities, 16 owners | 170 | 68 |

The 100 routing calls go. What remains is the four per-owner loops (reserve, gate, finish, release), which do-kit does not touch. They are the next cost to look at, separately (see [During implementation](#during-implementation)). A client in a new isolate also pays one hop through the root per object until it learns the tree, and one more per `moved` answer during a split.

If `g/0011` is splitting while this happens, the `prepare` or `commit` to the half that moves waits for the split (do-kit's hold), then answers `moved`, and the client sends it to the new shard, which has the staged rows: the storage snapshot carried them.

### A query, on do-kit

Bob asks `assigned(person:ada, Task), owner(Task, Who)`.

1. The facade answers the safe vector from memory, as today. No lease is written.
2. The first clause has an entity: the Worker sends one scan at the cut, to the shard that owns `person:ada` in `g/1010`.
3. The second clause binds `Task`; each `Task` is one call to its shard.
4. A shard answers rows whose revision is at or below the cut's revision for its owner, and only for entities it owns. If the cut is older than the shard's retention floor, it answers `410 snapshot expired`, and the query starts again with a new cut.

`owner(Who, person:ada)` ("what has `person:ada` as owner?") reads the value index: one call per index shard holding a bucket of `(owner, person:ada)`, at most 16, instead of a scan of every leaf of every owner root.

### Objects

| Object | Today | On do-kit |
| --- | --- | --- |
| `GraphCoordinatorDO` (facade) | safe vector, query entry | unchanged; schema through `migrate` |
| `GraphLedgerDO` | transaction journals, phases, recovery alarm, request tokens | one `Durability` operation per transaction and per request token, on one `DurabilityScheduler`; a `DurabilityLog` of committed transactions; calls shards through do-kit clients |
| `GraphTreeDO` (owner root) | reservations, gates, visible revision, directory epoch, read leases, split coordination | reservations, gates, visible revision only; schema through `migrate` |
| `GraphShardDO` | leaf or router; facts, projections, copy pages, accounting | **`GraphFactShard extends ShardedObject`**, one sharded object per owner root, named `${graphId}/${ownerPrefix}`, `routeOf = entity` |
| none | | **`GraphValueIndex extends ShardedObject`**, one per graph, named `${graphId}/values`, routed by `field`, value and an entity bucket |

One sharded object per owner root, rather than one per graph, keeps each shard's revisions in a single owner's sequence. A fact's `valid_from_seq` is that owner's revision, so a shard only needs its owner's entry of the cut, and its tables do not change shape.

Durability goes on the ledgers, the owner roots and the facade, and never on a do-kit shard. Two things rule it out there. do-kit owns a shard's `alarm()` and refuses a subclass that defines it, and Durability's scheduler sets the physical alarm itself (`reconcile`, `src/scheduler/index.ts`), so one would undo the other's wake-ups. And a do-kit split copies every table, so Durability's records would exist in both halves and their work would run twice.

### The ledger on Durability

`TransactionLedger.execute` registers `transact({ id: txId, payload: { graphId, batch } })` and waits for its result. The handler is `DistributedTransaction.advance`, with each step that today writes a phase wrapped in `memoize`: `plan`, `reserve:<owner>`, `prepare`, `gate:<owner>`, `apply`, `finish:<owner>`, `vector`, `release:<owner>`, `finalize`. A crash between steps is retried by Durability's alarm, and the retry skips every step that finished.

What carries over unchanged:

- **Idempotency.** A second call with the same `txId` and batch finds the operation and waits on it; with a different batch it gets `DuplicateDurablePayloadError`, answered 409.
- **Status.** `getResult(txId)` answers `pending`, `completed` or `failed`; `_transaction-status` reads it.
- **Recovery rules.** A retry that finds its reservations incomplete releases them and aborts, as `abortUnplannedRecovery` and `abortUnpreparedRecovery` do today. Once `prepare` has succeeded (today's `committing` phase), the transaction only moves forward. The handler tells a retry from the first attempt by `attempt`. Durability documents that an attempt number repeats only when the earlier attempt's claim never committed, and then none of that attempt's calls left the object, which is what this rule needs.
- **Retries never give up after the decision.** `maxAttempts` is `Number.MAX_SAFE_INTEGER`; the delay is capped. A transaction holding gates must reach `release`, however long the shards are down.
- **Request tokens.** A client request token becomes an operation keyed by the token's hash, whose handler derives the `txId` and registers the transaction. `ClientRequestTokenCoordinator` and its alarm go.

What has to be decided:

- **Retention.** Today terminal transactions are swept after 7 days (`TRANSACTION_IDEMPOTENCY_RETENTION_MS`). Durability's `purgeBefore(t)` deletes every record created before `t`, pending ones included, so a stuck transaction that still holds gates would be forgotten. Poneglyph needs a purge of settled records only. That belongs upstream ([question 4](#before-acceptance)).
- **Concurrency.** `alarmConcurrency` (default 10) bounds the handlers running at once in one object, and a registration without a free permit waits for one. Each ledger is set to the writes it is expected to hold in flight (256 to start), and slice 2 measures it.

`specs/write-publication.ts` models the ledger's phases. Slice 2 changes it first, so the ledger's state is the set of checkpoints, and the existing properties still hold with crashes between any two.

### Change feed

Each ledger appends a transaction to a `DurabilityLog` once the transaction is visible (after `vector`), keyed by `txId`, so a retried append is a no-op. The record holds the facts and the owner revisions the transaction published. The log flushes to R2 past its hot window (`cold.write`/`cold.read`), and consumers read with their own cursors. This is a feature Poneglyph lacks today, and the first uses are:

- live updates for the playground and the todo demo, over `DurabilitySocket`, replacing `TodoHubDO`'s hand-rolled sockets and best-effort invalidations;
- backups and exports, from the R2 segments;
- rebuilding a derived view (the schema, a search index) without scanning every shard.

The feed is ordered per ledger, not per graph: 16 ledgers append independently. A consumer that needs graph order merges by the owner revisions each record carries. Facts on the shards stay the truth; the feed is derived from them and can be rebuilt.

### Fact shards

The tables of `SHARD_SCHEMA` ([`sql.ts`](../../packages/poneglyph/src/storage/sql.ts)) stay: `fact_log`, `active_facts`, `active_values`, `entity_versions`, `shard_transactions`. They lose `shard_identity`'s router role, `migration_import_pages` and `shard_accounting`. Every row keeps its `entity_hash` column, which now holds do-kit's route hash of the entity, so `copiedHash` sends only the moving half during a logical copy and `cleanupForeign` deletes the half given away by range.

- **Writes** (`prepare`, `commit`, `cancel`, `atomic`) run inside `transact([...entities], fn)`. That fences them against splits; a write that skipped it could land on the old shard after the copy and be lost.
- **Scans** filter `+entity_hash` by `ownedHashRange()` until cleanup ends, as do-kit asks of bulk reads of subclass tables. Without it a key just moved is in both halves and a scan returns its facts twice. Datalog results are bags, so duplicates are wrong answers, not cosmetic ones.
- **Prepared transactions across a split.** `shard_transactions` holds one row per transaction today, with every staged fact for the shard in `payload_json`. It becomes one row per transaction and entity, with the entity's hash, so a split moves a prepared transaction's staged facts with their entities and `cleanupForeign` drops the other half's. The ledger commits with `call(entities, "commit", …)`, which reaches whichever shard owns each entity now.
- **Alarms.** `scheduleOutcomeMaintenance` moves to `scheduleAlarm`/`onAlarm`; do-kit owns `alarm()`.
- **Transport.** Shard endpoints become RPC methods (`shardedCall` takes keys, payloads and arguments). Scans return pages, as they do today (`SHARD_SCAN_PAGE_SIZE`), rather than NDJSON streams.

### Retention floors instead of read leases

A shard keeps a version closed at revision `r` until it prunes it, and records the highest revision it has pruned for its owner as its floor. A read whose cut revision is below the floor is refused with `410`; the query takes a new cut. Pruning is paced by time (versions closed more than 60 s ago, three times the 20 s query budget), but correctness does not depend on clocks: a reader either gets every version its cut needs or a refusal, never a partial answer. With splits no longer leaving read-only parents, the leases have nothing left to protect, and `_tree-read`, `_tree-release-read`, `graph_read_leases` and `pruneVersions` go.

### Value index

`GraphValueIndex` shards hold `(field, value_key, entity, owner, valid_from_seq, valid_to_seq)`. The route is `field \0 value_key \0 bucket`, where `bucket` is the first 4 bits of the entity's hash, so one popular value (`type = Person`) spreads over up to 16 routes and do-kit can split them apart. A lookup asks for all 16 buckets of its value in one `read`; the client sends one call per index shard that holds any of them, so a small index answers in one call and a large one in at most 16.

The ledger treats the index shard of each `(field, value)` a write asserts or retracts as one more participant. It prepares and commits there like a fact shard, but takes no gate there: the entry carries the revision of its entity's owner, which the owner's gate already orders. A reader filters entries by `valid_from_seq <= cut[owner]`, exactly as a fact shard does. Entries become visible in the same safe-vector publication as their facts, so the index and the facts never disagree at a cut. Participants per write stay capped at 32, now counting index shards.

### Limits

| Limit | Today | On do-kit |
| --- | --- | --- |
| Size per shard | 8 GB accounted; writes refused from 5 GB until split by hand | split at `splitAtBytes`, refuse at 1.1× (question 3) |
| Splits | size only, fence the owner root | load and size, hold only the moving half's writes |
| Participants per write | 32 leaves | 32 shards, fact and index |
| Query fan-out | 256 leaves, 511 directory nodes | 256 shards; no directory nodes |
| Shards per owner root | no configured limit | `maxDepth` 12: 4,096, so 65,536 per graph |

### Validation

- **Specs first.** `specs/write-publication.ts` stays as is: owners, gates and the vector do not change. Two new tsmodel specs come before their code: `retention-floors.ts` (pruning against queries holding old cuts) and `value-index.ts` (index participants without gates, read at a cut, across a fact-shard split). do-kit's own specs (`snapshot-split`, `scan-visibility`, `shard-walk`) cover splits and scans of the substrate.
- **The conformance oracle.** The independent oracle in `tests/conformance` is implementation-neutral. The focused tier (`bun run test:focused`: four cases, warm and cold) gates each slice, and the small tier (`bun run test:small`) gates the cutover.
- **Measurements.** Each slice is measured with the existing harnesses, on the same workloads and the same day, against the current code: write latency by distinct entities per batch (1, 10, 100), unbound and entity-bound query latency and throughput at concurrency 1 to 1,024, and `owner(Who, X)` lookups. Results are stored as data with the scripts that produce them (leo-code-bench).

### Slices

1. **Fact shards on do-kit.** `GraphFactShard` on `ShardedObject`; the ledger and facade route through do-kit clients; delete routing, directory, preflight, accounting and the split protocol. Read leases stay for now. Gate: focused oracle, then write latency by entities per batch.
2. **Ledger on Durability.** Spec change first, then transactions and request tokens as operations, schemas through `migrate`. Gate: focused oracle with crashes, then write latency at concurrency 1 to 1,024 against slice 1.
3. **Retention floors.** Spec, then remove read leases. Gate: focused oracle, query latency at concurrency.
4. **Value index.** Spec, then the index and the query planner's use of it. Gate: small tier, `field + value` lookups against slice 3.
5. **Change feed.** `DurabilityLog` on the ledgers, R2 flush, and live updates in the playground over `DurabilitySocket`. Gate: a consumer rebuilds every committed fact of the small tier from the feed, matching the shards.

Slices 1 and 2 touch different objects and can go in parallel. Each slice is its own branch, landed when its gate passes.

## Alternatives

### Relax snapshots: Poneglyph as a do-kit application

Drop the safe vector, the gates and the ledger. Store facts in a `ShardedTable` routed by entity, write multi-entity batches with `atomically`, and read each shard's current state.

- It is much smaller: the facade, the trees and most of the ledger go, and the per-graph ceiling of one facade goes with them.
- `atomically` costs 220–290 ms at one call in flight against 60–120 ms for a plain call, and contended keys barely work (RFD0008: 31–38 calls/s on 8 hot keys with 2 keys a call). An agent's memory, written in bursts about the same few entities, is the contended case.
- A query could see half of a committed write: one shard's share applied, another's not yet. "Atomic changes" and "Consistent reads" leave the README.
- `atomically` cannot be used on `ShardedTable` rows today, so it would need work in do-kit first.

Rejected unless question 1 is answered "relax": it changes what Poneglyph is for.

### Durability for routing and membership

`DurabilityRouting` picks a shard per push from load it samples, and `DurabilityTopology` publishes a coordinator's list of shards. do-kit already routes every key to its one owner and keeps its split tree, and Poneglyph's 16 owner roots are fixed, so neither has anything to do. Rejected.

### `DurabilitySemaphore` for publication gates

A gate is a lock of one per owner, but taking it also assigns the owner's next revision and checks the transaction's reservations, in one transaction of the owner root. A semaphore counts permits across many clients and knows nothing of revisions. Rejected.

### `IndexedTable` for the value index

Its entries are a copy of the latest row, delivered by an outbox after the row is written, with no revision. A query at a cut could see an entry for a fact it cannot see, or miss one it can. Rejected; the index is a participant instead.

### One sharded object per graph

One object named `${graphId}`, with an `owner` column on every row. Shards would hold facts of several owners, and every scan would filter on `(owner, valid_from_seq)` pairs. It saves nothing the per-owner layout costs, and makes a shard's rows depend on 16 sequences instead of one. Rejected.

### Do nothing, and fix the hot spots in place

Cache routes per isolate with epoch checks, resolve entities in parallel, and replace leases with floors on the current storage. That gets most of the read-path gain and part of the write-path gain without a dependency. It keeps the router role, the directory, the 5 GB page-by-page split that fences an owner root, the accounting, and the absence of load splits, about 1,100 lines that only Poneglyph maintains and that have their own model checks to keep. The floors are worth doing either way; the rest is what do-kit already does better.

## Consequences

- **The facade stays the ceiling of one graph.** Every write takes one facade transaction and every query one facade call. One Durable Object took about 2,100–2,500 writes/s in do-kit's runs, so plan for a few hundred writes/s per graph at comfortable headroom, and scale by graphs. do-kit's leased reads cannot relay the vector of a graph written in the last 10 s (`WRITTEN_MS`), which is any busy graph.
- **Gates bound each owner's publication rate.** A gate is held from its acquisition through apply, owner publication, the vector and release, at least four sequential calls. If that is 20–40 ms, one owner publishes 25–50 writes a second, and disjoint owners add up to 16 times that. do-kit does not change this; measuring it is part of slice 1.
- **Smaller shards.** do-kit splits at 1 GiB by default, Poneglyph at 5 GB. The same data is spread over about five times more shards, so an unbound clause asks more of them, and the 256-shard fan-out cap covers about 256 GiB instead of about 1.3 TB.
- **A young dependency.** do-kit is 0.4.0, shipped as TypeScript source from a Git commit, and still makes breaking changes (`efd691d`, `feat(table)!`). Poneglyph pins a commit and upgrades deliberately.
- **Local development copies rows.** workerd has no storage snapshots, so local splits use the logical copy; deployed ones use snapshots, which need the `durable_object_snapshots` compatibility flag. The oracle runs locally; a split test runs deployed, on throwaway resources.
- **Two young dependencies.** Durability is at 5.5.1, its fifth major version, and the parts this RFD uses beyond operations, the scheduler, `migrate`, the log and sockets are experimental (the tracker, the outbox). Both are pinned, and each upgrade runs the oracle.
- **Durability is on public npm; do-kit is a Git dependency.** Neither needs the private registry that blocks `bun install` today, but that block must be fixed before either can land.
- **Less code to own.** Router nodes, directory epochs, `migration_import_pages`, `shard_accounting`, preflight, `capacity.ts`, `capacity-simulation.ts` and the split half of `coordinator.ts` and `shard.ts` are deleted, with their tests.

## Open questions

### Before acceptance

1. **Does Poneglyph keep graph-wide snapshot reads?** (a) Keep them: this RFD. (b) Relax them: the first alternative, a smaller and faster system that no longer promises atomic visibility. (c) Keep them per graph but let a graph opt out. Recommended: (a). It is what the README sells and what agents writing related facts in bursts need; (c) doubles what has to be tested.
2. **One sharded object per owner root, or per graph?** Recommended: per owner root, for the reasons in Alternatives.
3. **Split size.** (a) do-kit's default, 1 GiB: fast splits (29.5 s), more fan-out. (b) 4 GiB: about a quarter of the fan-out, splits of a few minutes, still well under the 10 GB platform limit. Recommended: (a), and revisit with measurements.
4. **Purging settled transactions.** (a) Ask Durability for a purge of settled records only, and wait for it. (b) Never purge, and let ledgers grow by about 200–260 bytes plus the batch per transaction (Durability's measurement). (c) Purge everything older than a long cutoff, and treat a transaction pending that long as an incident. Recommended: (a); slice 2 can land with (b) while it is built.

### During implementation

- How long a gate is held; whether finishing an owner and releasing its gate can be one call; whether finish and release can run on all owners at once instead of one after another.
- Whether scan pages should stream over RPC, and what page size keeps a scan inside one call's budget.
- Whether the tracker's `wait` or a lifecycle hook answers the caller, and what `alarmConcurrency` each ledger needs.
- Whether the facade should push the safe vector to relays through `DurabilityOutbox`, so queries read a slightly older but still consistent cut without calling it. That trades read-your-writes for read throughput; a writer would pass its revision to read at least that. do-kit's leased reads do not help here: they refuse any key written in the last 10 s.
- Whether 16 buckets per value is right: fewer costs fewer calls per lookup, more lets one value grow past about 16 GiB of entries.

### Out of scope

- Ordered indexes across a graph, after RFD0012's range splits.
- Read replicas of the safe vector, beyond the relay question above.
- Webhooks on commit (`DurabilityFanout` from the change feed).

## References

- [RFD0004](RFD0004-expandable-cloudflare-sharding.md): routing, splits, capacity and the measurements above.
- [RFD0005](RFD0005-write-path-experiment.md): the single storage implementation and the conformance oracle.
- [`specs/write-publication.ts`](../../specs/write-publication.ts): gates, revisions and the safe vector.
- Durability at `1b6de82`: [README](https://github.com/avenceslau/durability/blob/main/packages/durability/README.md), [production guide](https://github.com/avenceslau/durability/blob/main/docs/src/content/docs/production.md).
- do-kit at `e6a7ded`: [README](https://github.com/leostera/do-kit/blob/main/README.md), [RFD0001 sharded object](https://github.com/leostera/do-kit/blob/main/docs/rfds/RFD0001-sharded-object.md), [RFD0006 co-location](https://github.com/leostera/do-kit/blob/main/docs/rfds/RFD0006-co-location.md), [RFD0008 atomic calls](https://github.com/leostera/do-kit/blob/main/docs/rfds/RFD0008-atomic-calls-across-shards.md), [RFD0012 shard-local tables](https://github.com/leostera/do-kit/blob/main/docs/rfds/RFD0012-shard-local-tables.md).
