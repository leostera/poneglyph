// Projections (RFD0016): static configuration, selector definitions, sink contracts, and runtime
// state types. Runs in both Node (when `cf` loads cloudflare.config.ts) and Workers.

import type { FactValue } from "./fact-value.js";

export const PROJECTION_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export const DEFAULT_MAX_ENTITIES = 100;
export const MAX_BATCH_ENTITIES = 1_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const MAX_RETRY_ATTEMPTS = 100;
export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;

/**
 * Selects which entity changes a projection delivers. When multiple criteria are set, an entity
 * must match all of them (intersection). Omit to deliver every entity touched by any fact change.
 */
export type ProjectionSelector = Readonly<{
  /**
   * Entity kind(s) to watch: matches entities that hold a type fact for one of these kinds at the
   * watermark, or whose type fact for one of these kinds was asserted or retracted in the batch.
   */
  entityKind?: string | readonly string[];
  /**
   * Explicit field that holds an entity's kind (e.g. `"type"` or `"schema:entity:type"`). When
   * omitted, uses `schema:entity:type` plus any field declared `schema:field:subfield_of` it.
   */
  typeField?: string;
  /** Fact-based filter: matches entities touched by an assertion or retraction of any named field. */
  fields?: readonly string[];
  /**
   * Datalog-like filter evaluated at the watermark. Must bind at least one variable (`E` if
   * present, otherwise the first variable). Also fires when a fact matching one of its predicates
   * is retracted on an entity.
   */
  where?: string;
}>;

export type ProjectionWorkerSinkConfig = Readonly<{
  kind: "worker";
  /** Target Worker name, wired automatically as a Workers RPC service binding. */
  worker: string;
  /** Optional named WorkerEntrypoint export on the target Worker. */
  entrypoint?: string;
}>;

export type ProjectionR2SinkConfig = Readonly<{
  kind: "r2";
  /** Target R2 bucket name, wired automatically as an R2 binding. */
  bucket: string;
  /** Key prefix before `<ns>/<kind>/<id>.json`. Default `"entities/"`. */
  prefix?: string;
}>;

export type ProjectionSinkConfig = ProjectionWorkerSinkConfig | ProjectionR2SinkConfig;

export type ProjectionBatchOptions = Readonly<{
  /** Max deduplicated entity IDs per delivery batch (1..1,000; default 100). */
  maxEntities?: number;
}>;

export type ProjectionRetryOptions = Readonly<{
  /** Max delivery attempts before dead-lettering or entering error state (1..100; default 5). */
  maxAttempts?: number;
  /** Initial retry delay in ms (100..60,000; default 1,000). */
  initialBackoffMs?: number;
  /** Maximum exponential backoff delay in ms (initialBackoffMs..3,600,000; default 60,000). */
  maxBackoffMs?: number;
}>;

export type ProjectionConfig = Readonly<{
  /** Graph(s) to watch: a graph ID, a list of graph IDs, or `"*"` for every graph. */
  graph: string | readonly string[];
  /** Optional selector narrowing which entity changes are delivered. */
  select?: ProjectionSelector;
  /** Where to deliver matching entity IDs. */
  sink: ProjectionSinkConfig;
  batch?: ProjectionBatchOptions;
  retry?: ProjectionRetryOptions;
  /** Park batches in the dead-letter queue after retries exhaust (default `true`). */
  deadLetter?: boolean;
  /** Start delivering automatically when the graph publishes watermarks (default `true`). */
  autoStart?: boolean;
}>;

export type ProjectionDefinitions = Readonly<Record<string, ProjectionConfig>>;

export type ProjectionDeliveryReason = "live" | "backfill" | "replay";

/** Plain structured-cloneable batch delivered over Workers RPC to `ProjectionSink.onProjectionBatch`. */
export type ProjectionDelivery = Readonly<{
  projection: string;
  graph: string;
  watermark: number;
  deliveryId: string;
  reason: ProjectionDeliveryReason;
  entities: readonly string[];
}>;

/** Interface implemented by a bound WorkerEntrypoint receiving projection batches over RPC. */
export interface ProjectionSink {
  onProjectionBatch(batch: ProjectionDelivery): Promise<void> | void;
}

/** Built-in R2 projection object written per entity. Retracted entities keep `facts: []` as a tombstone. */
export type ProjectionEntityDocument = Readonly<{
  id: string;
  graph: string;
  watermark: number;
  updatedAt: number;
  facts: readonly Readonly<{ field: string; value: FactValue; source: string }>[];
}>;

export type ProjectionStatus = "running" | "stopped" | "error";
export type ProjectionBackfillStatus = "idle" | "running" | "completed";
export type ProjectionBackfillSince = "current" | number;

export type ProjectionEventKind =
  | "started"
  | "stopped"
  | "backfill_started"
  | "backfill_page"
  | "backfill_completed"
  | "batch_delivered"
  | "batch_failed"
  | "batch_dead_lettered"
  | "dead_letters_replayed"
  | "dead_letters_discarded";

export type ProjectionEvent = Readonly<{
  id: number;
  at: number;
  kind: ProjectionEventKind;
  reason: ProjectionDeliveryReason | null;
  deliveryId: string | null;
  watermark: number | null;
  entityCount: number | null;
  sampleEntities: readonly string[];
  durationMs: number | null;
  attempt: number | null;
  detail: string | null;
}>;

export type ProjectionPendingBatch = Readonly<{
  deliveryId: string;
  watermark: number;
  reason: ProjectionDeliveryReason;
  entityCount: number;
  sampleEntities: readonly string[];
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
}>;

export type ProjectionPartitionCursor = Readonly<{
  partition: number;
  lastSeq: number;
  lastTs: number;
  lastChunkKey: string;
}>;

export type ProjectionDeadLetter = Readonly<{
  deliveryId: string;
  watermark: number;
  reason: ProjectionDeliveryReason;
  entities: readonly string[];
  attempts: number;
  lastError: string;
  createdAt: number;
  failedAt: number;
}>;

/** Normalized projection descriptor serialized into the instance Worker's `PROJECTIONS_CONFIG` binding. */
export type ResolvedProjectionSelector = Readonly<{
  entityKinds: readonly string[];
  typeField: string | null;
  fields: readonly string[];
  where: string | null;
  whereEntityVar: string | null;
  whereFields: readonly string[];
}>;

export type ResolvedProjectionWorkerSink = Readonly<{ kind: "worker"; binding: string; worker: string; entrypoint?: string }>;
export type ResolvedProjectionR2Sink = Readonly<{ kind: "r2"; binding: string; bucket: string; prefix: string }>;
export type ResolvedProjectionSink = ResolvedProjectionWorkerSink | ResolvedProjectionR2Sink;

export type ResolvedProjectionConfig = Readonly<{
  name: string;
  graphs: readonly string[]; // ["*"] means all graphs
  select: ResolvedProjectionSelector;
  sink: ResolvedProjectionSink;
  batch: Readonly<{ maxEntities: number }>;
  retry: Readonly<{ maxAttempts: number; initialBackoffMs: number; maxBackoffMs: number }>;
  deadLetter: boolean;
  autoStart: boolean;
}>;

export type ProjectionState = Readonly<{
  name: string;
  graph: string;
  status: ProjectionStatus;
  sink: ResolvedProjectionSink;
  select: ResolvedProjectionSelector;
  cursorWatermark: number;
  graphWatermark: number;
  lagMs: number | null;
  backfill: Readonly<{
    status: ProjectionBackfillStatus;
    watermark: number;
    processed: number;
    startedAt: number | null;
    finishedAt: number | null;
  }>;
  counters: Readonly<{
    deliveredBatches: number;
    deliveredEntities: number;
    failedDeliveries: number;
    pendingBatches: number;
    deadLetters: number;
  }>;
  lastDeliveryAt: number | null;
  lastError: string | null;
}>;

export type ProjectionDetail = Readonly<{
  state: ProjectionState;
  config: Readonly<{
    graphs: readonly string[];
    batch: Readonly<{ maxEntities: number }>;
    retry: Readonly<{ maxAttempts: number; initialBackoffMs: number; maxBackoffMs: number }>;
    deadLetter: boolean;
    autoStart: boolean;
  }>;
  partitions: readonly ProjectionPartitionCursor[];
  pending: readonly ProjectionPendingBatch[];
  deadLetters: readonly ProjectionDeadLetter[];
  events: readonly ProjectionEvent[];
}>;

export type ParsedProjections = Readonly<{
  configs: readonly ResolvedProjectionConfig[];
  workerBindings: Readonly<Record<string, { type: "worker"; worker: string; exportName?: string }>>;
  r2Bindings: Readonly<Record<string, { type: "r2"; name: string }>>;
}>;

export const DEFAULT_R2_PREFIX = "entities/";

function encodeKeySegment(segment: string): string {
  if (segment === ".") return "%2E";
  if (segment === "..") return "%2E%2E";
  return encodeURIComponent(segment);
}

/**
 * Deterministic R2 object key for the built-in R2 entity projection.
 * Default layout: `entities/{ns}/{kind}/{id}.json` (e.g. `onepiece:crew:luffy` ->
 * `entities/onepiece/crew/luffy.json`). Two-part IDs (`crew:luffy`) use `graph` as `{ns}`;
 * single-segment IDs (`luffy`) use `graph` as `{ns}` and `"entity"` as `{kind}`.
 */
export function projectionEntityKey(prefix: string, graph: string, entity: string): string {
  const cleanPrefix = prefix === "" ? "" : prefix.endsWith("/") ? prefix : `${prefix}/`;
  if (!entity.includes("://")) {
    const parts = entity.split(":");
    if (parts.length >= 3) {
      const ns = parts[0]!;
      const kind = parts[1]!;
      const id = parts.slice(2).join(":");
      if (ns.length > 0 && kind.length > 0 && id.length > 0) {
        return `${cleanPrefix}${encodeKeySegment(ns)}/${encodeKeySegment(kind)}/${encodeKeySegment(id)}.json`;
      }
    } else if (parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0) {
      return `${cleanPrefix}${encodeKeySegment(graph)}/${encodeKeySegment(parts[0]!)}/${encodeKeySegment(parts[1]!)}.json`;
    }
  }
  return `${cleanPrefix}${encodeKeySegment(graph)}/entity/${encodeKeySegment(entity)}.json`;
}

/** Whether a resolved projection config applies to `graphId`. */
export function projectionMatchesGraph(config: Pick<ResolvedProjectionConfig, "graphs">, graphId: string): boolean {
  return config.graphs.includes("*") || config.graphs.includes(graphId);
}

/** Reads `PROJECTIONS_CONFIG` from Worker env (safe when unset or empty). */
export function readProjectionsConfig(input: unknown): readonly ResolvedProjectionConfig[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return [];
  return input.filter((entry): entry is ResolvedProjectionConfig =>
    typeof entry === "object" && entry !== null && "name" in entry && "graphs" in entry && "sink" in entry);
}
