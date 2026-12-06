// A graph's layout (RFD0011, specs/growing-partitions.ts): its partitions, added in eras, and its
// index shards, the leaves of a tree of field-bucket bits.
//
// Partitions only grow. An era adds partitions [from, from + count) and starts at epoch `since`:
// those partitions never stamp a write below it, and partition 0 chose it, one past the last epoch
// it had closed. The root keeps the layout and partition 0 a copy, which is how index shards that
// read an older one learn it before their watermark passes `since` (rule layoutThroughPartitionZero).
//
// A shard is a leaf (depth, prefix): it owns the buckets b with b mod 2^depth = prefix. Splitting
// it makes (depth + 1, prefix), the same object, and (depth + 1, prefix + 2^depth), a new one. Leaf
// prefixes are unique, so a shard's object is named by its prefix alone: a graph with one shard,
// or 2^d shards from the start, has the names it always had.

import { BUCKETS } from "./facts.js";

export type Era = Readonly<{
  /** The layout version that added it. */
  version: number;
  from: number;
  count: number;
  /** The first epoch its partitions may stamp. */
  since: number;
  /** When the root added it, in ms of its clock: how long a token may still be in an earlier home. */
  at: number;
}>;

export type Leaf = Readonly<{ depth: number; prefix: number }>;

/** `firstDepth`: the depth of the first layout's shards. A shard deeper than it was made by a split, from the shard it split from. */
export type Layout = Readonly<{ version: number; eras: readonly Era[]; shards: readonly Leaf[]; firstDepth: number }>;

/** What a partition keeps of the layout: enough to know its homes and floors. */
export type PartitionLayout = Readonly<{ version: number; eras: readonly Era[] }>;

/** Buckets are 2^MAX_DEPTH, so a shard splits at most this deep. */
export const MAX_DEPTH = Math.log2(BUCKETS);

/**
 * A graph's first layout: `partitions` partitions and a full tree of `shards` index shards, a power
 * of two. A graph laid out before layouts could change has the same, from time 0.
 */
export function initialLayout(partitions: number, shards: number, at: number): Layout {
  if (!isShardCount(shards)) throw new RangeError(`a graph's index shards are a power of two up to ${BUCKETS}, not ${shards}`);
  const depth = Math.log2(shards);
  return {
    version: 1,
    eras: [{ version: 1, from: 0, count: partitions, since: 0, at }],
    shards: Array.from({ length: shards }, (_, prefix) => ({ depth, prefix })),
    firstDepth: depth,
  };
}

/** Whether `shards` shards make a full tree of the layout: a power of two, up to one shard a bucket. */
export function isShardCount(shards: number): boolean {
  return Number.isSafeInteger(shards) && shards >= 1 && shards <= BUCKETS && Number.isInteger(Math.log2(shards));
}

export function partitionCount(layout: PartitionLayout): number {
  const last = layout.eras[layout.eras.length - 1];
  return last === undefined ? 0 : last.from + last.count;
}

export function eraOf(layout: PartitionLayout, partition: number): Era | undefined {
  return layout.eras.find((era) => partition >= era.from && partition < era.from + era.count);
}

/** The first epoch a partition may stamp: its era's start (rule newPartitionsStartAtTheirEpoch). */
export function floorOf(layout: PartitionLayout, partition: number): number {
  return eraOf(layout, partition)?.since ?? 0;
}

/**
 * The epoch a shard that read `version` must stay below until it reads the partitions added since:
 * the start of the first era it does not know, minus one. Infinity when it knows them all.
 */
export function capFor(layout: PartitionLayout, version: number): number {
  const unknown = layout.eras.find((era) => era.version > version);
  return unknown === undefined ? Infinity : unknown.since - 1;
}

/**
 * Jump consistent hashing (Lamping and Veach, 2014) over a seed: as the count grows, a seed's home
 * stays where it was or moves to one of the new partitions, never between old ones. The random
 * steps are xorshift32 from the seed, so the same seed always takes the same jumps.
 */
export function homeOf(seed: number, count: number): number {
  let b = -1;
  let j = 0;
  let x = seed >>> 0 || 0x9e3779b9;
  while (j < count) {
    b = j;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    j = Math.floor((b + 1) * (0x100000000 / (x + 1)));
  }
  return b;
}

/**
 * The partitions where a token may still be stored, other than its home now: its homes under the
 * counts of eras that ended within the token window (`windowMs` before `now`). A write is stored
 * at most once if its home asks these first (rule movedTokensAreClaimed).
 */
export function earlierHomes(layout: PartitionLayout, seed: number, now: number, windowMs: number): number[] {
  const home = homeOf(seed, partitionCount(layout));
  const homes = new Set<number>();
  for (let i = 0; i + 1 < layout.eras.length; i++) {
    const current = layout.eras[i];
    const next = layout.eras[i + 1];
    if (current === undefined || next === undefined) continue;
    if (now - next.at > windowMs) continue;
    const count = current.from + current.count;
    const earlier = homeOf(seed, count);
    if (earlier !== home) homes.add(earlier);
  }
  return [...homes].sort((a, b) => a - b);
}

export function owns(leaf: Leaf, bucket: number): boolean {
  return bucket % 2 ** leaf.depth === leaf.prefix;
}

export function ownerOf(layout: Layout, bucket: number): Leaf {
  const leaf = layout.shards.find((l) => owns(l, bucket));
  if (leaf === undefined) throw new Error(`no index shard owns bucket ${bucket}`);
  return leaf;
}

export function isLeaf(layout: Layout, leaf: Leaf): boolean {
  return layout.shards.some((l) => l.depth === leaf.depth && l.prefix === leaf.prefix);
}

/** The two halves of a leaf: the first keeps its object. */
export function halves(leaf: Leaf): readonly [Leaf, Leaf] {
  return [{ depth: leaf.depth + 1, prefix: leaf.prefix }, { depth: leaf.depth + 1, prefix: leaf.prefix + 2 ** leaf.depth }];
}

/** The layout with `count` partitions: an era of the new ones, which partition 0 gives its first epoch when it installs it. */
export function withEra(layout: Layout, count: number, at: number): Layout {
  const total = partitionCount(layout);
  if (count <= total) throw new RangeError(`a graph of ${total} partitions grows to more, not ${count}`);
  const version = layout.version + 1;
  return { ...layout, version, eras: [...layout.eras, { version, from: total, count: count - total, since: 0, at }] };
}

export function withSplit(layout: Layout, leaf: Leaf): Layout {
  if (!isLeaf(layout, leaf)) throw new RangeError(`shard ${leaf.prefix} at depth ${leaf.depth} is not a leaf of the layout`);
  if (leaf.depth >= MAX_DEPTH) throw new RangeError(`shard ${leaf.prefix} owns one bucket and cannot split`);
  const shards = layout.shards.flatMap((l) => (l.depth === leaf.depth && l.prefix === leaf.prefix ? [...halves(l)] : [l]));
  return { ...layout, version: layout.version + 1, shards: shards.sort((a, b) => a.prefix - b.prefix) };
}

export function partitionLayout(layout: Layout): PartitionLayout {
  return { version: layout.version, eras: layout.eras };
}

/** The newer of two layouts; a partition's copy may be newer than a shard's, or the reverse. */
export function newer<L extends PartitionLayout>(a: L, b: L | null | undefined): L {
  return b !== null && b !== undefined && b.version > a.version ? b : a;
}
