import type { AccessEnv } from "./access.ts";
import type { PartitionDO } from "./partition.ts";
import type { SegmentStore } from "./segment.ts";
import type { GraphRootDO } from "./root.ts";
import type { IndexShardDO } from "./shard.ts";

export interface Env extends AccessEnv {
  PARTITIONS: DurableObjectNamespace<PartitionDO>;
  SHARDS: DurableObjectNamespace<IndexShardDO>;
  ROOTS: DurableObjectNamespace<GraphRootDO>;
  INDEX: R2Bucket;
  VERSION: WorkerVersionMetadata;
  GIT_COMMIT: string;
  /** Partitions of a graph whose id does not end in -p<n>. */
  DEFAULT_PARTITIONS: string;
  /** Where partitions and indexers are created. Advisory, and only applied on creation. */
  LOCATION_HINT: string;
  /** How long a partition keeps a row after the index has it, and so honours its client request tokens. */
  TOKEN_WINDOW_MS: string;
  /** How often a partition holding rows the index has not reached checks that the index shards run. */
  INDEX_CHECK_MS: string;
  /** The Worker's own origin, for Cache API keys of segment ranges; empty to read R2 only. */
  CACHE_ORIGIN: string;
}

export type Settings = Readonly<{ locationHint: DurableObjectLocationHint; tokenWindowMs: number; indexCheckMs: number; defaultPartitions: number }>;

const HINTS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);
const MAX_PARTITIONS = 512;
const MAX_SHARDS = 32;

export function settings(env: Env): Settings {
  const tokenWindowMs = Number(env.TOKEN_WINDOW_MS);
  const defaultPartitions = Number(env.DEFAULT_PARTITIONS);
  const indexCheckMs = Number(env.INDEX_CHECK_MS);
  if (!Number.isSafeInteger(tokenWindowMs) || tokenWindowMs < 10_000) throw new Error("TOKEN_WINDOW_MS must be at least 10000");
  if (!Number.isSafeInteger(indexCheckMs) || indexCheckMs < 1_000) throw new Error("INDEX_CHECK_MS must be at least 1000");
  if (!Number.isSafeInteger(defaultPartitions) || defaultPartitions < 1 || defaultPartitions > MAX_PARTITIONS) throw new Error("DEFAULT_PARTITIONS is out of range");
  if (!HINTS.has(env.LOCATION_HINT)) throw new Error("LOCATION_HINT must be a Durable Object location hint");
  return { locationHint: env.LOCATION_HINT as DurableObjectLocationHint, tokenWindowMs, indexCheckMs, defaultPartitions };
}

export type Layout = Readonly<{ partitions: number; shards: number }>;

/**
 * A graph's partitions and index shards. The prototype has no resizing (RFD0008 slice 6), so both
 * are part of the graph's id: `bench-1-p64` has 64 partitions and the default shards for them,
 * `bench-1-p64-s4` has 4 shards, and any other id has DEFAULT_PARTITIONS.
 */
export function layoutOf(env: Env, graph: string): Layout {
  const match = /-p(\d{1,3})(?:-s(\d{1,2}))?$/.exec(graph);
  const partitions = match === null ? settings(env).defaultPartitions : Number(match[1]);
  if (partitions < 1 || partitions > MAX_PARTITIONS) throw new RangeError(`a graph has 1 to ${MAX_PARTITIONS} partitions`);
  const shards = match?.[2] === undefined ? Math.ceil(partitions / 25) : Number(match[2]);
  if (shards < 1 || shards > MAX_SHARDS) throw new RangeError(`a graph has 1 to ${MAX_SHARDS} index shards`);
  return { partitions, shards };
}

export function partitionsOf(env: Env, graph: string): number {
  return layoutOf(env, graph).partitions;
}

export function partitionStub(env: Env, graph: string, partition: number) {
  return env.PARTITIONS.get(env.PARTITIONS.idFromName(`${graph}/partition/${partition}`), { locationHint: settings(env).locationHint });
}

export function shardStub(env: Env, graph: string, shard: number) {
  return env.SHARDS.get(env.SHARDS.idFromName(`${graph}/shard/${shard}`), { locationHint: settings(env).locationHint });
}

export function rootStub(env: Env, graph: string) {
  return env.ROOTS.get(env.ROOTS.idFromName(`${graph}/root`), { locationHint: settings(env).locationHint });
}

export function segmentStore(env: Env): SegmentStore {
  const origin = env.CACHE_ORIGIN;
  return {
    r2: env.INDEX,
    cacheKey: origin ? (name, offset, length) => `${origin}/_segments/${encodeURIComponent(name)}?o=${offset}&l=${length}` : null,
  };
}

export function manifestKey(graph: string): string {
  return `graphs/${graph}/manifest.json`;
}
