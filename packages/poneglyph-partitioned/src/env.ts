import type { AccessEnv } from "./access.ts";
import type { IndexerDO } from "./indexer.ts";
import type { PartitionDO } from "./partition.ts";

export interface Env extends AccessEnv {
  PARTITIONS: DurableObjectNamespace<PartitionDO>;
  INDEXERS: DurableObjectNamespace<IndexerDO>;
  INDEX: R2Bucket;
  VERSION: WorkerVersionMetadata;
  GIT_COMMIT: string;
  /** Partitions of a graph whose id does not end in -p<n>. */
  DEFAULT_PARTITIONS: string;
  /** Where partitions and indexers are created. Advisory, and only applied on creation. */
  LOCATION_HINT: string;
  /** How long a partition keeps a row after the index has it, and so honours its client request tokens. */
  TOKEN_WINDOW_MS: string;
}

export type Settings = Readonly<{ locationHint: DurableObjectLocationHint; tokenWindowMs: number; defaultPartitions: number }>;

const HINTS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);
const MAX_PARTITIONS = 512;

export function settings(env: Env): Settings {
  const tokenWindowMs = Number(env.TOKEN_WINDOW_MS);
  const defaultPartitions = Number(env.DEFAULT_PARTITIONS);
  if (!Number.isSafeInteger(tokenWindowMs) || tokenWindowMs < 10_000) throw new Error("TOKEN_WINDOW_MS must be at least 10000");
  if (!Number.isSafeInteger(defaultPartitions) || defaultPartitions < 1 || defaultPartitions > MAX_PARTITIONS) throw new Error("DEFAULT_PARTITIONS is out of range");
  if (!HINTS.has(env.LOCATION_HINT)) throw new Error("LOCATION_HINT must be a Durable Object location hint");
  return { locationHint: env.LOCATION_HINT as DurableObjectLocationHint, tokenWindowMs, defaultPartitions };
}

/**
 * A graph's partition count. The prototype has no resizing (RFD0008 slice 6), so the count is part
 * of the graph's id: `bench-1-p64` has 64 partitions, any other id has DEFAULT_PARTITIONS.
 */
export function partitionsOf(env: Env, graph: string): number {
  const match = /-p(\d{1,3})$/.exec(graph);
  if (match === null) return settings(env).defaultPartitions;
  const n = Number(match[1]);
  if (n < 1 || n > MAX_PARTITIONS) throw new RangeError(`a graph has 1 to ${MAX_PARTITIONS} partitions`);
  return n;
}

export function partitionStub(env: Env, graph: string, partition: number) {
  return env.PARTITIONS.get(env.PARTITIONS.idFromName(`${graph}/partition/${partition}`), { locationHint: settings(env).locationHint });
}

export function indexerStub(env: Env, graph: string) {
  return env.INDEXERS.get(env.INDEXERS.idFromName(`${graph}/indexer`), { locationHint: settings(env).locationHint });
}

export function manifestKey(graph: string): string {
  return `graphs/${graph}/manifest.json`;
}
