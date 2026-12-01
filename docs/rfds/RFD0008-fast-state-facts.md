# RFD0008: Fast writes on partitioned logs

## Status

Accepted (2026-11-30), as Poneglyph's storage architecture, by a hard cutover: today's storage is deleted, not migrated, and no existing graph is carried over. It supersedes [RFD0007](RFD0007-poneglyph-on-do-kit-and-durability.md). Its protocol is checked in [`specs/partitioned-writes.ts`](../../specs/partitioned-writes.ts). A prototype (branch `exp/partitioned-writes`, throwaway resources in `lostera-individual-account`) built slices 2 to 4 and measured them; [what it measured](#prototype-results-measured) and the changes it forced are below. The cutover (slice 5) starts from that prototype.

## Summary

Make a write one Durable Object commit. A graph gets a fixed set of **partitions**, each a Durable Object holding a short log. The Worker hashes a write to one partition, which stamps it with a **key** (epoch, partition, offset), stores the whole transaction in one SQLite commit, and answers. Nothing else is on the write path: no ledger, owner roots, entity reservations, publication gates or two-phase commit, because a write no longer reads the graph. Retracting an inactive fact does nothing (decided 2026-11-29), and the two per-entity limits go (decided the same day), so no write depends on another and the order of independent writes does not matter. Keys give every write in the graph one order. Partitions close an **epoch** every 50 ms. Once every partition has closed epoch e, **index shards** merge e into immutable sorted segments in R2 and move the graph's **watermark** to e. A default query reads R2 at the watermark: a consistent snapshot two to three seconds old under write load (measured on the prototype). A query with the caller's **read-your-writes token**, which the SDK carries and HTTP and MCP callers pass back, also reads the caller's newer writes from their partitions. At 200 partitions of 500 calls/s each this is 100,000 calls/s per graph, with one Durable Object call per write against about 16 rounds today. Recommended: accept, then build in six slices, starting with the contract changes on today's storage and a measured spike of the append path.

## Context

### Decided so far (2026-11-29)

1. Default reads may lag behind writes behind a watermark, as long as a caller always reads its own writes. Everything else is open.
2. Retracting an inactive fact becomes a no-op, not a 422.
3. `MAX_ACTIVE_FACTS_PER_ENTITY` and `MAX_ENTITY_FIELDS` and their 413s go: this design cannot check them when a write commits.
4. Client request tokens stay, honoured for a few minutes instead of seven days, and kept in memory rather than in a table of their own.
5. A write's p99 must be under 100 ms.
6. The target is about 100,000 writes (`transact` calls; earlier RFDs call it `stateFacts`) per second per graph.
7. Spikes may deploy throwaway Workers and R2 buckets, to the `lostera-individual-account` Cloudflare account (`776b37f0f2474156eb01cf93c764b2e9`) only.

### Decided at adoption (2026-11-30)

8. This design is Poneglyph's storage, starting from the prototype's code.
9. By a hard cutover: today's storage is deleted, no data is migrated, there is no compatibility layer, and the public API changes where this design changes what it promises (`snapshotSeq` becomes `watermark`; receipts and queries carry read tokens).

### Taken with the prototype, not ruled on separately

- A read with a token returns the snapshot at the watermark plus the caller's newer writes (`consistency: "own-writes"`, the default); `consistency: "snapshot"` waits until the watermark covers them ([question 1](#before-acceptance), option c).
- RFD0007 is kept, marked superseded ([question 2](#before-acceptance), option a).
- A token lives in the log row of the commit that stores its transaction, and in a map in the partition's memory rebuilt from those rows. It is honoured while the row is kept: at least 5 minutes, and until the index has the row (decision 4 asked for a few minutes).

### What a write does today

`DistributedTransaction.advance` ([`transaction.ts`](../../packages/poneglyph/src/storage/transaction.ts)) waits on about 16 rounds of Durable Object calls for a write of two entities on two owners: owner directory, routing per distinct entity (sequential), capacity preflight, entity reservations, prepare, publication gates, apply, owner publication, the safe vector, gate release and finalize (RFD0007 has the table, verified against the source). A shard checks each write against the graph's current state before it commits: a retraction of an inactive tuple is refused with 422 (`shard.ts:680`), and an entity over 10,000 active tuples (`MAX_ACTIVE_FACTS_PER_ENTITY`) or 5,000 fields (`MAX_ENTITY_FIELDS`) with 413 (`shard.ts:689-693`). Every write and every query goes through the graph's one `GraphCoordinatorDO`, which holds the safe vector.

The public write is `GraphClient.transact(facts, { clientRequestToken? })` ([`client.ts`](../../packages/poneglyph/src/client.ts)), `POST /graphs/:id/transactions`, answering `{ txId }`. A token is optional, at most 256 bytes, kept seven days (`TRANSACTION_IDEMPOTENCY_RETENTION_MS`), and binds to the canonical facts: a replay with the same facts gets the original outcome, with different facts a 409 (RFD0005, "Public transaction API amendment"). A call holds at most 1,000 facts and 1,000,000 bytes (`MAX_TRANSACTION_FACTS`, `MAX_TRANSACTION_BYTES`).

Queries scan by field: all of a field, field and entity, field and value, field, entity and value, or a field and a set of values (`scanFilterCacheKey`, `shard.ts:63-71`).

### Measured

| | Value | Where |
| --- | --- | --- |
| Local writes, concurrency 32, two-fact transactions | p50 151–184 ms, p99 1,087–1,284 ms | RFD0004 |
| Best local write rate, older design | 1,139 facts/s (100 facts × concurrency 10, about 11 calls/s) | RFD0005 |
| Hosted reads, concurrency 128 | about 546 reads/s | RFD0004 |
| One Durable Object, do-kit's runs | about 2,100–2,500 writes/s; a plain call 60–120 ms | do-kit `docs/performance.md` |
| One partition of Durability PR #129's queue, call coalescing | about 12,000 small messages/s | Durability PR #129 (open) |
| R2 PUT under load | about 130 ms p50 | r2facts |

There is no hosted measurement of Poneglyph's write throughput. None of these were measured under the same conditions; they bound the design, they do not predict it.

### Platform limits and prices

From the Cloudflare docs, 2026-11-29: a Durable Object has a soft limit of 1,000 requests/s and 10 GB of SQLite. Durable Objects cost $0.15 per million requests, $12.50 per million GB-s, $1.00 per million rows written (deletes count as rows written) and $0.20 per GB-month. R2 costs $4.50 per million Class A and $0.36 per million Class B operations and $0.015 per GB-month, and allows one write per second to a key. Workers cost $0.30 per million requests and $0.02 per million CPU ms.

## Goals

- 100,000 writes/s per graph, sustained, with p99 under 100 ms from a Worker in the graph's region.
- A write waits on one Durable Object call, whatever it touches.
- A default query reads a consistent snapshot: every write up to its watermark and none after.
- A caller always reads its own acknowledged writes.
- Reads scale with the cache, not with one object per graph.
- Keep the Datalog language, the fact model, append-only history, the per-call limits and token idempotency.

## Non-goals

- Reads at "now" across the graph. A default read is behind by the watermark's lag.
- Conditional writes (assert if absent, compare and set). They need a read on the write path, which this design removes.
- Moving existing graphs in place. The cutover uses new namespaces and reloads the corpus, as RFD0007 planned.
- Growing and shrinking a graph's partitions. This RFD fixes the count per graph; growing is [RFD0011](RFD0011-growing-graphs.md), and shrinking is not planned.
- A change feed and live updates. Closed epochs are one, but delivering it is a later RFD.

## Guide-level explanation

### A write

```ts
const graph = createDatabase({ url: "https://your-worker.example" }).defineGraph({ id: "wiki" });
const receipt = await graph.transact([
  { source: "agent:a", entity: "person:ada", field: "name", value: { type: "text", value: "Ada" } },
]);
// { txId: "…", token: "rw1.…" }
```

The Worker hashes the call to one of the graph's partitions, by its client request token when it has one, so a retry reaches the same partition. The partition stores the whole transaction in one commit and answers. A write is never refused because of what the graph holds: retracting a tuple that is not active is stored, and does nothing when read. The receipt carries a read-your-writes token, and the `GraphClient` keeps it.

### A query

```ts
const result = await graph.query('name("person:ada", N)');
// { rows: [{ N: "Ada" }], watermark: 35919072000, token: "rw1.…" }
```

The SDK sends its token. The Worker reads the index in R2 at the current watermark, which covers every write in every partition up to a closed epoch, then asks each partition the token names for the caller's writes above it, and answers from both. `result.watermark` replaces today's `snapshotSeq`. Without a token, the answer is the snapshot at the watermark alone.

Over HTTP and MCP the token is a field: `POST /graphs/wiki/transactions` answers `{ txId, token }`, and `POST /graphs/wiki/query` takes `{ query, token? }` and answers a pruned `token`. A caller that drops the token gets the snapshot, which may not have its last writes yet.

### What a reader sees

| Read | Sees | Lag |
| --- | --- | --- |
| No token | The snapshot at the watermark: a prefix of the graph's order | 1–2 s, estimate |
| With a token | That snapshot, plus the caller's own later writes on top | None for the caller's writes |

A read with a token may show the caller's new write next to another caller's older state, a combination that never existed at one moment. Two callers who each wrote in the last second each see their own write and not the other's ("Two callers, each sees its own write" in the spec). Once the watermark passes both, every reader sees both, in key order.

## Reference-level explanation

### Partitions

A partition is a Durable Object named `graph/<id>/partition/<n>`, `n < N`, placed in the graph's region. Its SQLite holds:

- `log(epoch, counter, seq, session, tokens, batch)`: the recent writes, one row per commit. A commit holds every call that arrived while the previous commit was in flight (group commit), so a row carries one or more transactions in `batch`, and their client request tokens and payload hashes in `tokens`.
- `state(closed_epoch, indexed, floor)`: the last epoch the partition handed off, the last watermark it heard, and how far it has deleted rows.

In memory it keeps a map from a 128-bit hash of each client request token in its rows to the transaction's key and payload hash. It rebuilds the map from the rows' `tokens` column when it starts, so a restart forgets nothing it still holds. A restart is when retries are most likely: the commit lands and the answer is lost with the old instance.

**Append.** Parse, check the per-call limits, then: if the token is in the map, answer its key, or 409 if the payload hash differs (rule `appendsAreIdempotent`). Otherwise stamp the next key, add the transaction to the pending commit, and answer when that commit is durable. The partition reads nothing from storage to answer a write.

**Key.** `(ts, partition, offset)`, ordered in that order. `ts` is a hybrid logical clock: `(epoch, counter)`, where `epoch` is the partition's wall clock in 50 ms slots and `counter` orders writes inside one. A partition stamps `ts = max(last ts, (wall epoch, 0), after + 1)`, where `after` is the highest `ts` the caller has seen (its token): a write that follows what its caller read or wrote is ordered after it (rule `dependentWritesAfter`). The counter keeps a chain of dependent writes across partitions from running the epoch ahead of the clock. Writes no caller has related, in different partitions, are ordered by partition number: an arbitrary order, and any order of them is correct, since neither depends on the other.

**Closing an epoch.** An epoch is closed once the partition's clock has passed it: the partition never stamps a `ts` in it again.

**Handing off.** Once per flush interval (1 s), a partition stores `closed_epoch`, the last epoch it has closed, and then sends the epochs closed since the last hand-off to the index shards, each the part in its key range. From then on it never stamps a `ts` at or below `closed_epoch`, even when it restarts on a machine whose clock is behind (rule `closedEpochsStayClosed`): its stored `closed_epoch` and last stamped `ts` bound the next stamp from below. Storing it once per hand-off, not once per epoch, costs one row written a second per partition.

**Trim.** The partition deletes a row once the watermark has passed its epoch and the row is older than the token window (5 minutes proposed), and sets `floor`. Until then a retry with the same token gets the original key; after, it is a new write.

**Tail reads.** For a token read, the partition returns the session's transactions above the reader's watermark, with its `floor`.

### Index shards and R2

An index shard is a Durable Object that owns a range of index keys, in one of two sort orders: `(field, entity, value, source, ts)` and `(field, value, entity, source, ts)`. These cover every scan the engine makes today. Each holds the closed epochs its partitions have sent, and once every partition has sent epoch e, it may include e in its next segment.

**Flush.** Once per interval, a shard writes a segment: an immutable R2 object of the entries for the epochs it now has from every partition, sorted, with the `ts` and `key` of each. Segments are named by content and never rewritten. Compaction merges small segments into larger ones in the background, and deletes the merged ones after every reader that could hold a manifest naming them has finished (a separate spec).

**Watermark.** The graph's manifest is one R2 object, `graph/<id>/manifest`, rewritten at most once a second, the most R2 allows per key. It names each shard's segments and the watermark: the highest epoch every index shard has written. A manifest is written only after the segments it names.

### A query

1. Read the manifest, from the isolate's memory or the Cache API, at most about one second old.
2. For each clause, read the segments of the shards whose ranges it touches. Segments are immutable, so they are cached for good.
3. If the request has a token, ask each partition it names for the session's writes above the watermark. If a partition's `floor` is above the watermark, start again from step 1 (rule `trimmedTailsRestartReads`).
4. Merge entries in key order and resolve each tuple: it is active if its last write in key order asserts it. Evaluate the Datalog over the result. `getSchema` reads the same way.

### The read-your-writes token

An opaque string, `rw1.` and base64url of `{ session, after, partitions }`:

- `session`: a random id, chosen by the `GraphClient` (or by the Worker for a token-less HTTP caller), and stored with each write;
- `after`: the highest `ts` the session has seen, from its writes and the watermarks it has read at;
- `partitions`: the partitions holding the session's writes above the last watermark it read.

Every response returns the token merged with what that call learned, and drops the partitions the new watermark covers. It holds at most N partitions. The spec models it as the list of the caller's keys above the watermark, which comes to the same thing when a partition returns exactly the session's writes.

### Retraction and limits

A tuple is active when its last write in key order asserts it. That is what the conformance oracle computes today (`Model.commit`, [`tests/conformance/model.ts`](../../tests/conformance/model.ts)), except that the oracle refuses the inactive retraction (`canCommit`) where this design stores it. Projections follow the same rule. No write is checked against the graph's state, so the two per-entity 413 limits cannot be enforced when a write commits. The per-call limits (1,000 facts, 1,000,000 bytes) and the query budgets (`MAX_QUERY_TUPLES` and the response byte budgets) stay.

### Failures

| Failure | What happens |
| --- | --- |
| The answer to a write is lost | The caller retries with the same token, which reaches the same partition and gets the same key while the partition still holds the row. After the token window, or without a token, a retry is a new write. |
| A partition restarts | It recomputes its clock from `closed_epoch` and its last `ts`, and its token map from its rows; nothing it acknowledged is lost or forgotten early. |
| A partition is stuck | No epoch after its last closed one can be indexed, so the watermark stops for the whole graph. Reads still answer, staler; writes to other partitions and token reads still work. This is the design's main availability risk (Consequences). |
| An index shard restarts | It resumes from the manifest and the epochs its partitions still hold: a partition keeps an epoch until the watermark passes it. |
| A query races a trim | The partition's `floor` is above the query's watermark, and the query reads the manifest again. With rows kept for the token window, this needs a manifest minutes old. |

### The spec

[`specs/partitioned-writes.ts`](../../specs/partitioned-writes.ts) models two partitions, the indexer standing for the index shards, R2 and its manifest, the Worker's query path and the clients, with lost write answers and partition restarts, at most one fault per path. It checks six properties:

- a query includes every write its caller had acknowledged (`readYourWrites`);
- a query includes every write stamped at or below its watermark, even one stamped after it answered (`watermarksAreFinal`);
- a write is ordered after its caller's earlier writes and reads (`writesFollowWhatTheirCallerSaw`);
- no acknowledged write is lost (`noAcknowledgedWriteIsLost`);
- a partition never stores a transaction again while it still holds the first copy (`retriesInTheWindowAreStoredOnce`);
- every write and every query is answered (`callsAreAnswered`).

All hold over the complete state space with one client (303,109 states, about 4 s), and with two clients on every path of up to 21 events with one fault, or 26 without. Each of the four rules is needed: without `dependentWritesAfter` a retraction sent to another partition is ordered before the assertion it follows (6 events); without `closedEpochsStayClosed` a restarted partition stamps an acknowledged write below the watermark, and deleting indexed rows loses it (5 events); without `appendsAreIdempotent` a retry is stored twice (5 events); without `trimmedTailsRestartReads` a query misses its caller's write (18 events). A retry after the window is stored again, as intended ("A retry after the token window").

### Sizing

At 100,000 calls/s and 200 partitions, each partition takes 500 calls/s, half the platform's soft limit and a quarter of what do-kit measured for one object. With about 5 facts per call (an assumption), that is 500,000 facts/s for the graph and 2,500 per partition. Five minutes of rows at about 1 KB a call is about 150 MB per partition, and the token map, at about 60 bytes a token, about 9 MB of the object's 128 MB if every call carries one (estimates). A call waits for one Worker-to-Durable-Object round trip in the region, at most one commit already in flight, and its own commit. Whether that is under 100 ms at p99 is the first thing slice 2 measures.

### Cost, estimated

At 100,000 calls/s sustained, 8.64 billion calls a day. `c` is the number of calls per commit; the spike measures it.

| Item | Formula | c = 1 | c = 5 |
| --- | --- | --- | --- |
| Worker requests | calls × $0.30/M | $2,592 | $2,592 |
| Worker CPU, 2 ms per call | | $346 | $346 |
| Durable Object requests | calls / c × $0.15/M | $1,296 | $259 |
| `log` rows written | 2 per commit (insert, trim) | $17,280 | $3,456 |
| Partitions to index shards | 200 × 32 calls/s | $83 | $83 |
| R2 segments and manifests | about 200 PUTs/s, compaction included | $78 | $78 |
| Duration, 232 objects always active | | $32 | $32 |
| **Per day** | | **about $21,700** | **about $6,850** |

Client request tokens add no rows: they ride in the row of the commit that stores their transaction. R2 storage grows by about 8.6 TB a day at 100 bytes per index entry (an assumption), about $130 a month more for each day of writes.

## Prototype results (measured)

Measured on the prototype (`exp/partitioned-writes`) in `lostera-individual-account`, location hint `weur`. Drivers were Durable Objects calling the API through a service binding, open loop, 30 s measured after 10 s of warm-up; raw records and the scripts that produce them are kept with the code. A service binding runs the API on its caller's thread, so from about 32,000 calls/s, and 16,000 queries/s, client-side latency measures the load generator too: those points are reported, not trusted. No hosted baseline of today's storage was taken on the same harness; the comparison with today is by the numbers above, from other harnesses.

| | Measured |
| --- | --- |
| One partition, the highest rate with write p99 under 100 ms | from under 100 calls/s (the partition in AMS, its drivers in LHR) to 1,500 calls/s, by run (four runs) |
| 16 partitions × 500 calls/s | 8,000 calls/s, write p99 91 ms, 4.6 calls a commit |
| 64 × 500 | 32,000 calls/s, write p99 92 to 128 ms (the higher with 231 ms of driver lag) |
| 200 × 500, 400 × 250 | 99,100 and 97,600 calls/s served; partitions' own service time p99 116 and 51 ms; client p99 1.3 and 1.7 s, with drivers 284 and 464 ms late and shedding: past what the load generator can drive |
| The graph's watermark behind the clock, which is what a default read sees (sampled every 2 s) | with writes, a point's median 2.0 to 3.2 s and its worst sample 2.7 to 8.5 s (5.7 and 13.1 s at 100 facts a call on 8 shards); without writes, median 1.3 to 1.8 s |
| An index shard's own watermark behind the clock | with writes, p50 0.3 to 2.0 s and p99 0.5 to 5.7 s a point |
| Read-your-writes | about 30,000 read-backs, 0 misses |
| One Piece corpus, 1,566,181 facts, 16 partitions, 16 shards | loaded in 47 s (33,000 facts/s), indexed 4.8 s after the last call |
| Its 1,612 queries with known answers | 250 to 8,000 queries/s at p99 121 to 169 ms, 0 errors; 2,575,454 answers checked under load, 0 wrong |
| The same, with 2,000 writes/s | queries p99 157 ms, writes p99 97 ms, index lag p99 507 ms |

What the prototype changed in this design:

- **Index shards and a root**, not one indexer: one indexer stopped at about 35,500 transactions/s. Shards own field buckets (bucket = hash(field) mod 64, shard = bucket mod shards); the graph's watermark is the lowest shard's; the root writes the manifest at most once a second.
- **Bounds in bytes and facts, never in transactions.** A handoff covers whole epochs, at least one, up to a budget of facts read and of bytes handed over (8 MB a flush); merges are bounded in segment bytes (16 MB) and run after a flush, one at a time in an isolate; caches are bounded in bytes. Each bound replaced one that let an object pass its 128 MB and be reset.
- **Segments with Bloom filters, compacted by size ratio.** Without them a point lookup read a block in each of a bucket's 12 to 24 segments, joins and scans in 145 to 745, and 6% of queries at 250 queries/s took over 10 s.
- **Segments are read through the data center's cache** before R2: steady-state R2 reads fell to about 0 a query.
- **Partitions keep the index running.** A partition holding rows the index has not reached starts the shards every 30 s: a shard that failed and used up its alarm's retries otherwise stayed stopped until the next write.
Still open from the prototype: a hot field's index lives on one shard (one shard caught up at about 10,000 facts/s); index shards share isolates with partitions, so a merge can stall writes; segments take 480 to 740 bytes a fact; a stuck partition stops the watermark; and sizing, where the proposal (not decided) is to plan on 250 calls/s a partition rather than 500, since one partition's capacity depended on where it ran.

## Validation

- **Spec first.** `specs/partitioned-writes.ts` is in `bun run specs:check` and CI. Specs to write before their code: resizing a graph's partitions (written: `specs/growing-partitions.ts`, RFD0011), compaction against readers that hold an old manifest, and index shards merging epochs across a restart.
- **The oracle.** The model in `tests/conformance/model.ts` changes in three ways: an inactive retraction is stored, a write's position comes from its key, and a read is checked against the model at its watermark plus the caller's session. The tests that expect 422 `inactive-fact-retraction` (`packages/poneglyph/tests/integrated-storage.test.ts:502`, `packages/poneglyph/tests/transaction-diagnostics.test.ts:7`) change with it. The focused tier gates each slice and the small tier the cutover.
- **Measurements.** Raw data and the scripts that produce it are kept for every run (leo-code-bench). The hosted baseline of today's storage was not taken before the cutover; the owner judged the prototype's results enough to decide (2026-11-30).

## Slices

1. **Contract changes on today's storage.** Inactive retractions become no-ops (`shard.ts:680`), the 413 limits go, and the oracle follows. Gate: the small tier.
2. **Spike: the append path** (`exp/partitioned-append`, throwaway resources in `lostera-individual-account`). Partitions with group commit, no index. Measure p50/p99 write latency and calls/s per partition up to saturation, then at 16, 64 and 200 partitions, and `c`, against today's hosted baseline. Gate: p99 under 100 ms at 500 calls/s per partition, or this RFD changes.
3. **Watermark and index.** Closing, hand-off, index shards, segments and the manifest. Measure the watermark's lag at p50 and p99 at 16 and 200 partitions, and the cost per million writes.
4. **Queries on segments.** The engine reads the index through the manifest, plus tokens, and the SDK, HTTP and MCP surfaces carry them. Measure query latency cold and cached against today's hosted reads. Gate: the small tier against the new oracle.
5. **Cutover.** New namespaces, the corpus reloaded, and the ledger, owner roots, gates, coordinator, shards and routing deleted.
6. **Resizing.** Spec, then growing a graph's partitions (the epoch scheme of Durability PR #129).

Slice 1 can land on its own. Slices 2 to 4 are each a branch, landed when its gate passes.

Progress (2026-11-30): slices 2 to 4 were built in the prototype and measured above. Slice 1 is folded into the cutover: there is no old storage left to change. Slice 5 is the hard cutover: the prototype becomes `packages/poneglyph/src/storage/`, today's storage is deleted, and the small tier is rebuilt against the new oracle. Slice 6 is [RFD0011](RFD0011-growing-graphs.md), built for 0.2 (2026-12-01): partitions grow, and index shards split.

## Alternatives

### RFD0007: do-kit shards under today's protocol

It keeps graph-wide snapshots at "now" and every check against current state. Its ceiling is the graph's one `GraphCoordinatorDO`, which every write and query calls: a few hundred writes/s per graph at comfortable headroom, two orders of magnitude short of the target. Rejected for this target; it stays the better design if snapshots at "now" matter more than throughput.

### One writer per graph

One sequencer Durable Object orders every write (Datomic's transactor) and indexes flush to R2. Snapshots are simple and exact, but one object caps the graph at its own rate, about 1,000–2,500 commits/s, or 5,000–12,500 calls/s if each commit groups five calls. Rejected: 8 to 20 times short of the target.

### Partition by entity

Route each write to the partition of its entities, so each partition owns its entities. A write of entities in two partitions then needs both to commit together, which brings back two-phase commit and its rounds. Rejected: what makes this design fast is that a write has one partition, whatever it touches.

### The index in Durable Object SQLite

Index shards could keep the index in SQLite instead of R2. At 500,000 facts/s and two sort orders, that is about a million rows written a second, $86,400 a day, before trims. Rejected on cost; R2 bills a segment, not a row.

### Commit to R2

R2 allows one write per second to a key, and a PUT took about 130 ms p50 under load in r2facts. A write acknowledged on the Durable Object commit is already replicated; R2 gets it a second later. Rejected.

### Do nothing

Writes stay at their measured local p99 of about 1.1–1.3 s and a few hundred per second per graph at best.

## Consequences

- **Default reads are two to three seconds behind under write load** (measured: a point's median 2.0 to 3.2 s, its worst sample up to 8.5 s; 1.3 to 1.8 s without writes). The parts: an epoch of 50 ms, a flush of up to 1 s, an R2 PUT, the root's manifest at most once a second, and a manifest cached for up to 500 ms. Callers who need their writes must keep the token. MCP tools must return and accept it.
- **One stuck partition stops the watermark.** Durability PR #129 saw partitions in two regions hang for 3 to 8 minutes. Reads keep answering from an older snapshot, and writes to other partitions and token reads keep working, but nothing newer becomes visible to default reads. Detecting a stuck partition and what to do about it is an open question; skipping it would break `watermarksAreFinal`.
- **Writes are blind.** No write can be refused for what the graph holds, no write can be conditional, and the 422 and the per-entity 413s go.
- **Cost scales with calls**, about $6,850 a day at 100,000 calls/s if commits group five calls, and three times that if they do not (estimates).
- **Less code.** The ledger, owner roots, gates, reservations, the safe vector, read leases and routing go: most of the 5,800 lines in `packages/poneglyph/src/storage/`. A segment format, compaction and the index shards come in.
- **Concurrent writes are ordered by key, not by arrival.** Two writes no caller related come in partition order when they share a clock tick.

## Open questions

### Before acceptance

Both taken with the prototype (above), not ruled on separately.

1. **What does a read with a token promise?** (a) The snapshot plus the caller's writes on top, as described. (b) Wait until the watermark covers the caller's writes, a true snapshot about a second later. (c) (a) by default, and (b) when asked. Taken: (c).
2. **RFD0007.** (a) Merge it marked "Superseded by RFD0008", to keep the analysis. (b) Drop its branch. Taken: (a).

### During implementation

- Whether the SDK should send a client request token with every call and retry, within the window, a call whose answer was lost, so writes are safe to retry by default. Tokens cost no rows here. Today the SDK sends one only when asked and does not retry.
- How long a partition takes to rebuild its token map when it starts, and whether reading only the `tokens` column keeps that short.
- The token window: 5 minutes is a proposal, and it must be longer than any caller's retries.
- Epoch length and flush interval: lag against cost.
- Partitions per graph, placement in one region or several, and whether writes from far regions pay the round trip.
- What to do with a stuck partition, and whether it can be fenced from outside.
- Index shard count, key ranges, and the transport from partitions to shards (Durable Object calls or R2 objects read by range).
- The segment format, compaction policy and caches.
- Whether `DROP TABLE` bills one row written per row, so trims could drop tables instead of rows.
- The bounds on clock skew, and the counter's width.

### Out of scope

- A change feed and live updates from closed epochs.
- Conditional writes.
- Transactions across graphs.

## Prior art

- **Calvin** (Thomson et al., 2012) orders transactions in 10 ms epochs before running them, so partitions agree on one order without two-phase commit. Here a write has no logic to run, so the order is all there is.
- **Datomic** keeps a log and covering indexes as immutable segments in storage, read by peers that cache them. Its single transactor is the second alternative above.
- **Hybrid logical clocks** (Kulkarni et al., 2014), as in CockroachDB, order causally related events across nodes without synchronized clocks.
- **Watermarks** in Flink and Kafka Streams mark how far every input has advanced; one idle input stalls them, the risk this design shares.
- **Table formats on object stores** (Delta Lake, Iceberg) publish a manifest after the immutable files it names.
- **Durability PR #129** partitions a queue by hash, coalesces calls per partition and resizes through epochs, measured at 100,000 sends/s; its stalls after large resizes are a warning for slice 6.

## References

- [`specs/partitioned-writes.ts`](../../specs/partitioned-writes.ts): the protocol and its rules.
- [RFD0004](RFD0004-expandable-cloudflare-sharding.md) and [RFD0005](RFD0005-write-path-experiment.md): today's storage, its measurements, and the transaction API.
- [RFD0007](RFD0007-poneglyph-on-do-kit-and-durability.md): the do-kit alternative and today's write rounds.
- Durability [PR #129](https://github.com/avenceslau/durability/pull/129), stacked on #124: the partitioned queue.
- Cloudflare: [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).
