# RFD0011: Growing graphs

## Status

Built for 0.2 (2026-12-01), at the owner's request that a graph's partitions and index shards change with its load rather than be fixed at its first write. The mechanism below is the assistant's design and has not been reviewed by the owner. RFD0010 is reserved for identifiers.

## Summary

A graph starts with 16 partitions and one index shard, and grows by itself. When its writes average more than 300 calls a second a partition, or Workers find partitions refusing calls as overloaded, the graph's root at least doubles its partitions. When an index shard falls behind for five flushes in a row, the root splits it in two. Nothing is fixed at a graph's first write any more, and a graph's id no longer says anything about its layout. Partitions only grow; there is no shrinking.

## Context

Under RFD0008 a graph's layout came from its id: `-p<n>` gave n partitions, and any other id the instance's `DEFAULT_PARTITIONS` (16), with `ceil(n/25)` index shards up to 32. Every Worker recomputed it per call (`storage/operations.ts:48` at `d9d991c`), and a root refused reports from any other layout, so changing the setting on a live instance stalled every existing graph's index. One graph's write capacity was its partition count times about 500 calls a second, measured (RFD0008), and fixed for its life.

The owner asked why partitions and shards are fixed, and whether do-kit could make them dynamic.

**do-kit's `ShardedObject` solves a neighbouring problem.** It splits a keyed object by the bits of its keys' hashes: a shard that stays busy (400 calls a second over 5 s by default) or grows past 1 GiB hands half its keys to a new object, named by its bits, and callers follow the split when an old shard answers `RouteChanged`. That fits Poneglyph's index shards, which own field buckets as do-kit's shards own keys. It does not fit the partitions. A write has no key that must live in one place: it can go to any partition. What must hold across partitions is the watermark, the epoch below which every partition's writes are in the index, and a graph that gains a partition must never let the watermark pass an epoch the new partition could still write at. do-kit has no such cross-shard invariant to keep, and importing it would bring its routing for keys the partitions do not have. Durability PR #129 grows partitioned queues through epochs, with the same kind of invariant, and the partitions follow it. Nothing is imported from either.

## Decision

1. **The root owns the layout.** Each graph's `GraphRootDO` makes the layout on first use, keeps it in SQLite, and serves it to Workers, which cache it for 10 s (`storage/operations.ts#layoutFor`). A layout is a version, the partitions as eras, and the index shards as leaves of a tree (`storage/layout.ts`).
2. **Partitions grow in eras.** An era adds partitions `[from, from + count)` starting at epoch `since`. Growing appends an era; nothing is ever removed, so a read token from before stays valid.
3. **Growth goes through partition 0.** The root keeps the new layout as pending, installs it in partition 0, which starts the era one epoch past the last it has closed, and only then publishes it (`GraphRootDO.publishGrowth`, `PartitionDO.install`). Every index shard reads partition 0 on every flush, so no shard's watermark is past that epoch, and partition 0 holds a shard that has not heard of the era below it while telling it the layout (`capFor`). A partition the era adds never stamps a write below `since` (`PartitionDO.learn`). Together these keep the watermark covering every partition.
4. **Token homes move only to new partitions.** A write with a client request token goes to its token's home, `homeOf(hash, partitions)`, by jump consistent hashing (Lamping and Veach, 2014): when the count grows, a token stays where it was or moves to a new partition. A write without a token goes to any partition.
5. **A moved token is claimed.** A new home asks the token's earlier homes from eras that ended within the token window, plus 30 s for clocks, before storing it (`PartitionDO.claimThenStore`). An earlier home that holds it answers, and the retry is a replay of the first write. Asking also tells the earlier home the new layout; from then on it answers writes of tokens that moved away with `moved` and the layout, and the Worker sends them on (`PartitionDO.claim`, `transact`). A retry across a growth is stored once.
6. **The policy.** The first index shard sums the calls every partition took over 5 s and reports them. The root grows when they average more than `GROW_ABOVE_CALLS` (300) a partition, or after three overload reports from Workers within 5 s; to at least twice the partitions, and enough for 150 calls a second each, up to 512, and not more often than every 10 s (`growthTarget`). 300 is an estimate: below the 500 a second at p99 under 100 ms measured in RFD0008, since one partition's capacity depended on where it ran.
7. **Index shards split in two.** A shard is a leaf `(depth, prefix)` owning the buckets `b` with `b % 2^depth = prefix`, of 64. One that was behind for five flushes in a row asks to split; the root splits a leaf at most every 10 s. The first half keeps its object, named by its prefix; the second takes the moved buckets' segment names and the watermark (`IndexShardDO.split`, `adopt`). No data moves: segments stay in R2. Until the second half reports, the manifest names its buckets' segments from the shard it split from. A shard of one bucket cannot split, so one hot field is still one shard's work.
8. **0.1 graphs keep their data.** A root or shard written by 0.1 is converted when it starts: the old layout becomes the first era, its shards the leaves of a full tree, and the old tables are dropped. 0.1 gave shard k the buckets with `b % shards = k`, which is a tree only when the count is a power of two. A 0.1 graph with any other count, such as the 3 shards an id ending in `-p64` had, is refused with a reason on writes and stays readable. 0.1's default, 16 partitions and one shard, converts.
9. **Graphs can be made before their first write.** `createGraph` (`PUT /v1/graphs/:id`) makes the layout and an empty manifest, so the graph is listed, with the instance's initial partitions or counts given for a known load. The benchmark uses it to measure one layout per point, with growth turned off.

## The spec

`specs/growing-partitions.ts` models a client, the root, two partitions and one index shard through a growth, with lost answers and one partition restart. It explores 846,599 states in full. Its properties hold: the watermark covers every partition, a token is stored once, every acknowledged write is stored, and every write is answered. Each rule is needed: without the growth through partition 0 the watermark breaks in 12 events; without new partitions starting at their epoch, in 14; without claims a token is stored twice in 10; without the fence, in 12. Without the partition keeping a claim in progress across its restart, a 22-event history leaves a write unanswered; the code fails the calls in flight instead, and the caller's retry with the same token claims again, which ends the same. The spec leaves out shard splits, shrinking and trimming.

## Validation

In workerd (Miniflare), against real partitions, shards and R2 (`packages/poneglyph/tests/storage/{growth,layout}.test.ts`, 18 tests): a graph grown from 2 to 6 partitions while written answers all 80 writes once indexed, and each new partition's writes are at or after its era; a retry across the growth is answered from the earlier home with the first transaction, stored once, and a changed payload is still a conflict; a write routed by the old layout is moved on to the new home and stored there once; partition 0 answers the same epoch when asked again; three overload reports double the partitions; the first shard's reports carry the partitions' call rate; a split leaves both halves with segments and every fact readable; a 0.1 root and shard convert, and a 3-shard one is refused. Over 2,000 random tokens and counts up to 80, a token's home only stays or moves to the new partition, and every split keeps every bucket owned once.

Not measured: growth under hosted load, the time from a growth to Workers using the new partitions (at most the 10 s cache plus the install, by design), and splits under load.

## Alternatives

- **do-kit's `ShardedObject` for the partitions.** See Context: it routes keys, and the partitions need a watermark across all of them.
- **Recomputing homes with modulo.** Growing from n to m partitions would move most tokens between old partitions, which would then all need claims and fences. Jump hashing moves only `1 - n/m` of them, and only to new partitions.
- **Fixed layouts chosen at creation.** Simple, and what 0.1 did; the owner asked for layouts that follow the load.
- **Shrinking.** Durability halves a queue after 30 min in which half its partitions would have been enough. Partitions here only ever hold the last few minutes of writes, so an idle partition costs almost nothing; shrinking is left out until it is measured to matter.

## Open

- Shrinking, and splitting a hot bucket.
- Durability PR #129 saw stalls after large resizes. The growth here is at most a doubling or the rate's need every 10 s, up to 512; untested at that scale.
- The 300 calls a second threshold, and the five behind flushes before a split, are estimates to measure.

## References

- [`specs/growing-partitions.ts`](../../specs/growing-partitions.ts): the protocol and its rules.
- [RFD0008](RFD0008-fast-state-facts.md): partitioned logs, epochs and the watermark.
- [do-kit](https://github.com/leostera/do-kit) `src/sharded/index.ts`: `ShardedObject`, `DEFAULT_SPLIT_POLICY`, `RouteChanged`.
- [Durability PR #129](https://github.com/avenceslau/durability/pull/129): one queue at 100,000 sends a second, resized through epochs.
- John Lamping and Eric Veach, "A Fast, Minimal Memory, Consistent Hash Algorithm", 2014.
