import { useEffect, useMemo, useSyncExternalStore } from "react";

// The instance's console API (packages/poneglyph/src/server/console.ts), and a small cache over it:
// a page shows what it last read at once, and reads again in the background when that is old.

export type Permission = "read" | "write";
/**
 * A fact's value, tagged with its type (RFD0014): numbers and decimals as their digits, dates and
 * instants in ISO form, bytes as their values. A query's row holds the values its atoms matched.
 */
export type Value =
  | Readonly<{ type: "null" }>
  | Readonly<{ type: "text" | "reference" | "number" | "decimal" | "date" | "date_time"; value: string }>
  | Readonly<{ type: "boolean"; value: boolean }>
  | Readonly<{ type: "bytes"; value: readonly number[] }>
  | Readonly<{ type: "list"; value: readonly Value[] }>
  | Readonly<{ type: "map"; value: Readonly<Record<string, Value>> }>;
export type Row = Readonly<Record<string, Value>>;

/** The characters of a value written as a string, such as a name. */
export const textOf = (value: Value | undefined): string | undefined => (value !== undefined && "value" in value && typeof value.value === "string" ? value.value : undefined);
/** The entity a value names: a reference's, or text's, as the instance reads classes. */
export const idOf = (value: Value | undefined): string | undefined => (value?.type === "reference" || value?.type === "text" ? value.value : undefined);

export type Instance = Readonly<{
  name: string;
  version: string;
  hostname: string;
  bucket: string;
  clientId: string;
  grants: Readonly<Record<string, Readonly<Record<string, readonly Permission[]>>>>;
  access: Readonly<{ teamDomain: string; aud: string }>;
  locationHint: string | null;
}>;

export type GraphSummary = Readonly<{
  id: string;
  partitions: number;
  shards: number;
  facts: number;
  segments: number;
  watermark: number;
  lagMs: number | null;
  updatedAt: number;
  permissions: readonly Permission[];
}>;

export type Era = Readonly<{ version: number; from: number; count: number; since: number; at: number }>;

export type GraphDetail = GraphSummary & Readonly<{
  layout: Readonly<{ version: number; eras: readonly Era[]; shards: readonly Readonly<{ depth: number; prefix: number }>[] }> | null;
  growth: Readonly<{ installing: boolean; lastGrewAt: number; callsPerSecond: number | null }>;
  shardStatus: readonly ShardSummary[];
  partitionStatus: readonly PartitionSummary[];
}>;

export type Latency = Readonly<{ p50: number; p95: number; p99: number; max: number }>;

/** An index shard: what its live segments hold, as the graph counts its facts, and how its flushes and merges go. */
export type ShardSummary = Readonly<{
  shard: number; depth: number; watermark: number; lagMs: number | null; facts: number; segments: number; bytes: number; errors: number;
  flushes: Readonly<{ count: number; lastAt: number | null; p50Ms: number | null; maxMs: number | null; behind: number }>;
  compactions: Readonly<{ runs: number; lastMs: number; maxMs: number }>;
}>;

/** A partition: its log, its writes, and its own service time. Its counts start again when it does, at `startedAt`. */
export type PartitionSummary = Readonly<{
  partition: number; calls: number; layoutVersion: number; startedAt: number;
  /** Rows (each one commit) in its own log, and the last row it has written to the graph's log in R2. */
  rows: number; archived: number;
  commits: number; txs: number; replays: number; conflicts: number; colo: string | null; lastWriteAt: number | null; service: Latency | null;
}>;

// The instance's traffic: requests, errors and latency over time, split by one dimension, and its
// queries by shape. The instance does not record them yet; the local harness answers with sample
// data (scripts/sample-traffic.ts), and says so with `sample`.
export type Range = "15m" | "1h" | "6h" | "24h" | "7d";
export type Dimension = "graph" | "client" | "operation" | "outcome";
export type TrafficPoint = Readonly<{ at: number; requests: number; errors: number; p50: number | null; p99: number | null }>;
export type TrafficGroup = Readonly<{
  key: string; requests: number; errors: number; facts: number; p50: number | null; p95: number | null; p99: number | null; points: readonly TrafficPoint[];
}>;
export type Traffic = Readonly<{
  sample?: boolean; from: number; to: number; stepMs: number; by: Dimension | null;
  total: TrafficGroup; groups: readonly TrafficGroup[]; dimensions: Readonly<Record<Dimension, readonly string[]>>;
}>;
/** A query shape, its literals as ?, and how its calls went. */
export type QueryStat = Readonly<{
  id: string; graph: string; datalog: string; example: string; clients: readonly string[];
  calls: number; errors: number; meanMs: number; p50: number | null; p99: number | null; totalMs: number; rows: number; tuples: number;
}>;
export type QueryStats = Readonly<{ sample?: boolean; from: number; to: number; queries: readonly QueryStat[] }>;

import type { SchemaTerm } from "../../poneglyph/src/domain/vocabulary.ts";
export type { SchemaTerm, TermKind } from "../../poneglyph/src/domain/vocabulary.ts";
import type {
  ProjectionBackfillSince, ProjectionDeadLetter, ProjectionDetail, ProjectionEvent, ProjectionPartitionCursor,
  ProjectionPendingBatch, ProjectionState,
} from "../../poneglyph/src/domain/projection.ts";
export type {
  ProjectionBackfillSince, ProjectionDeadLetter, ProjectionDetail, ProjectionEvent, ProjectionPartitionCursor,
  ProjectionPendingBatch, ProjectionState,
} from "../../poneglyph/src/domain/projection.ts";

/** The graph's classes, fields and value types: what its schema declares, and the fields its facts use. */
export type Schema = Readonly<{ watermark: number; terms: readonly SchemaTerm[] }>;

/** How a field's facts fit its domain or range, by the classes their entities name. */
export type Fit = Readonly<{
  checked: number;
  truncated: boolean;
  fits: number;
  untyped: number;
  /** Facts outside, by the class their end names instead, or by their value's type; a few of each. */
  outside: readonly Readonly<{ class: string; facts: number; sample: readonly Readonly<{ entity: string; value: Value }>[] }>[];
}>;

/** How many entities, or values, break a field's arity, and a few of them. */
export type Repeats<T> = Readonly<{ count: number; sample: readonly T[] }>;

/** A class's instances, or a field's facts and how they fit its declarations. */
export type TermUsage = Readonly<{
  id: string;
  watermark: number;
  count: number;
  direct: number;
  truncated: boolean;
  sample: readonly Readonly<{ entity: string; value: Value | null }>[];
  names: Readonly<Record<string, string>>;
  domainFit: Fit | null;
  rangeFit: Fit | null;
  /** For a functional field: entities with more than one value. */
  repeated: Repeats<string> | null;
  /** For an inverse functional field: values more than one entity holds. */
  shared: Repeats<Value> | null;
}>;

export type QueryAnswer = Readonly<{
  rows: readonly Row[];
  truncated: boolean;
  watermark: number;
  metrics: Readonly<{ totalMs: number; manifestMs: number; tailMs: number; evaluationMs: number; waitedMs: number; restarts: number; segmentsTouched: number }>;
}>;

export type EntityFacts = Readonly<{
  id: string;
  watermark: number;
  facts: readonly Readonly<{ field: string; value: Value }>[];
  referencedBy: readonly Readonly<{ field: string; entity: string }>[];
  truncated: boolean;
  names: Readonly<Record<string, string>>;
}>;

export type Agents = Readonly<{ endpoint: string; clientId: string; tool: Readonly<{ name: string; title: string }>; types: string; example: string }>;

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function apiText(path: string, init: RequestInit = {}): Promise<string> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, credentials: "same-origin", headers: { "content-type": "application/json", ...init.headers } });
  } catch {
    // Access answers an expired session with a redirect to its sign-in page, which fetch cannot follow.
    throw new ApiError(0, "The instance did not answer. If your Cloudflare Access session has expired, reload the page to sign in again.");
  }
  const text = await response.text();
  if (!response.ok) {
    let message = text.trim() || `${response.status} ${response.statusText}`;
    try {
      const body: unknown = JSON.parse(text);
      if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") message = body.error;
    } catch {
      // A plain-text refusal, such as Access's.
    }
    throw new ApiError(response.status, message);
  }
  return text;
}

/** Calls the console API; an error carries the instance's message. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return JSON.parse(await apiText(path, init));
}

export const graphUrl = (graph: string, ...rest: string[]): string => ["/api/graphs", graph, ...rest].map((p, i) => (i === 0 ? p : encodeURIComponent(p))).join("/");

type Entry = { rawText?: string; error?: Error; loading: boolean; at: number };
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

function emit(): void {
  version++;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function load(key: string, path: string, init?: RequestInit): void {
  const entry = cache.get(key);
  if (entry?.loading) return;
  cache.set(key, { ...entry, loading: true, at: entry?.at ?? 0 });
  emit();
  apiText(path, init).then(
    (rawText) => cache.set(key, { rawText, loading: false, at: Date.now() }),
    (error: Error) => cache.set(key, { ...(entry?.rawText === undefined ? {} : { rawText: entry.rawText }), error, loading: false, at: Date.now() }),
  ).finally(emit);
}

export type Resource<T> = Readonly<{ data: T | undefined; error: Error | undefined; loading: boolean; reload: () => void }>;

/** What `path` answered, read again when it is older than `maxAgeMs`. Null reads nothing. */
export function useResource<T>(path: string | null, maxAgeMs = 10_000): Resource<T> {
  return useCached<T>(path, path, undefined, maxAgeMs);
}

/** What POSTing `body` to `path` answered, cached like a read: queries that pages show. */
export function usePost<T>(path: string, body: unknown, maxAgeMs = 10_000): Resource<T> {
  const json = body === null ? null : JSON.stringify(body);
  return useCached<T>(json === null ? null : `POST ${path} ${json}`, path, json === null ? undefined : { method: "POST", body: json }, maxAgeMs);
}

function useCached<T>(key: string | null, path: string | null, init: RequestInit | undefined, maxAgeMs: number): Resource<T> {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (key === null || path === null) return;
    const entry = cache.get(key);
    if (entry === undefined || (!entry.loading && Date.now() - entry.at > maxAgeMs)) load(key, path, init);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- init is derived directly from key
  }, [key, path, maxAgeMs]);
  const entry = key === null ? undefined : cache.get(key);
  const rawText = entry?.rawText;
  const data: T | undefined = useMemo(() => (rawText === undefined ? undefined : JSON.parse(rawText)), [rawText]);
  return {
    data,
    error: entry?.error,
    loading: key !== null && (entry === undefined || entry.loading),
    reload: () => {
      if (key !== null && path !== null) load(key, path, init);
    },
  };
}

/** Forgets what paths starting with `prefix` answered, so the next read asks again. */
export function invalidate(prefix: string): void {
  for (const key of [...cache.keys()]) if (key.startsWith(prefix) || key.startsWith(`POST ${prefix}`)) cache.delete(key);
  emit();
}

export const useInstance = () => useResource<Instance>("/api/instance", 60_000);
export const useGraphs = () => useResource<readonly GraphSummary[]>("/api/graphs");
export const useAllProjections = () => useResource<readonly ProjectionState[]>("/api/projections", 3_000);
export const useSchema = (graphId: string) => useResource<Schema>(graphUrl(graphId, "schema"), 30_000);
export const useProjections = (graphId: string) => useResource<readonly ProjectionState[]>(graphUrl(graphId, "projections"), 3_000);
export const useProjectionDetail = (graphId: string | null, name: string | null) =>
  useResource<ProjectionDetail>(graphId !== null && name !== null ? graphUrl(graphId, "projections", name) : null, 2_000);

function invalidateProjections(graphId: string): void {
  invalidate(graphUrl(graphId, "projections"));
  invalidate("/api/projections");
}

export async function startProjectionApi(graphId: string, name: string): Promise<ProjectionState> {
  const res = await api<ProjectionState>(graphUrl(graphId, "projections", name, "start"), { method: "POST" });
  invalidateProjections(graphId);
  return res;
}

export async function stopProjectionApi(graphId: string, name: string): Promise<ProjectionState> {
  const res = await api<ProjectionState>(graphUrl(graphId, "projections", name, "stop"), { method: "POST" });
  invalidateProjections(graphId);
  return res;
}

export async function backfillProjectionApi(
  graphId: string,
  name: string,
  since: ProjectionBackfillSince = "current",
): Promise<ProjectionState> {
  const res = await api<ProjectionState>(graphUrl(graphId, "projections", name, "backfill"), {
    method: "POST",
    body: JSON.stringify({ since }),
  });
  invalidateProjections(graphId);
  return res;
}

export async function replayProjectionApi(
  graphId: string,
  name: string,
  body: { mode: "from-start" } | { mode: "dead-letters"; deliveryIds?: readonly string[] },
): Promise<{ replayed?: number; state: ProjectionState }> {
  const res = await api<{ replayed?: number; state: ProjectionState }>(graphUrl(graphId, "projections", name, "replay"), {
    method: "POST",
    body: JSON.stringify(body),
  });
  invalidateProjections(graphId);
  return res;
}

export async function discardDeadLettersApi(
  graphId: string,
  name: string,
  deliveryIds?: readonly string[],
): Promise<{ discarded: number; state: ProjectionState }> {
  const res = await api<{ discarded: number; state: ProjectionState }>(graphUrl(graphId, "projections", name, "dead-letters", "discard"), {
    method: "POST",
    body: JSON.stringify(deliveryIds === undefined ? {} : { deliveryIds }),
  });
  invalidateProjections(graphId);
  return res;
}

export const loadDeadLettersApi = (graphId: string, name: string): Promise<readonly ProjectionDeadLetter[]> =>
  api<readonly ProjectionDeadLetter[]>(graphUrl(graphId, "projections", name, "dead-letters"));

/** The fields the graph's active facts use, by id. */
export const usedFields = (schema: Schema | undefined): string[] => (schema?.terms ?? []).filter((t) => t.observed.length > 0).map((t) => t.id);
