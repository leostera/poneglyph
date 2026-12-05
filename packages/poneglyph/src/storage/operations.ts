// The public operations: `transact`, `query` and `schema` (RFD0008, "The write path" and "Reads").
//
// A write is one call to one partition. A read is at the graph's watermark, from the index in R2,
// plus the caller's own writes above it from the partitions holding them: the read token names
// those partitions, and every answer carries the token to send next.
//
// Writes are routed by the graph's layout (RFD0011), which each isolate caches from the root for a
// few seconds: a write with a client request token goes to the token's home, one without to any
// partition. A partition that knows a newer layout than the Worker's answers that the token moved,
// with the layout, and the Worker sends the write on to the token's home in it.

import { parseFactDrafts, type FactDraft } from "../domain/fact.js";
import { parseFactValue, type FactValue } from "../domain/fact-value.js";
import { isRecord } from "../domain/result.js";
import { parseGraphId } from "../domain/graph-id.js";
import { parseClientRequestToken, type TransactionId } from "../domain/identifiers.js";
import type { QueryMetrics } from "../domain/query-metrics.js";
import { MAX_QUERY_MANY, type DatalogQuery } from "../datalog/ast.js";
import { parseDatalogQuery } from "../datalog/parser.js";
import { evaluateDatalog, QueryResultLimitExceeded, type Binding } from "../datalog/evaluator.js";
import { encodeReadToken, newReadToken, parseConsistency, parseMaxStalenessMs, type Consistency, type ReadToken, type ReadTokenState } from "../domain/read-token.js";
import {
  MAX_CLOCK_AHEAD_EPOCHS, MAX_QUERY_RESPONSE_BYTES, MAX_QUERY_RESULTS, MAX_READ_RESTARTS, MAX_TRANSACTION_BYTES,
  MAX_TRANSACTION_FACTS, QUERY_TIMEOUT_MS, SNAPSHOT_WAIT_MS,
} from "./constants.js";
import { cacheOrigin, inBackground, MAX_PARTITIONS, partitionStub, rootStub, segmentStore, shardStub, type StorageEnv } from "./environment.js";
import { BUCKETS, bucketOf, canonicalValue, factsOf, type IndexedFact } from "./facts.js";
import { afterRead, afterReplay, afterWrite, decodeToken, epochOf, hash32, wallEpoch, type Key } from "./keys.js";
import { homeOf, isShardCount, newer, partitionCount, partitionLayout, type Layout, type PartitionLayout } from "./layout.js";
import { readManifest, type Manifest } from "./manifest.js";
import type { AppendResult } from "./partition.js";
import {
  ByteLru, emptyReadMetrics, readEavFacts, readHeader, schemaOf, segmentCacheStats, type SegmentSchema, type TagCounts, type ValueTag,
} from "./segment.js";
import { MAX_SCHEMA_FIELDS, type ObservedField } from "../domain/schema-observation.js";
import { createSegmentFlight, SegmentFactSource, TupleBudgetExceeded, type SegmentFlight, type SourceMetrics } from "./source.js";

let isolate: string | undefined;
// Random values are not allowed at global scope, so the id is made on first use, inside a handler.
const isolateId = (): string => (isolate ??= crypto.randomUUID().slice(0, 8));

/** A refusal with its HTTP status; `retryable` says whether the same call may succeed later. */
export class GraphError extends Error {
  constructor(readonly status: number, message: string, readonly retryable = false) {
    super(message);
    this.name = "GraphError";
  }
}

export type TransactBody = Readonly<{ facts?: unknown; clientRequestToken?: unknown; readToken?: unknown }>;
/** `key`: the write's place in the graph's order. `replayed`: a retry with the same client request token, answered from the first write. */
export type TransactReceipt = Readonly<{ txId: TransactionId; key: Key; replayed: boolean; readToken: ReadToken }>;

/** How long an isolate routes a graph's writes by the layout it read, before reading it again. */
const LAYOUT_TTL_MS = 10_000;
const layouts = new Map<string, { layout: Layout; at: number }>();

/** The graph's layout, as this isolate cached it: the root's, read at most LAYOUT_TTL_MS ago, or a partition's newer one. Reading it makes the graph's first. */
export async function layoutFor(env: StorageEnv, graph: string, fresh = false): Promise<Layout> {
  const cached = layouts.get(graph);
  if (!fresh && cached && Date.now() - cached.at < LAYOUT_TTL_MS) return cached.layout;
  const layout = await rootStub(env, graph).layout({ graph });
  const next = cached === undefined ? layout : newer(cached.layout, layout);
  layouts.set(graph, { layout: next, at: Date.now() });
  return next;
}

function tookLayout(graph: string, layout: Layout, from: PartitionLayout): Layout {
  if (from.version <= layout.version) return layout;
  const next = { ...layout, version: from.version, eras: from.eras };
  layouts.set(graph, { layout: next, at: layouts.get(graph)?.at ?? Date.now() });
  return next;
}

/** Tests only: forget every cached layout, as a new isolate would. */
export function forgetLayouts(): void {
  layouts.clear();
}

const overloadReports = new Map<string, number>();

/** Tells the root a partition refused a call because it was overloaded, at most once a second per graph from an isolate. */
async function reportOverload(env: StorageEnv, graph: string): Promise<void> {
  const now = Date.now();
  if (now - (overloadReports.get(graph) ?? 0) < 1_000) return;
  overloadReports.set(graph, now);
  await rootStub(env, graph).overloaded({ graph }).catch(() => undefined);
}

function isOverloaded(error: unknown): boolean {
  return typeof error === "object" && error !== null && "overloaded" in error && error.overloaded === true;
}

const MAX_MOVES = 3;

export async function transact(env: StorageEnv, graphInput: string, body: TransactBody): Promise<TransactReceipt> {
  const graph = parseGraph(graphInput);
  const facts = parseFacts(body.facts);
  const bytes = new TextEncoder().encode(JSON.stringify(facts)).byteLength;
  if (bytes > MAX_TRANSACTION_BYTES) throw new GraphError(413, `a transaction cannot exceed ${MAX_TRANSACTION_BYTES} bytes`);
  let layout = await layoutFor(env, graph);
  const token = await readTokenFor(env, graph, body.readToken, layout);
  if (epochOf(token.after) > wallEpoch(Date.now()) + MAX_CLOCK_AHEAD_EPOCHS) throw new GraphError(400, "read token clock is ahead of the graph");

  let tokenHash: string | null = null;
  if (body.clientRequestToken !== undefined) {
    const parsed = parseClientRequestToken(body.clientRequestToken);
    if (!parsed.ok) throw new GraphError(400, parsed.error.message);
    tokenHash = await sha256(`${graph}\u0000${parsed.value}`);
  }
  const payloadHash = tokenHash === null ? "" : await sha256(canonicalFacts(facts));
  const route = (l: Layout): number => (tokenHash === null ? Math.floor(Math.random() * partitionCount(l)) : homeOf(hash32(tokenHash), partitionCount(l)));

  let partition = route(layout);
  let result: AppendResult;
  for (let attempt = 0; ; attempt++) {
    try {
      result = await partitionStub(env, graph, partition).append({
        graph, partition, layout: partitionLayout(layout), facts, tokenHash, payloadHash, session: token.session, after: token.after, bytes,
      });
    } catch (error) {
      if (!isOverloaded(error)) throw error;
      await reportOverload(env, graph);
      // The call never reached the partition: one without a token may go to another.
      if (tokenHash === null && attempt === 0 && partitionCount(layout) > 1) {
        partition = (partition + 1 + Math.floor(Math.random() * (partitionCount(layout) - 1))) % partitionCount(layout);
        continue;
      }
      throw new GraphError(503, "the graph's partitions are overloaded and it is adding more; retry with the same client request token", true);
    }
    if (result.kind !== "moved") break;
    if (attempt >= MAX_MOVES) throw new GraphError(503, "the graph's layout is changing; retry with the same client request token", true);
    layout = tookLayout(graph, layout, result.layout);
    partition = route(layout);
  }
  if (result.kind === "conflict") throw new GraphError(409, "client request token was used with different facts");
  if (result.kind === "replayed" && !result.sameSession) {
    // Another session's write: the caller's reads find it in no tail of theirs, so it is answered
    // once the watermark covers it. Until then the caller may retry with the same token and facts.
    const manifest = await manifestAt(env, graph, epochOf(result.key.ts), "the write is stored but not yet indexed; retry with the same client request token and facts");
    return { txId: result.txId, key: result.key, replayed: true, readToken: encodeReadToken(afterReplay(token, result.key, manifest?.watermark ?? 0)) };
  }
  return { txId: result.txId, key: result.key, replayed: result.kind === "replayed", readToken: encodeReadToken(afterWrite(token, result.key)) };
}

/** The graph's manifest once its watermark has reached `epoch`, read again every 100 ms for up to SNAPSHOT_WAIT_MS. */
async function manifestAt(env: StorageEnv, graph: string, epoch: number, timeout: string): Promise<Manifest | null> {
  const t0 = Date.now();
  let manifest = await readManifest(env, graph, false);
  let nudged = false;
  while ((manifest?.watermark ?? 0) < epoch) {
    if (Date.now() - t0 > SNAPSHOT_WAIT_MS) throw new GraphError(503, timeout, true);
    if (!nudged) {
      nudged = true;
      // Wake index shards immediately so snapshot reads do not wait out a lazy flushMs (e.g. 60–300 s).
      void rootStub(env, graph).ensureIndexing({ graph, immediate: true }).catch(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    manifest = await readManifest(env, graph, true);
  }
  return manifest;
}

export type ReadBody = Readonly<{ readToken?: unknown; consistency?: unknown; maxStalenessMs?: unknown }>;
export type QueryBody = ReadBody & Readonly<{ query?: unknown }>;
export type QueryManyBody = ReadBody & Readonly<{ queries?: unknown }>;
/**
 * A query's metrics as the graph serves them: the public ones, and the isolate that answered with
 * its segment caches after the query, which a load generator needs to tell isolates apart.
 */
export type ServedQueryMetrics = QueryMetrics & Readonly<{ isolate: string; cache: ReturnType<typeof segmentCacheStats> }>;
/** A query's row: each variable's value, as the fact value the first atom binding it matched; entities are references. */
export type QueryRow = Readonly<Record<string, FactValue>>;
export type QueryAnswer = Readonly<{
  rows: readonly QueryRow[];
  watermark: number;
  consistency: Consistency;
  readToken: ReadToken;
  metrics: ServedQueryMetrics;
  /** Only with a limit: there were more rows than it. */
  truncated?: true;
}>;
export type QueryManyItem = Readonly<{
  rows: readonly QueryRow[];
  metrics: ServedQueryMetrics;
  truncated?: true;
}>;
export type QueryManyAnswer = Readonly<{
  answers: readonly QueryManyItem[];
  watermark: number;
  consistency: Consistency;
  readToken: ReadToken;
  metrics: ServedQueryMetrics;
}>;

type ReadView = Readonly<{
  manifest: Manifest | null;
  watermark: number;
  token: ReadTokenState;
  /** The caller's writes above the watermark. */
  tail: readonly IndexedFact[];
  /** The partitions still holding the caller's writes above the watermark. */
  stillAbove: readonly number[];
}>;

type ReadTimings = { manifestMs: number; tailMs: number; tailTxs: number; restarts: number; waitedMs: number };

/**
 * What a read sees: the manifest at the latest watermark and, for "own-writes" (the default), the
 * caller's writes above it, read from the partitions its token names. "snapshot" instead waits
 * until the watermark has passed the caller's writes. A partition that trimmed rows above the
 * watermark sends the read back for a newer manifest (rule trimmedTailsRestartReads).
 *
 * A manifest older than the token's watermark, which an isolate can hold for up to 500 ms after
 * another served the caller a newer one, is read again: the token stopped naming the partitions
 * whose writes that newer watermark covers. R2 is strongly consistent, so the read returns one at
 * least as new, unless the graph went back, as a deleted and recreated one does.
 */
async function readView(env: StorageEnv, graph: string, body: ReadBody, timings: ReadTimings): Promise<ReadView & { consistency: Consistency }> {
  const parsedConsistency = parseConsistency(body.consistency);
  if (!parsedConsistency.ok) throw new GraphError(400, parsedConsistency.error.message);
  const parsedStaleness = parseMaxStalenessMs(body.maxStalenessMs);
  if (!parsedStaleness.ok) throw new GraphError(400, parsedStaleness.error.message);
  const consistency = parsedConsistency.value;
  const maxStalenessMs = parsedStaleness.value;
  const token = await readTokenFor(env, graph, body.readToken, null);
  const needs = epochOf(token.after);
  let fresh = false;
  for (;;) {
    const t0 = Date.now();
    let manifest = await readManifest(env, graph, fresh, maxStalenessMs);
    if ((manifest?.watermark ?? 0) < token.watermark) manifest = await readManifest(env, graph, true);
    if (consistency === "snapshot" && token.after > 0 && (manifest?.watermark ?? 0) < needs) {
      manifest = await manifestAt(env, graph, needs, "the graph's watermark has not reached your writes yet");
      timings.waitedMs += Date.now() - t0;
    }
    const watermark = manifest?.watermark ?? 0;
    timings.manifestMs += Date.now() - t0;

    const t1 = Date.now();
    const asking = needs > watermark ? token.partitions : [];
    const tails = await Promise.all(asking.map(async (p) => ({ p, tail: await partitionStub(env, graph, p).sessionTail({ session: token.session, watermark }) })));
    timings.tailMs += Date.now() - t1;
    if (tails.some(({ tail }) => tail.floor > watermark)) {
      if (++timings.restarts > MAX_READ_RESTARTS) throw new GraphError(503, "the graph's index is moving faster than this read", true);
      fresh = true;
      continue;
    }
    timings.tailTxs = tails.reduce((n, { tail }) => n + tail.txs.length, 0);
    return {
      manifest, watermark, token, consistency,
      tail: tails.flatMap(({ tail }) => tail.txs.flatMap(factsOf)),
      stillAbove: tails.filter(({ tail }) => tail.txs.length > 0).map(({ p }) => p),
    };
  }
}

function nextReadToken(view: ReadView & { consistency: Consistency }): ReadToken {
  return encodeReadToken(afterRead(view.token, view.watermark, view.consistency === "snapshot" ? [] : view.stillAbove));
}

/**
 * A cached answer's rows, and the length of their JSON: a hit checks the answer against the
 * response budget without serializing them again.
 */
type CachedQuery = Readonly<{ rows: readonly QueryRow[]; truncated: boolean; rowsLength: number }>;

/**
 * Per-isolate immutable query result cache, keyed by (graph, watermark, limit, query).
 * Only populated when `view.tail.length === 0` and `view.watermark > 0` — the graph at a
 * published watermark is strictly immutable, and `readToken` is never cached across callers.
 */
const QUERY_CACHE_BYTES = 8 * 2 ** 20;
const QUERY_COLO_CACHE_SECONDS = 86_400;
/** Marks colo query-cache entries written by this version so hits skip redundant deep FactValue re-validation. */
const QUERY_CACHE_VERSION_HEADER = "x-poneglyph-query-cache";
const QUERY_CACHE_VERSION = "2";
let queryCache = new ByteLru<CachedQuery>(QUERY_CACHE_BYTES);

/** Tests only: clear the per-isolate watermark query cache. */
export function clearQueryCache(): void {
  queryCache = new ByteLru<CachedQuery>(QUERY_CACHE_BYTES);
}

function coloQueryCache(): Cache | null {
  return typeof caches !== "undefined" && caches.default ? caches.default : null;
}

async function queryCacheUrl(origin: string, graph: string, watermark: number, limit: number | undefined, normalizedQuery: string): Promise<string> {
  const hash = await sha256(normalizedQuery);
  return `${origin}/_queries/${encodeURIComponent(graph)}/${watermark}/${limit === undefined ? "all" : limit}/${hash}`;
}

/** The colo cache entry for a result: `{"rows":…,"truncated":…}`, which holds the rows' JSON as the answer carries it. */
function cachedQueryText(rowsJson: string, truncated: boolean): string {
  return `{"rows":${rowsJson},"truncated":${truncated ? "true" : "false"}}`;
}

/** Zero-allocation structural guard for FactValue objects serialized into our own colo query cache. */
function isTrustedFactValue(value: unknown): value is FactValue {
  if (!isRecord(value)) return false;
  switch (value["type"]) {
    case "null":
      return true;
    case "text":
    case "number":
    case "decimal":
    case "reference":
    case "date":
    case "date_time":
      return typeof value["value"] === "string";
    case "boolean":
      return typeof value["value"] === "boolean";
    case "bytes":
      return Array.isArray(value["value"]);
    case "list":
      return Array.isArray(value["value"]) && value["value"].every(isTrustedFactValue);
    case "map": {
      const entries = value["value"];
      if (!isRecord(entries)) return false;
      for (const k in entries) {
        if (!isTrustedFactValue(entries[k])) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

function isTrustedQueryRow(item: unknown): item is QueryRow {
  if (!isRecord(item)) return false;
  for (const k in item) {
    if (!isTrustedFactValue(item[k])) return false;
  }
  return true;
}

function isTrustedQueryRows(rows: unknown): rows is QueryRow[] {
  if (!Array.isArray(rows)) return false;
  for (let i = 0; i < rows.length; i++) {
    if (!isTrustedQueryRow(rows[i])) return false;
  }
  return true;
}

/**
 * Parses a colo query-cache entry written by this instance without re-running full FactValue
 * regex/date/decimal parsing or cloning every row object.
 */
function parseTrustedCachedQuery(text: string): Readonly<{ cached: CachedQuery; rowsJson: string }> | null {
  const input: unknown = JSON.parse(text);
  if (!isRecord(input) || typeof input["truncated"] !== "boolean" || !isTrustedQueryRows(input["rows"])) return null;
  const rows = input["rows"];
  const truncated = input["truncated"];
  const prefix = '{"rows":', suffix = `,"truncated":${truncated ? "true" : "false"}}`;
  const rowsJson = text.startsWith(prefix) && text.endsWith(suffix) ? text.slice(prefix.length, text.length - suffix.length) : JSON.stringify(rows);
  return { cached: { rows, truncated, rowsLength: rowsJson.length }, rowsJson };
}

/** A colo cache entry's result, and its rows' JSON, which an entry this instance wrote holds as the answer carries it. */
function parseCachedQuery(text: string): Readonly<{ cached: CachedQuery; rowsJson: string }> | null {
  const input: unknown = JSON.parse(text);
  if (!isRecord(input) || !Array.isArray(input["rows"]) || typeof input["truncated"] !== "boolean") return null;
  const rows: QueryRow[] = [];
  for (const item of input["rows"]) {
    if (!isRecord(item)) return null;
    const row: Record<string, FactValue> = {};
    for (const [k, v] of Object.entries(item)) {
      const parsed = parseFactValue(v);
      if (!parsed.ok) return null;
      row[k] = parsed.value;
    }
    rows.push(row);
  }
  const truncated = input["truncated"];
  const prefix = '{"rows":', suffix = `,"truncated":${truncated ? "true" : "false"}}`;
  const rowsJson = text.startsWith(prefix) && text.endsWith(suffix) ? text.slice(prefix.length, text.length - suffix.length) : JSON.stringify(rows);
  return { cached: { rows, truncated, rowsLength: rowsJson.length }, rowsJson };
}

type CacheHit = Readonly<{ cached: CachedQuery; tier: "isolate" } | { cached: CachedQuery; tier: "colo"; rowsJson: string }>;

async function readCachedQuery(
  env: StorageEnv,
  localKey: string,
  graph: string,
  watermark: number,
  limit: number | undefined,
  normalizedQuery: string,
): Promise<CacheHit | null> {
  const fromIsolate = queryCache.get(localKey);
  if (fromIsolate !== undefined) return { cached: fromIsolate, tier: "isolate" };
  const origin = cacheOrigin(env);
  const cache = coloQueryCache();
  if (origin === null || cache === null) return null;
  try {
    const hit = await cache.match(await queryCacheUrl(origin, graph, watermark, limit, normalizedQuery));
    if (hit === undefined) return null;
    const text = await hit.text();
    const parsed = hit.headers.get(QUERY_CACHE_VERSION_HEADER) === QUERY_CACHE_VERSION
      ? parseTrustedCachedQuery(text)
      : parseCachedQuery(text);
    if (parsed === null) return null;
    queryCache.set(localKey, parsed.cached, text.length);
    return { cached: parsed.cached, tier: "colo", rowsJson: parsed.rowsJson };
  } catch {
    return null;
  }
}

/** Caches a result in the isolate now, and in the colo after the answer. */
function writeCachedQuery(
  env: StorageEnv,
  localKey: string,
  graph: string,
  watermark: number,
  limit: number | undefined,
  normalizedQuery: string,
  result: CachedQuery,
  rowsJson: string,
): void {
  const serialized = cachedQueryText(rowsJson, result.truncated);
  queryCache.set(localKey, result, serialized.length);
  const origin = cacheOrigin(env);
  const cache = coloQueryCache();
  if (origin === null || cache === null || serialized.length > MAX_QUERY_RESPONSE_BYTES) return;
  inBackground(async () => cache.put(
    await queryCacheUrl(origin, graph, watermark, limit, normalizedQuery),
    new Response(serialized, {
      headers: {
        "content-type": "application/json",
        "cache-control": `public, max-age=${QUERY_COLO_CACHE_SECONDS}, immutable`,
        [QUERY_CACHE_VERSION_HEADER]: QUERY_CACHE_VERSION,
      },
    }),
  ));
}

/**
 * An answer's JSON, `JSON.stringify(answer)` exactly, from its rows' JSON: the rows are the bulk of
 * an answer, and are serialized at most once.
 */
export function answerJson(rowsJson: string, answer: QueryAnswer): string {
  return `{"rows":${rowsJson},"watermark":${JSON.stringify(answer.watermark)},"consistency":${JSON.stringify(answer.consistency)}`
    + `,"readToken":${JSON.stringify(answer.readToken)},"metrics":${JSON.stringify(answer.metrics)}${answer.truncated === true ? ',"truncated":true' : ""}}`;
}

/** `answerJson(rowsJson, answer).length`, from the rows' JSON's length alone. */
export function answerLength(rowsLength: number, answer: QueryAnswer): number {
  return answerJson("", answer).length + rowsLength;
}

export type QueryRunOptions = Readonly<{ limit?: number }>;
/** An answer, and its rows' JSON when serving it made it: the HTTP route sends it, and makes it otherwise. */
export type ServedQuery = Readonly<{ answer: QueryAnswer; rowsJson: string | null }>;

/**
 * Runs a query. With `limit`, the answer is the first `limit` rows and says whether there were
 * more (`truncated`), instead of failing past MAX_QUERY_RESULTS: the console and agents read so.
 */
export async function query(env: StorageEnv, graphInput: string, body: QueryBody, options: QueryRunOptions = {}): Promise<QueryAnswer> {
  return (await serveQuery(env, graphInput, body, options)).answer;
}

/** A binding as a row: each variable's fact value. Variables start with a capital letter, so none is a name objects inherit. */
function rowOf(binding: Binding): QueryRow {
  const row: Record<string, FactValue> = {};
  for (const [variable, value] of binding) row[variable] = value.fact;
  return row;
}

/** Runs one parsed Datalog query against an already-resolved read view. */
async function evaluateOneQuery(
  env: StorageEnv,
  graph: string,
  parsed: DatalogQuery,
  normalizedQuery: string,
  view: ReadView & { consistency: Consistency },
  timings: ReadTimings,
  started: number,
  limit: number | undefined,
  flight?: SegmentFlight,
): Promise<Readonly<{ rows: readonly QueryRow[]; truncated: boolean; rowsJson: string | null; rowsLength: number; metrics: ServedQueryMetrics }>> {
  const fields = new Set<string>(parsed.facts.map((clause) => clause.predicate));
  const cacheable = view.tail.length === 0 && view.manifest !== null && view.watermark > 0;
  const localCacheKey = cacheable ? `${graph}\u0000${view.watermark}\u0000${limit === undefined ? "" : limit}\u0000${normalizedQuery}` : "";

  const t2 = Date.now();
  if (cacheable) {
    const hit = await readCachedQuery(env, localCacheKey, graph, view.watermark, limit, normalizedQuery);
    if (hit !== null) {
      const sourceMetrics: SourceMetrics = {
        ...emptyReadMetrics(),
        cacheHits: hit.tier === "isolate" ? 1 : 0,
        edgeHits: hit.tier === "colo" ? 1 : 0,
        scans: 0,
        tuplesRead: 0,
        segmentsTouched: 0,
      };
      const metrics: ServedQueryMetrics = {
        ...timings, evaluationMs: Date.now() - t2, totalMs: Date.now() - started, source: sourceMetrics, isolate: isolateId(), cache: segmentCacheStats(),
      };
      return {
        rows: hit.cached.rows,
        truncated: hit.cached.truncated,
        rowsJson: hit.tier === "colo" ? hit.rowsJson : null,
        rowsLength: hit.cached.rowsLength,
        metrics,
      };
    }
  }

  const sourceMetrics: SourceMetrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
  const tail = view.tail.filter((f) => fields.has(f.field));
  const source = new SegmentFactSource(segmentStore(env), view.manifest?.buckets ?? {}, view.watermark, tail, sourceMetrics, flight);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("query time budget exceeded", "TimeoutError")), QUERY_TIMEOUT_MS);
  const rows: QueryRow[] = [];
  let truncated = false;
  try {
    for await (const binding of evaluateDatalog(parsed, source, { maxResults: MAX_QUERY_RESULTS, signal: controller.signal })) {
      if (rows.length === limit) {
        truncated = true;
        break;
      }
      rows.push(rowOf(binding));
    }
  } catch (error) {
    if (error instanceof QueryResultLimitExceeded || error instanceof TupleBudgetExceeded) throw new GraphError(413, error.message);
    if (controller.signal.aborted) throw new GraphError(504, "query time budget exceeded", true);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  const metrics: ServedQueryMetrics = {
    ...timings, evaluationMs: Date.now() - t2, totalMs: Date.now() - started, source: sourceMetrics, isolate: isolateId(), cache: segmentCacheStats(),
  };
  const rowsJson = JSON.stringify(rows);
  if (cacheable) writeCachedQuery(env, localCacheKey, graph, view.watermark, limit, normalizedQuery, { rows, truncated, rowsLength: rowsJson.length }, rowsJson);
  return { rows, truncated, rowsJson, rowsLength: rowsJson.length, metrics };
}

/** `query`, with its rows' JSON when it made it. */
export async function serveQuery(env: StorageEnv, graphInput: string, body: QueryBody, options: QueryRunOptions = {}): Promise<ServedQuery> {
  const started = Date.now();
  const graph = parseGraph(graphInput);
  if (typeof body.query !== "string") throw new GraphError(400, "query must be a Datalog string");
  const parsed = parseDatalogQuery(body.query);
  if (!parsed.ok) throw new GraphError(400, parsed.error.message);
  const timings: ReadTimings = { manifestMs: 0, tailMs: 0, tailTxs: 0, restarts: 0, waitedMs: 0 };
  const view = await readView(env, graph, body, timings);
  const limit = options.limit === undefined ? undefined : Math.min(Math.max(1, Math.floor(options.limit)), MAX_QUERY_RESULTS);
  const evaluated = await evaluateOneQuery(env, graph, parsed.value, body.query.trim(), view, timings, started, limit);
  const answer: QueryAnswer = {
    rows: evaluated.rows,
    watermark: view.watermark,
    consistency: view.consistency,
    readToken: nextReadToken(view),
    metrics: evaluated.metrics,
    ...(evaluated.truncated ? { truncated: true } : {}),
  };
  if (answerLength(evaluated.rowsLength, answer) > MAX_QUERY_RESPONSE_BYTES) throw new GraphError(413, "query response byte budget exceeded");
  return { answer, rowsJson: evaluated.rowsJson };
}

/**
 * Runs 1 to MAX_QUERY_MANY Datalog queries against one pinned watermark and read view, sharing a
 * single manifest read, session tail read, and in-flight segment header/block reads.
 */
export async function queryMany(env: StorageEnv, graphInput: string, body: QueryManyBody, options: QueryRunOptions = {}): Promise<QueryManyAnswer> {
  const started = Date.now();
  const graph = parseGraph(graphInput);
  if (!Array.isArray(body.queries) || body.queries.length === 0 || body.queries.length > MAX_QUERY_MANY) {
    throw new GraphError(400, `queries must be an array of 1 to ${MAX_QUERY_MANY} Datalog strings`);
  }
  const parsedQueries: { query: DatalogQuery; normalized: string }[] = [];
  for (let i = 0; i < body.queries.length; i++) {
    const raw: unknown = body.queries[i];
    if (typeof raw !== "string") throw new GraphError(400, `queries[${i}] must be a Datalog string`);
    const parsed = parseDatalogQuery(raw);
    if (!parsed.ok) throw new GraphError(400, `queries[${i}]: ${parsed.error.message}`);
    parsedQueries.push({ query: parsed.value, normalized: raw.trim() });
  }
  const timings: ReadTimings = { manifestMs: 0, tailMs: 0, tailTxs: 0, restarts: 0, waitedMs: 0 };
  const view = await readView(env, graph, body, timings);
  const limit = options.limit === undefined ? undefined : Math.min(Math.max(1, Math.floor(options.limit)), MAX_QUERY_RESULTS);
  const flight = createSegmentFlight();
  const tEval = Date.now();
  const zeroTimings: ReadTimings = { manifestMs: 0, tailMs: 0, tailTxs: 0, restarts: 0, waitedMs: 0 };
  const evaluated = await Promise.all(parsedQueries.map(({ query: q, normalized }) =>
    evaluateOneQuery(env, graph, q, normalized, view, zeroTimings, tEval, limit, flight)));

  const aggregateSource: SourceMetrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
  let totalRowsBytes = 0;
  const answers: QueryManyItem[] = evaluated.map((item) => {
    totalRowsBytes += item.rowsLength;
    aggregateSource.scans += item.metrics.source.scans;
    aggregateSource.tuplesRead += item.metrics.source.tuplesRead;
    aggregateSource.segmentsTouched += item.metrics.source.segmentsTouched;
    aggregateSource.blocksRead += item.metrics.source.blocksRead;
    aggregateSource.bytesRead += item.metrics.source.bytesRead;
    aggregateSource.r2Gets += item.metrics.source.r2Gets;
    aggregateSource.edgeHits += item.metrics.source.edgeHits;
    aggregateSource.cacheHits += item.metrics.source.cacheHits;
    return {
      rows: item.rows,
      metrics: item.metrics,
      ...(item.truncated ? { truncated: true } : {}),
    };
  });
  const metrics: ServedQueryMetrics = {
    ...timings,
    evaluationMs: Date.now() - tEval,
    totalMs: Date.now() - started,
    source: aggregateSource,
    isolate: isolateId(),
    cache: segmentCacheStats(),
  };
  if (totalRowsBytes > MAX_QUERY_RESPONSE_BYTES * 4) throw new GraphError(413, "queryMany response byte budget exceeded");
  return {
    answers,
    watermark: view.watermark,
    consistency: view.consistency,
    readToken: nextReadToken(view),
    metrics,
  };
}

export type SchemaAnswer = Readonly<{ fields: readonly ObservedField[]; watermark: number; consistency: Consistency; readToken: ReadToken }>;

/** Segments whose headers, or facts, a schema read fetches at once. */
const SCHEMA_READS = 32;

/**
 * The graph's fields and the value tags of their active facts, at the watermark plus the caller's
 * own writes: exactly the (field, tag) pairs some active fact holds (tests/storage/schema.test.ts
 * checks the counting below on every short history, in every segmentation).
 *
 * It is read from the tag counts in segment headers. A bucket's segments cover disjoint epochs, so
 * a tag is surely active if, in some segment, more of its tuples end asserted than all later
 * segments retract. A segment reaching above the watermark is read, to count only what is below
 * it. A tag the counts leave open, as many retractions as assertions, is decided by reading the
 * field's active facts, within the query tuple budget.
 */
export async function schema(env: StorageEnv, graphInput: string, body: ReadBody): Promise<SchemaAnswer> {
  const graph = parseGraph(graphInput);
  const view = await readView(env, graph, body, { manifestMs: 0, tailMs: 0, tailTxs: 0, restarts: 0, waitedMs: 0 });
  const store = segmentStore(env);
  const metrics: SourceMetrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };

  const bucketEntries = Object.entries(view.manifest?.buckets ?? {}).map(([bucketKey, refs]) => ({
    bucket: Number(bucketKey),
    refs: refs.filter((ref) => ref.minEpoch <= view.watermark).sort((a, b) => a.minEpoch - b.minEpoch),
  }));
  const uniqueRefs = [...new Map(bucketEntries.flatMap((entry) => entry.refs).map((ref) => [ref.name, ref])).values()];
  const counted = new Map<string, SegmentSchema>();
  for (let i = 0; i < uniqueRefs.length; i += SCHEMA_READS) {
    await Promise.all(uniqueRefs.slice(i, i + SCHEMA_READS).map(async (ref) => {
      counted.set(ref.name, ref.maxEpoch <= view.watermark
        ? (await readHeader(store, ref, metrics)).schema
        : schemaOf((await readEavFacts(env.INDEX, ref)).filter((f) => epochOf(f.ts) <= view.watermark)));
    }));
  }
  // Each field's counts, oldest first: a field is in one bucket, so its segments' order is the bucket's.
  // Packed multi-bucket L0 segments appear in multiple buckets, so filter each bucket's pass to its own fields.
  const layers = new Map<string, FieldCounts[]>();
  const add = (counts: SegmentSchema, onlyBucket?: number): void => {
    for (const [field, tags] of Object.entries(counts)) {
      if (onlyBucket !== undefined && bucketOf(field, BUCKETS) !== onlyBucket) continue;
      layers.set(field, [...(layers.get(field) ?? []), tags]);
    }
  };
  for (const { bucket, refs } of bucketEntries) {
    for (const ref of refs) {
      const counts = counted.get(ref.name);
      if (counts !== undefined) add(counts, bucket);
    }
  }
  add(schemaOf(view.tail));

  const source = new SegmentFactSource(store, view.manifest?.buckets ?? {}, view.watermark, view.tail, metrics);
  const fields: ObservedField[] = [];
  for (const [field, counts] of [...layers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const { active, open } = tagsOf(counts);
    if (open.size > 0) {
      try {
        for (const f of await source.activeFacts(field)) if (open.has(f.value.type)) active.add(f.value.type);
      } catch (error) {
        if (error instanceof TupleBudgetExceeded) throw new GraphError(413, `schema cannot tell the value tags of ${field} apart within the query tuple budget`);
        throw error;
      }
    }
    if (active.size > 0) fields.push({ field, valueTags: [...active].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) });
    if (fields.length > MAX_SCHEMA_FIELDS) throw new GraphError(413, `the graph has more than ${MAX_SCHEMA_FIELDS} fields`);
  }
  return { fields, watermark: view.watermark, consistency: view.consistency, readToken: nextReadToken(view) };
}

type FieldCounts = SegmentSchema[string];

const VALUE_TAG_LIST: readonly ValueTag[] = [
  "null", "text", "number", "decimal", "boolean", "bytes", "reference", "date", "date_time", "list", "map",
];

/** The tags the counts show active, and those they leave open. `layers` are oldest first. */
export function tagsOf(layers: readonly FieldCounts[]): Readonly<{ active: Set<ValueTag>; open: Set<ValueTag> }> {
  const active = new Set<ValueTag>(), asserted = new Set<ValueTag>();
  const retractedLater = new Map<ValueTag, number>();
  for (let j = layers.length - 1; j >= 0; j--) {
    const layer = layers[j];
    if (layer === undefined) continue;
    const entries: [ValueTag, TagCounts][] = [];
    for (const tag of VALUE_TAG_LIST) {
      const counts = layer[tag];
      if (counts !== undefined) entries.push([tag, counts]);
    }
    for (const [tag, counts] of entries) {
      if (counts.asserted > 0) asserted.add(tag);
      // Each later retraction ends at most one of this segment's asserted tuples.
      if (counts.asserted > (retractedLater.get(tag) ?? 0)) active.add(tag);
    }
    for (const [tag, counts] of entries) retractedLater.set(tag, (retractedLater.get(tag) ?? 0) + counts.retracted);
  }
  return { active, open: new Set([...asserted].filter((tag) => !active.has(tag))) };
}

export type GraphStatus = Awaited<ReturnType<typeof status>>;

export type CreateBody = Readonly<{ partitions?: unknown; shards?: unknown }>;
export type CreatedGraph = Readonly<{ graph: string; created: boolean; partitions: number; shards: number }>;

/**
 * Makes a graph before its first write, so it is listed and has a layout: the instance's initial
 * partitions and one index shard, or the counts asked for, for a graph whose load is known ahead.
 * A graph that exists keeps its layout, and `created` is false.
 */
export async function createGraph(env: StorageEnv, graphInput: string, body: CreateBody): Promise<CreatedGraph> {
  const graph = parseGraph(graphInput);
  const partitions = body.partitions ?? undefined, shards = body.shards ?? undefined;
  if (partitions !== undefined && !(typeof partitions === "number" && Number.isSafeInteger(partitions) && partitions >= 1 && partitions <= MAX_PARTITIONS)) {
    throw new GraphError(400, `partitions must be a whole number from 1 to ${MAX_PARTITIONS}`);
  }
  if (shards !== undefined && !(typeof shards === "number" && isShardCount(shards))) throw new GraphError(400, `shards must be a power of two up to ${BUCKETS}`);
  const { layout, created } = await rootStub(env, graph).create({
    graph, ...(partitions === undefined ? {} : { partitions }), ...(shards === undefined ? {} : { shards }),
  });
  return { graph, created, partitions: partitionCount(layout), shards: layout.shards.length };
}

/** The root, every index shard and every partition. A graph never written or created has no layout, and no shards or partitions here. */
export async function status(env: StorageEnv, graphInput: string) {
  const graph = parseGraph(graphInput);
  const root = await rootStub(env, graph).status();
  const layout = root.layout;
  const [shardStatus, parts] = layout === null ? [[], []] : await Promise.all([
    Promise.all(layout.shards.map((leaf) => shardStub(env, graph, leaf.prefix).status())),
    Promise.all(Array.from({ length: partitionCount(layout) }, (_, p) => partitionStub(env, graph, p).stats())),
  ]);
  const now = Date.now();
  return { graph, now, nowEpoch: wallEpoch(now), root, shards: shardStatus, partitions: parts };
}

/** The root's part of the status alone: cheap enough to poll during a load point. */
export async function rootStatus(env: StorageEnv, graphInput: string) {
  return rootStub(env, parseGraph(graphInput)).status();
}

function parseGraph(input: string): string {
  const graph = parseGraphId(input);
  if (!graph.ok) throw new GraphError(400, graph.error.message);
  return graph.value;
}

function parseFacts(input: unknown): readonly FactDraft[] {
  if (Array.isArray(input) && input.length > MAX_TRANSACTION_FACTS) throw new GraphError(413, `a transaction cannot contain more than ${MAX_TRANSACTION_FACTS} facts`);
  const facts = parseFactDrafts(input);
  if (!facts.ok) throw new GraphError(400, facts.error.message);
  return facts.value;
}

/**
 * The caller's read token, naming only partitions the graph has. The layout is read only when the
 * token names partitions, so a read of a graph nobody wrote makes no layout; a cached layout that
 * is too old to have a partition the token names is read again.
 */
async function readTokenFor(env: StorageEnv, graph: string, input: unknown, cached: Layout | null): Promise<ReadTokenState> {
  if (input === undefined || input === null) return newReadToken();
  const shape = decodeToken(input, Infinity);
  if (!shape.ok) throw new GraphError(400, shape.error.message);
  if (shape.value.partitions.length === 0) return shape.value;
  let layout = cached ?? (await layoutFor(env, graph));
  let parsed = decodeToken(input, partitionCount(layout));
  if (!parsed.ok) {
    layout = await layoutFor(env, graph, true);
    parsed = decodeToken(input, partitionCount(layout));
  }
  if (!parsed.ok) throw new GraphError(400, parsed.error.message);
  return parsed.value;
}

function canonicalFacts(facts: readonly FactDraft[]): string {
  return JSON.stringify(facts.map((f) => [f.source, f.entity, f.field, canonicalValue(f.value), f.retraction]));
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type { FactValue };
