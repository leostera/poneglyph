// What storage needs from the Worker that hosts it, and where a graph's objects live.

import type { PartitionDO } from "./partition.js";
import type { ProjectionDO } from "./projection.js";
import type { SegmentStore } from "./segment.js";
import type { GraphRootDO } from "./root.js";
import type { IndexShardDO } from "./shard.js";

/** The bindings storage reads. A Worker hosting graphs binds these names; the text settings are optional. */
export interface StorageEnv {
  PARTITIONS: DurableObjectNamespace<PartitionDO>;
  SHARDS: DurableObjectNamespace<IndexShardDO>;
  ROOTS: DurableObjectNamespace<GraphRootDO>;
  /** Projections per (graph, projection) (RFD0016). Optional for older test harnesses without projections. */
  PROJECTIONS?: DurableObjectNamespace<ProjectionDO>;
  /** Serialized ResolvedProjectionConfig[] bound by poneglyph({ projections }). */
  PROJECTIONS_CONFIG?: unknown;
  /** Segments, manifests and the archived log. */
  INDEX: R2Bucket;
  /** Partitions a new graph starts with; it adds more as its writes grow (RFD0011). Default 16. */
  INITIAL_PARTITIONS?: string;
  /** Calls a second per partition, on average over a few seconds, above which a graph adds partitions. Default 300. */
  GROW_ABOVE_CALLS?: string;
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
  initialPartitions: number;
  growAboveCalls: number;
}>;

const HINTS: ReadonlySet<string> = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);
/** The most partitions a graph grows to: what one root notifies, and every index shard reads, each second. */
export const MAX_PARTITIONS = 512;
const INITIAL_PARTITIONS = 16;
const GROW_ABOVE_CALLS = 300;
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
    initialPartitions: integerSetting(env.INITIAL_PARTITIONS, INITIAL_PARTITIONS, "INITIAL_PARTITIONS", 1, MAX_PARTITIONS),
    growAboveCalls: integerSetting(env.GROW_ABOVE_CALLS, GROW_ABOVE_CALLS, "GROW_ABOVE_CALLS", 1, 100_000),
  };
}

function options(env: StorageEnv): DurableObjectNamespaceGetDurableObjectOptions {
  const hint = settings(env).locationHint;
  return hint === undefined ? {} : { locationHint: hint };
}

export function partitionStub(env: StorageEnv, graph: string, partition: number) {
  return env.PARTITIONS.get(env.PARTITIONS.idFromName(`${graph}/partition/${partition}`), options(env));
}

/** A shard's object is named by its leaf's prefix alone (layout.ts). */
export function shardStub(env: StorageEnv, graph: string, prefix: number) {
  return env.SHARDS.get(env.SHARDS.idFromName(`${graph}/shard/${prefix}`), options(env));
}

export function rootStub(env: StorageEnv, graph: string) {
  return env.ROOTS.get(env.ROOTS.idFromName(`${graph}/root`), options(env));
}

export function projectionStub(env: StorageEnv, graph: string, projection: string) {
  if (env.PROJECTIONS === undefined) throw new Error("PROJECTIONS Durable Object namespace is not bound");
  return env.PROJECTIONS.get(env.PROJECTIONS.idFromName(`${graph}/projection/${projection}`), options(env));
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
