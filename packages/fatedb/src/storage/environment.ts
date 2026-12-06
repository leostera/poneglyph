// What storage needs from the Worker that hosts it, its Durable Object RPC contracts,
// and where a graph's objects live. Kept free of imports from DO implementation files
// so storage modules form a strict acyclic dependency graph.

import { waitUntil } from "cloudflare:workers";
import type { FactDraft } from "../domain/fact.js";
import type { TransactionId } from "../domain/identifiers.js";
import type {
  ObservabilityDimension, ObservabilityFilters, ObservabilityRange, QueryStatsResponse,
  TelemetryBatch, TrafficResponse,
} from "../telemetry/model.js";
import type {
  ProjectionBackfillSince, ProjectionDeadLetter, ProjectionDetail, ProjectionState,
} from "../domain/projection.js";
import type { StoredTx, WireFact } from "./facts.js";
import type { HistogramData } from "../domain/histogram.js";
import type { Key } from "./keys.js";
import type { Layout, Leaf, PartitionLayout } from "./layout.js";
import type { SegmentRef, SegmentStore } from "./segment.js";

// PartitionDO RPC contract

export type LogRow = Readonly<{ seq: number; txs: readonly StoredTx[] }>;
/** `archived`: the last row the partition has written to a chunk; rows above it are only in the partition. */
export type LogRows = Readonly<{ archived: number; rows: readonly LogRow[] }>;

export type AppendInput = Readonly<{
  graph: string;
  partition: number;
  /** The layout the Worker routed the write by. */
  layout: PartitionLayout;
  facts: readonly FactDraft[];
  tokenHash: string | null;
  payloadHash: string;
  session: string;
  after: number;
  /** The request's size, to keep one SQLite row under 2 MB without serializing twice. */
  bytes: number;
}>;

/** `sameSession`: whether the session that made a replayed write is the caller's. `moved`: the token's home is another partition in `layout`. */
export type AppendResult =
  | Readonly<{ kind: "stored"; txId: TransactionId; key: Key }>
  | Readonly<{ kind: "replayed"; txId: TransactionId; key: Key; sameSession: boolean }>
  | Readonly<{ kind: "conflict" }>
  | Readonly<{ kind: "moved"; layout: PartitionLayout }>;

export type HandoffInput = Readonly<{
  partition: number;
  from: number;
  maxFacts: number;
  maxBytes: number;
  shard: number;
  shards: number;
  layout: PartitionLayout;
  /** Advance and persist `closed` even if this partition holds no rows above `from`. */
  forceClose?: boolean;
}>;

/**
 * `covered`: the highest epoch whose facts for the shard are all in `facts` (or were handed off
 * before). `open`: true when rows exist in an epoch above `covered` (e.g. the current open slot).
 * `layout`: the partition's, when newer than the shard's. `calls`: the writes it took in
 * the last few seconds, and `windowMs` how long that is.
 */
export type Handoff = Readonly<{
  closed: number;
  covered: number;
  txs: number;
  facts: WireFact[];
  layout: PartitionLayout | null;
  calls: number;
  windowMs: number;
  pending: number;
  open?: boolean;
}>;

export type TokenRecord = Readonly<{ txId: TransactionId; key: Key; payloadHash: string; session: string }>;
export type Claim = Readonly<{ record: TokenRecord | null }>;
export type Tail = Readonly<{ txs: StoredTx[]; floor: number }>;

export type PartitionStats = Readonly<{
  partition: number;
  commits: number;
  txs: number;
  replays: number;
  conflicts: number;
  maxBatch: number;
  rows: number;
  tokens: number;
  closed: number;
  floor: number;
  indexed: number;
  archived: number;
  lastEpoch: number;
  pending: number;
  startedAt: number;
  /** The layout version it knows, and the writes it took in the last few seconds. */
  layoutVersion: number;
  calls: number;
  /** How many times this partition has started, including this one. */
  boots: number;
  isolate: string;
  /** The data center this partition runs in, once it has looked. */
  colo: string | null;
  /** From an append's handler starting to its answer: the partition's own service time, queueing in it included. */
  service: HistogramData;
}>;

export interface PartitionRpc extends Rpc.DurableObjectBranded {
  append(input: AppendInput): Promise<AppendResult>;
  claim(input: Readonly<{ graph: string; partition: number; tokenHash: string; layout: PartitionLayout }>): Promise<Claim>;
  install(input: Readonly<{ graph: string; partition: number; layout: PartitionLayout }>): Promise<Readonly<{ since: number; at: number }>>;
  handoff(input: HandoffInput): Promise<Handoff>;
  sessionTail(input: Readonly<{ session: string; watermark: number }>): Promise<Tail>;
  watermark(input: Readonly<{ watermark: number }>): Promise<void>;
  logRows(input: Readonly<{ after: number; limit: number }>): Promise<LogRows>;
  logHead(input: Readonly<{ watermark: number }>): Promise<Readonly<{ seq: number; ts: number; offset: number; archived: number }>>;
  stats(): Promise<PartitionStats>;
  alarm(): Promise<void>;
}

// IndexShardDO RPC contract

/** The calls the partitions took over their last few seconds, summed by the shard that owns bucket 0. */
export type Load = Readonly<{ calls: number; windowMs: number; pending: number; partitions: number }>;

export type ShardInput = Readonly<{ graph: string; leaf: Leaf; layout: Layout; immediate?: boolean }>;

/** What a shard's new half takes over: its buckets' segments, and the watermark they are at. */
export type AdoptInput = Readonly<{
  graph: string;
  leaf: Leaf;
  layout: PartitionLayout;
  watermark: number;
  seq: number;
  facts: number;
  buckets: Readonly<Record<string, readonly SegmentRef[]>>;
}>;

export type FlushStat = Readonly<{
  at: number;
  watermark: number;
  stalenessMs: number;
  txs: number;
  facts: number;
  segments: number;
  compacted: number;
  handoffMs: number;
  r2Ms: number;
  reportMs: number;
  totalMs: number;
  behind: boolean;
}>;

export type ShardStatus = Readonly<{
  shard: number;
  depth: number;
  layoutVersion: number;
  watermark: number;
  graphWatermark: number;
  facts: number;
  segments: number;
  /**
   * What its live segments in R2 hold: their facts and bytes. `facts` above counts every fact it has
   * flushed, and goes down only when it splits; these go down when a merge drops what it supersedes.
   */
  liveFacts: number;
  bytes: number;
  /** Merges done since this shard started, and how long the last one took. */
  compactions: Readonly<{ runs: number; segmentsIn: number; bytesIn: number; lastMs: number; maxMs: number }>;
  flushes: readonly FlushStat[];
  errors: readonly string[];
}>;

export interface ShardRpc extends Rpc.DurableObjectBranded {
  start(input: ShardInput): Promise<void>;
  adopt(input: AdoptInput): Promise<void>;
  status(brief?: boolean): Promise<ShardStatus>;
  alarm(): Promise<void>;
}

// GraphRootDO RPC contract

export type ShardReport = Readonly<{
  graph: string;
  leaf: Leaf;
  watermark: number;
  facts: number;
  buckets: Readonly<Record<string, readonly SegmentRef[]>>;
  /** Monotonic sequence of the shard's flush/compaction, so the shard knows when a manifest drops its retired segments. */
  seq?: number;
  load?: Load;
  /** The shard cannot keep up and asks to be split. */
  split?: boolean;
}>;

export type ReportAnswer = Readonly<{ watermark: number; layout: Layout; publishedSeq: number }>;

export type RootStatus = Readonly<{
  graph: string | null;
  layout: Layout | null;
  partitions: number;
  shards: number;
  /** What the last manifest published. */
  watermark: number;
  stalenessMs: number;
  /** Each shard's watermark, by its leaf's prefix, as of its last report. */
  shardWatermarks: Readonly<Record<string, number>>;
  /** Facts the shards have indexed, as of their last reports. */
  indexed: Readonly<{ facts: number }>;
  manifests: number;
  lastManifestAt: number;
  growth: Readonly<{ installing: boolean; lastGrewAt: number; callsPerSecond: number | null; overloads: number }>;
  /** How the root spends its time: reports taken, manifests written and how long, partition notification rounds. */
  counters: Readonly<{ reports: number; alarms: number; lastAlarmMs: number; maxAlarmMs: number; notifyRounds: number; lastNotifyMs: number; skippedNotifies: number }>;
  errors: readonly string[];
}>;

export interface RootRpc extends Rpc.DurableObjectBranded {
  layout(input: Readonly<{ graph: string; partitions?: number; shards?: number }>): Promise<Layout>;
  create(input: Readonly<{ graph: string; partitions?: number; shards?: number }>): Promise<Readonly<{ layout: Layout; created: boolean }>>;
  report(input: ShardReport): Promise<ReportAnswer>;
  overloaded(input: Readonly<{ graph: string }>): Promise<void>;
  ensureIndexing(input: Readonly<{ graph: string; immediate?: boolean; force?: boolean }>): Promise<Readonly<{ watermark: number }>>;
  resize(input: Readonly<{ graph: string; partitions: number }>): Promise<Layout>;
  split(input: Readonly<{ graph: string; prefix: number }>): Promise<Layout>;
  status(): Promise<RootStatus>;
  alarm(): Promise<void>;
}

// ProjectionDO RPC contract

export type WakeInput = Readonly<{ graph: string; projection: string; watermark: number; partitions: number }>;
export type IdentityInput = Readonly<{ graph: string; projection: string }>;
export type BackfillInput = IdentityInput & Readonly<{ since?: ProjectionBackfillSince }>;
export type ReplayDeadLettersInput = IdentityInput & Readonly<{ deliveryIds?: readonly string[] }>;

export interface ProjectionRpc extends Rpc.DurableObjectBranded {
  wake(input: WakeInput): Promise<void>;
  start(input: IdentityInput): Promise<ProjectionState>;
  stop(input: IdentityInput): Promise<ProjectionState>;
  backfill(input: BackfillInput): Promise<ProjectionState>;
  replayDeadLetters(input: ReplayDeadLettersInput): Promise<Readonly<{ replayed: number; state: ProjectionState }>>;
  discardDeadLetters(input: ReplayDeadLettersInput): Promise<Readonly<{ discarded: number; state: ProjectionState }>>;
  replayFromStart(input: IdentityInput): Promise<ProjectionState>;
  deadLetters(input: IdentityInput & Readonly<{ limit?: number }>): Promise<readonly ProjectionDeadLetter[]>;
  status(input: IdentityInput): Promise<ProjectionState>;
  detail(input: IdentityInput & Readonly<{ limit?: number }>): Promise<ProjectionDetail>;
  alarm(): Promise<void>;
}

// TelemetryDO RPC contract

export interface TelemetryRpc extends Rpc.DurableObjectBranded {
  ingest(batch: TelemetryBatch): Promise<void>;
  queryTraffic(input: Readonly<{
    range: ObservabilityRange;
    by: ObservabilityDimension | null;
    filters: ObservabilityFilters;
    allowedGraphs: readonly string[] | "*";
    deniedGraphs?: readonly string[];
    now?: number;
  }>): Promise<TrafficResponse>;
  queryQueries(input: Readonly<{
    range: ObservabilityRange;
    filters: ObservabilityFilters;
    allowedGraphs: readonly string[] | "*";
    deniedGraphs?: readonly string[];
    now?: number;
  }>): Promise<QueryStatsResponse>;
  /** Flushes pending in-memory deltas and prunes expired buckets through DurabilityAlarms. */
  flush(): Promise<void>;
  alarm(): Promise<void>;
}

// Worker bindings and settings

/** The bindings storage reads. A Worker hosting graphs binds these names; the text settings are optional. */
export interface StorageEnv {
  PARTITIONS: DurableObjectNamespace<PartitionRpc>;
  SHARDS: DurableObjectNamespace<ShardRpc>;
  ROOTS: DurableObjectNamespace<RootRpc>;
  /** Projections per (graph, projection) (RFD0016). Optional for older test harnesses without projections. */
  PROJECTIONS?: DurableObjectNamespace<ProjectionRpc>;
  /** Serialized ResolvedProjectionConfig[] bound by fatedb({ projections }). */
  PROJECTIONS_CONFIG?: unknown;
  /** Instance-wide traffic and query-shape telemetry rollups. Optional for older test harnesses. */
  TELEMETRY?: DurableObjectNamespace<TelemetryRpc>;
  /** Optional Workers Analytics Engine dataset for zero-DO-cost raw event telemetry. */
  ANALYTICS?: AnalyticsEngineDataset;
  /** Telemetry routing mode: "analytics" skips TelemetryDO writes when ANALYTICS is bound. */
  TELEMETRY_MODE?: string;
  /** Segments, manifests and the archived log. */
  INDEX: R2Bucket;
  /** Partitions a new graph starts with; it adds more as its writes grow (RFD0011). Default 1. */
  INITIAL_PARTITIONS?: string;
  /** Calls a second per partition, on average over a few seconds, above which a graph adds partitions. Default 1000. */
  GROW_ABOVE_CALLS?: string;
  /** Where partitions, shards and roots are created; advisory, applied on creation only. Default: none. */
  LOCATION_HINT?: string;
  /** How long a partition keeps a row after the index has it, and so honours its client request tokens. Default 5 minutes. */
  TOKEN_WINDOW_MS?: string;
  /** How often a partition holding rows the index has not reached checks that the index shards run. Default 30 s. */
  INDEX_CHECK_MS?: string;
  /** Interval between active index shard flushes in ms (100–300000). Default 2000. */
  FLUSH_MS?: string;
  /** Adaptive group-commit linger in ms applied only when a partition sustains write load (>= 10 writes/s). Default 10. */
  COMMIT_LINGER_MS?: string;
  /** The Worker's own origin, for Cache API keys of segment ranges. Default: empty, read R2 only. */
  CACHE_ORIGIN?: string;
  /** Test-only `vitest-spock/cloudflare` trace bridge; unbound in production (zero overhead). */
  SPOCK_TRACE?: SpockTraceBinding;
}

export interface SpockTraceBinding {
  fetch(input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<unknown>;
}

export type Settings = Readonly<{
  locationHint: DurableObjectLocationHint | undefined;
  tokenWindowMs: number;
  indexCheckMs: number;
  initialPartitions: number;
  growAboveCalls: number;
  flushMs: number;
  commitLingerMs: number;
}>;

const HINTS: ReadonlyMap<string, DurableObjectLocationHint> = new Map([
  ["wnam", "wnam"],
  ["enam", "enam"],
  ["sam", "sam"],
  ["weur", "weur"],
  ["eeur", "eeur"],
  ["apac", "apac"],
  ["oc", "oc"],
  ["afr", "afr"],
  ["me", "me"],
]);

/** The most partitions a graph grows to: what one root notifies, and every index shard reads, each second. */
export const MAX_PARTITIONS = 512;
const INITIAL_PARTITIONS = 1;
const GROW_ABOVE_CALLS = 1_000;
const DEFAULT_TOKEN_WINDOW_MS = 5 * 60_000;
const DEFAULT_INDEX_CHECK_MS = 30_000;
const DEFAULT_FLUSH_MS = 2_000;
const DEFAULT_COMMIT_LINGER_MS = 10;

function integerSetting(input: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (input === undefined || input === "") return fallback;
  const value = Number(input);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

export function settings(env: StorageEnv): Settings {
  const rawHint = env.LOCATION_HINT ?? "";
  let locationHint: DurableObjectLocationHint | undefined;
  if (rawHint !== "") {
    const parsed = HINTS.get(rawHint);
    if (parsed === undefined) throw new Error("LOCATION_HINT must be a Durable Object location hint");
    locationHint = parsed;
  }
  return {
    locationHint,
    tokenWindowMs: integerSetting(env.TOKEN_WINDOW_MS, DEFAULT_TOKEN_WINDOW_MS, "TOKEN_WINDOW_MS", 1_000, 24 * 60 * 60_000),
    indexCheckMs: integerSetting(env.INDEX_CHECK_MS, DEFAULT_INDEX_CHECK_MS, "INDEX_CHECK_MS", 1_000, 60 * 60_000),
    initialPartitions: integerSetting(env.INITIAL_PARTITIONS, INITIAL_PARTITIONS, "INITIAL_PARTITIONS", 1, MAX_PARTITIONS),
    growAboveCalls: integerSetting(env.GROW_ABOVE_CALLS, GROW_ABOVE_CALLS, "GROW_ABOVE_CALLS", 1, 100_000),
    flushMs: integerSetting(env.FLUSH_MS, DEFAULT_FLUSH_MS, "FLUSH_MS", 100, 300_000),
    commitLingerMs: integerSetting(env.COMMIT_LINGER_MS, DEFAULT_COMMIT_LINGER_MS, "COMMIT_LINGER_MS", 0, 50),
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

export function telemetryStub(env: StorageEnv) {
  if (env.TELEMETRY === undefined) return null;
  return env.TELEMETRY.get(env.TELEMETRY.idFromName("instance"), options(env));
}

export function segmentStore(env: StorageEnv): SegmentStore {
  const origin = env.CACHE_ORIGIN ?? "";
  return {
    r2: env.INDEX,
    colo: origin === "" ? null : { key: (name, offset, length) => `${origin}/_segments/${encodeURIComponent(name)}?o=${offset}&l=${length}`, fillLater: inBackground },
  };
}

export function manifestKey(graph: string): string {
  return `graphs/${graph}/manifest.json`;
}

export function cacheOrigin(env: StorageEnv): string | null {
  const origin = env.CACHE_ORIGIN ?? "";
  return origin === "" ? null : origin;
}

// Work a read starts and does not wait for: filling the colo cache, reading a newer manifest than
// the one it served. The request's context keeps it running after the answer (`waitUntil`), and a
// failure changes nothing: the next read does the same work again.

const pending = new Set<Promise<void>>();

/** Runs `work` after the answer, best effort. */
export function inBackground(work: () => Promise<unknown>): void {
  const task = bestEffort(work);
  pending.add(task);
  keepAlive(forget(task));
}

async function bestEffort(work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch {
    // A cache fill or a refresh that failed: the next read does it again.
  }
}

async function forget(task: Promise<void>): Promise<void> {
  await task;
  pending.delete(task);
}

function keepAlive(task: Promise<void>): void {
  try {
    waitUntil(task);
  } catch {
    // Outside a request there is no context to extend: the isolate runs the work while it lives.
  }
}

/** Tests only: waits for the background work this isolate has started, and what that started. */
export async function backgroundSettled(): Promise<void> {
  if (pending.size === 0) return;
  await Promise.all([...pending]);
  await backgroundSettled();
}

/**
 * Emit a live runtime protocol event to `env.SPOCK_TRACE` during conformance tests.
 * Call sites guard on `env.SPOCK_TRACE !== undefined`, so production pays zero allocation or I/O.
 */
export async function traceSpock(
  env: StorageEnv,
  graph: string,
  action: string,
  state: Readonly<Record<string, unknown>>,
): Promise<void> {
  const binding = env.SPOCK_TRACE;
  const origin = cacheOrigin(env);
  if (binding === undefined || origin === null) return;
  try {
    await binding.fetch(`${origin}/emit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: `runtime:${graph}`, line: { action, state } }),
    });
  } catch {
    // Trace collection is test-only and must never alter runtime execution.
  }
}
