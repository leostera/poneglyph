// Projections (RFD0016): static configuration, selector definitions, sink contracts, and runtime
// state types. Runs in both Node (when `cf` loads cloudflare.config.ts) and Workers.

import { parseDatalogQuery } from "../datalog/parser.js";
import type { FactValue } from "./fact-value.js";
import { parseGraphId } from "./graph-id.js";
import { MAX_URI_LENGTH, parseUri } from "./identifiers.js";
import { isRecord } from "./result.js";

export const PROJECTION_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_NAME = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
const ENTRYPOINT_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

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

/** Parses and validates `projections` from `cloudflare.config.ts` (`poneglyph({ projections })`). */
export function parseProjectionsConfig(input: ProjectionDefinitions | undefined): ParsedProjections {
  if (input === undefined) return { configs: [], workerBindings: {}, r2Bindings: {} };
  if (!isRecord(input)) throw new RangeError("projections must be an object keyed by projection name");

  const configs: ResolvedProjectionConfig[] = [];
  const workerBindings: Record<string, { type: "worker"; worker: string; exportName?: string }> = {};
  const r2Bindings: Record<string, { type: "r2"; name: string }> = {};
  const workerKeyToBinding = new Map<string, string>();
  const r2KeyToBinding = new Map<string, string>();
  let workerIdx = 0;
  let r2Idx = 0;

  for (const [name, raw] of Object.entries(input)) {
    if (!PROJECTION_NAME.test(name)) {
      throw new RangeError(`projection ${JSON.stringify(name)} must be 1 to 63 lowercase letters, digits, hyphens, or underscores, starting with a letter or digit`);
    }
    if (!isRecord(raw)) throw new RangeError(`projection ${JSON.stringify(name)} must be an object`);

    const graphs = parseGraphs(name, raw["graph"]);
    const select = parseSelector(name, raw["select"]);
    const sink = parseSink(name, raw["sink"], (worker, entrypoint) => {
      const key = `${worker}\0${entrypoint ?? ""}`;
      let binding = workerKeyToBinding.get(key);
      if (binding === undefined) {
        binding = `PROJECTION_WORKER_${workerIdx++}`;
        workerKeyToBinding.set(key, binding);
        workerBindings[binding] = entrypoint === undefined ? { type: "worker", worker } : { type: "worker", worker, exportName: entrypoint };
      }
      return binding;
    }, (bucket) => {
      let binding = r2KeyToBinding.get(bucket);
      if (binding === undefined) {
        binding = `PROJECTION_R2_${r2Idx++}`;
        r2KeyToBinding.set(bucket, binding);
        r2Bindings[binding] = { type: "r2", name: bucket };
      }
      return binding;
    });
    const batch = parseBatch(name, raw["batch"]);
    const retry = parseRetry(name, raw["retry"]);
    const deadLetter = raw["deadLetter"] === undefined ? true : parseBool(name, "deadLetter", raw["deadLetter"]);
    const autoStart = raw["autoStart"] === undefined ? true : parseBool(name, "autoStart", raw["autoStart"]);

    configs.push({ name, graphs, select, sink, batch, retry, deadLetter, autoStart });
  }

  return { configs, workerBindings, r2Bindings };
}

/** Reads `PROJECTIONS_CONFIG` from Worker env (safe when unset or empty). */
export function readProjectionsConfig(input: unknown): readonly ResolvedProjectionConfig[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return [];
  return input as readonly ResolvedProjectionConfig[];
}

function parseBool(projection: string, field: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new RangeError(`projection ${JSON.stringify(projection)}: ${field} must be a boolean`);
  return value;
}

function parseIntRange(projection: string, field: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`projection ${JSON.stringify(projection)}: ${field} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseGraphs(projection: string, raw: unknown): readonly string[] {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  if (list === null || list.length === 0) {
    throw new RangeError(`projection ${JSON.stringify(projection)}: graph must be a graph id, "*", or a non-empty list of graph ids`);
  }
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") throw new RangeError(`projection ${JSON.stringify(projection)}: graph entries must be strings`);
    if (item === "*") {
      if (list.length > 1) throw new RangeError(`projection ${JSON.stringify(projection)}: "*" cannot be combined with specific graph ids`);
      return ["*"];
    }
    const parsed = parseGraphId(item);
    if (!parsed.ok) throw new RangeError(`projection ${JSON.stringify(projection)}: invalid graph id ${JSON.stringify(item)} (${parsed.error.message})`);
    seen.add(parsed.value);
  }
  return [...seen].sort();
}

function parseSelector(projection: string, raw: unknown): ResolvedProjectionSelector {
  if (raw === undefined) {
    return { entityKinds: [], typeField: null, fields: [], where: null, whereEntityVar: null, whereFields: [] };
  }
  if (!isRecord(raw)) throw new RangeError(`projection ${JSON.stringify(projection)}: select must be an object`);

  const entityKinds: string[] = [];
  if (raw["entityKind"] !== undefined) {
    const list = typeof raw["entityKind"] === "string" ? [raw["entityKind"]] : Array.isArray(raw["entityKind"]) ? raw["entityKind"] : null;
    if (list === null || list.length === 0) throw new RangeError(`projection ${JSON.stringify(projection)}: select.entityKind must be a string or non-empty string list`);
    const seen = new Set<string>();
    for (const item of list) {
      if (typeof item !== "string" || item.length === 0 || item.length > MAX_URI_LENGTH) {
        throw new RangeError(`projection ${JSON.stringify(projection)}: select.entityKind entries must be non-empty strings up to ${MAX_URI_LENGTH} characters`);
      }
      if (!seen.has(item)) {
        seen.add(item);
        entityKinds.push(item);
      }
    }
  }

  let typeField: string | null = null;
  if (raw["typeField"] !== undefined) {
    const parsed = parseUri(raw["typeField"], "select.typeField");
    if (!parsed.ok) throw new RangeError(`projection ${JSON.stringify(projection)}: ${parsed.error.message}`);
    typeField = parsed.value;
  }

  const fields: string[] = [];
  if (raw["fields"] !== undefined) {
    if (!Array.isArray(raw["fields"]) || raw["fields"].length === 0) {
      throw new RangeError(`projection ${JSON.stringify(projection)}: select.fields must be a non-empty string list`);
    }
    const seen = new Set<string>();
    for (const item of raw["fields"]) {
      const parsed = parseUri(item, "select.fields");
      if (!parsed.ok) throw new RangeError(`projection ${JSON.stringify(projection)}: ${parsed.error.message}`);
      if (!seen.has(parsed.value)) {
        seen.add(parsed.value);
        fields.push(parsed.value);
      }
    }
  }

  let where: string | null = null;
  let whereEntityVar: string | null = null;
  const whereFields: string[] = [];
  if (raw["where"] !== undefined) {
    if (typeof raw["where"] !== "string" || raw["where"].trim() === "") {
      throw new RangeError(`projection ${JSON.stringify(projection)}: select.where must be a non-empty Datalog query string`);
    }
    const parsed = parseDatalogQuery(raw["where"]);
    if (!parsed.ok) throw new RangeError(`projection ${JSON.stringify(projection)}: select.where is not valid Datalog: ${parsed.error.message}`);
    const vars: string[] = [];
    const predicates = new Set<string>();
    for (const clause of parsed.value.facts) {
      predicates.add(clause.predicate);
      if (clause.entity.kind === "variable" && !vars.includes(clause.entity.name)) vars.push(clause.entity.name);
      if (clause.value.kind === "variable" && !vars.includes(clause.value.name)) vars.push(clause.value.name);
    }
    if (vars.length === 0) {
      throw new RangeError(`projection ${JSON.stringify(projection)}: select.where must bind at least one variable (such as E)`);
    }
    where = raw["where"].trim();
    whereEntityVar = vars.includes("E") ? "E" : vars[0]!;
    whereFields.push(...predicates);
  }

  return { entityKinds, typeField, fields, where, whereEntityVar, whereFields };
}

function parseSink(
  projection: string,
  raw: unknown,
  bindWorker: (worker: string, entrypoint: string | undefined) => string,
  bindR2: (bucket: string) => string,
): ResolvedProjectionSink {
  if (!isRecord(raw)) throw new RangeError(`projection ${JSON.stringify(projection)}: sink must be an object`);
  if (raw["kind"] === "worker") {
    const worker = raw["worker"];
    if (typeof worker !== "string" || !WORKER_NAME.test(worker)) {
      throw new RangeError(`projection ${JSON.stringify(projection)}: sink.worker must be a valid Cloudflare Worker name`);
    }
    const entrypoint = raw["entrypoint"];
    if (entrypoint !== undefined && (typeof entrypoint !== "string" || !ENTRYPOINT_NAME.test(entrypoint))) {
      throw new RangeError(`projection ${JSON.stringify(projection)}: sink.entrypoint must be a valid JavaScript export identifier`);
    }
    const binding = bindWorker(worker, entrypoint);
    return entrypoint === undefined ? { kind: "worker", binding, worker } : { kind: "worker", binding, worker, entrypoint };
  }
  if (raw["kind"] === "r2") {
    const bucket = raw["bucket"];
    if (typeof bucket !== "string" || !BUCKET_NAME.test(bucket)) {
      throw new RangeError(`projection ${JSON.stringify(projection)}: sink.bucket must be a valid R2 bucket name (3 to 63 lowercase letters, digits and hyphens)`);
    }
    const prefix = raw["prefix"] ?? DEFAULT_R2_PREFIX;
    if (typeof prefix !== "string" || prefix.startsWith("/") || prefix.includes("..")) {
      throw new RangeError(`projection ${JSON.stringify(projection)}: sink.prefix must be a relative key prefix without leading "/" or ".."`);
    }
    const binding = bindR2(bucket);
    return { kind: "r2", binding, bucket, prefix };
  }
  throw new RangeError(`projection ${JSON.stringify(projection)}: sink.kind must be "worker" or "r2"`);
}

function parseBatch(projection: string, raw: unknown): Readonly<{ maxEntities: number }> {
  if (raw === undefined) return { maxEntities: DEFAULT_MAX_ENTITIES };
  if (!isRecord(raw)) throw new RangeError(`projection ${JSON.stringify(projection)}: batch must be an object`);
  return { maxEntities: parseIntRange(projection, "batch.maxEntities", raw["maxEntities"], DEFAULT_MAX_ENTITIES, 1, MAX_BATCH_ENTITIES) };
}

function parseRetry(projection: string, raw: unknown): Readonly<{ maxAttempts: number; initialBackoffMs: number; maxBackoffMs: number }> {
  if (raw === undefined) return { maxAttempts: DEFAULT_MAX_ATTEMPTS, initialBackoffMs: DEFAULT_INITIAL_BACKOFF_MS, maxBackoffMs: DEFAULT_MAX_BACKOFF_MS };
  if (!isRecord(raw)) throw new RangeError(`projection ${JSON.stringify(projection)}: retry must be an object`);
  const maxAttempts = parseIntRange(projection, "retry.maxAttempts", raw["maxAttempts"], DEFAULT_MAX_ATTEMPTS, 1, MAX_RETRY_ATTEMPTS);
  const initialBackoffMs = parseIntRange(projection, "retry.initialBackoffMs", raw["initialBackoffMs"], DEFAULT_INITIAL_BACKOFF_MS, 100, 60_000);
  const maxBackoffMs = parseIntRange(projection, "retry.maxBackoffMs", raw["maxBackoffMs"], Math.max(DEFAULT_MAX_BACKOFF_MS, initialBackoffMs), initialBackoffMs, 3_600_000);
  return { maxAttempts, initialBackoffMs, maxBackoffMs };
}
