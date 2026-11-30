// What storage needs from the Worker that hosts it, and where a graph's objects live.

import type { PartitionDO } from "./partition.js";
import type { SegmentStore } from "./segment.js";
import type { GraphRootDO } from "./root.js";
import type { IndexShardDO } from "./shard.js";

/** The bindings storage reads. A Worker hosting graphs binds these names; the text settings are optional. */
export interface StorageEnv {
  PARTITIONS: DurableObjectNamespace<PartitionDO>;
  SHARDS: DurableObjectNamespace<IndexShardDO>;
  ROOTS: DurableObjectNamespace<GraphRootDO>;
  /** Segments, manifests and the archived log. */
  INDEX: R2Bucket;
  /** Partitions of a graph whose id does not end in -p<n>. Default 16. */
  DEFAULT_PARTITIONS?: string;
  /** Where partitions, shards and roots are created; advisory, applied on creation only. Default: none. */
  LOCATION_HINT?: string;
  /** How long a partition keeps a row after the index has it, and so honours its client request tokens. Default 5 minutes. */
  TOKEN_WINDOW_MS?: string;
  /** How often a partition holding rows the index has not reached checks that the index shards run. Default 30 s. */
  INDEX_CHECK_MS?: string;
  /** The Worker's own origin, for Cache API keys of segment ranges. Default: empty, read R2 only. */
  CACHE_ORIGIN?: string;
}

export type Settings = Readonly<{
  locationHint: DurableObjectLocationHint | undefined;
  tokenWindowMs: number;
  indexCheckMs: number;
  defaultPartitions: number;
}>;

const HINTS: ReadonlySet<string> = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);
const MAX_PARTITIONS = 512;
const MAX_SHARDS = 32;
const DEFAULT_PARTITIONS = 16;
const DEFAULT_TOKEN_WINDOW_MS = 5 * 60_000;
const DEFAULT_INDEX_CHECK_MS = 30_000;

function integerSetting(input: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (input === undefined || input === "") return fallback;
  const value = Number(input);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

export function settings(env: StorageEnv): Settings {
  const hint = env.LOCATION_HINT ?? "";
  if (hint !== "" && !HINTS.has(hint)) throw new Error("LOCATION_HINT must be a Durable Object location hint");
  return {
    locationHint: hint === "" ? undefined : (hint as DurableObjectLocationHint),
    tokenWindowMs: integerSetting(env.TOKEN_WINDOW_MS, DEFAULT_TOKEN_WINDOW_MS, "TOKEN_WINDOW_MS", 1_000, 24 * 60 * 60_000),
    indexCheckMs: integerSetting(env.INDEX_CHECK_MS, DEFAULT_INDEX_CHECK_MS, "INDEX_CHECK_MS", 1_000, 60 * 60_000),
    defaultPartitions: integerSetting(env.DEFAULT_PARTITIONS, DEFAULT_PARTITIONS, "DEFAULT_PARTITIONS", 1, MAX_PARTITIONS),
  };
}

export type Layout = Readonly<{ partitions: number; shards: number }>;

/**
 * A graph's partitions and index shards. Graphs are not resized yet (RFD0008 slice 6), so both
 * are fixed when a graph is first written, by its id: `bench-1-p64` has 64 partitions and the
 * default shards for them, `bench-1-p64-s4` has 4 shards, and any other id has DEFAULT_PARTITIONS.
 */
export function layoutOf(env: StorageEnv, graph: string): Layout {
  const match = /-p(\d{1,3})(?:-s(\d{1,2}))?$/.exec(graph);
  const partitions = match === null ? settings(env).defaultPartitions : Number(match[1]);
  if (partitions < 1 || partitions > MAX_PARTITIONS) throw new RangeError(`a graph has 1 to ${MAX_PARTITIONS} partitions`);
  const shardsText = match?.[2];
  const shards = shardsText === undefined ? Math.ceil(partitions / 25) : Number(shardsText);
  if (shards < 1 || shards > MAX_SHARDS) throw new RangeError(`a graph has 1 to ${MAX_SHARDS} index shards`);
  return { partitions, shards };
}

export function partitionsOf(env: StorageEnv, graph: string): number {
  return layoutOf(env, graph).partitions;
}

function options(env: StorageEnv): DurableObjectNamespaceGetDurableObjectOptions {
  const hint = settings(env).locationHint;
  return hint === undefined ? {} : { locationHint: hint };
}

export function partitionStub(env: StorageEnv, graph: string, partition: number) {
  return env.PARTITIONS.get(env.PARTITIONS.idFromName(`${graph}/partition/${partition}`), options(env));
}

export function shardStub(env: StorageEnv, graph: string, shard: number) {
  return env.SHARDS.get(env.SHARDS.idFromName(`${graph}/shard/${shard}`), options(env));
}

export function rootStub(env: StorageEnv, graph: string) {
  return env.ROOTS.get(env.ROOTS.idFromName(`${graph}/root`), options(env));
}

export function segmentStore(env: StorageEnv): SegmentStore {
  const origin = env.CACHE_ORIGIN ?? "";
  return {
    r2: env.INDEX,
    cacheKey: origin === "" ? null : (name, offset, length) => `${origin}/_segments/${encodeURIComponent(name)}?o=${offset}&l=${length}`,
  };
}

export function manifestKey(graph: string): string {
  return `graphs/${graph}/manifest.json`;
}
