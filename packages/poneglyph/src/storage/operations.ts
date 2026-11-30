// The public operations: `transact`, `query` and `schema` (RFD0008, "The write path" and "Reads").
//
// A write is one call to one partition. A read is at the graph's watermark, from the index in R2,
// plus the caller's own writes above it from the partitions holding them: the read token names
// those partitions, and every answer carries the token to send next.

import { parseFactDrafts, type FactDraft } from "../domain/fact.js";
import type { FactValue } from "../domain/fact-value.js";
import { parseGraphId } from "../domain/graph-id.js";
import { parseClientRequestToken, type TransactionId } from "../domain/identifiers.js";
import type { QueryMetrics } from "../domain/query-metrics.js";
import { encodeReadToken, newReadToken, parseConsistency, type Consistency, type ReadToken, type ReadTokenState } from "../domain/read-token.js";
import { MAX_SCHEMA_FIELDS, type ObservedField } from "../domain/schema-observation.js";
import { parseDatalogQuery } from "../datalog/parser.js";
import { evaluateDatalog, QueryResultLimitExceeded } from "../datalog/evaluator.js";
import type { DatalogValue } from "../datalog/value.js";
import {
  MAX_CLOCK_AHEAD_EPOCHS, MAX_QUERY_RESPONSE_BYTES, MAX_QUERY_RESULTS, MAX_READ_RESTARTS, MAX_TRANSACTION_BYTES,
  MAX_TRANSACTION_FACTS, QUERY_TIMEOUT_MS, SNAPSHOT_WAIT_MS,
} from "./constants.js";
import { layoutOf, partitionStub, partitionsOf, rootStub, segmentStore, shardStub, type StorageEnv } from "./environment.js";
import { canonicalValue, factsOf, type IndexedFact } from "./facts.js";
import { afterRead, afterReplay, afterWrite, decodeToken, epochOf, hash32, wallEpoch, type Key } from "./keys.js";
import { readManifest, type Manifest } from "./manifest.js";
import {
  emptyReadMetrics, readEavFacts, readHeader, schemaOf, segmentCacheStats, type SegmentSchema, type TagCounts, type ValueTag,
} from "./segment.js";
import { SegmentFactSource, TupleBudgetExceeded, type SourceMetrics } from "./source.js";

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

export async function transact(env: StorageEnv, graphInput: string, body: TransactBody): Promise<TransactReceipt> {
  const graph = parseGraph(graphInput);
  const partitions = partitionsOf(env, graph);
  const facts = parseFacts(body.facts);
  const bytes = new TextEncoder().encode(JSON.stringify(facts)).byteLength;
  if (bytes > MAX_TRANSACTION_BYTES) throw new GraphError(413, `a transaction cannot exceed ${MAX_TRANSACTION_BYTES} bytes`);
  const token = readToken(body.readToken, partitions);
  if (epochOf(token.after) > wallEpoch(Date.now()) + MAX_CLOCK_AHEAD_EPOCHS) throw new GraphError(400, "read token clock is ahead of the graph");

  let tokenHash: string | null = null;
  let partition = Math.floor(Math.random() * partitions);
  if (body.clientRequestToken !== undefined) {
    const parsed = parseClientRequestToken(body.clientRequestToken);
    if (!parsed.ok) throw new GraphError(400, parsed.error.message);
    tokenHash = await sha256(`${graph}\u0000${parsed.value}`);
    partition = hash32(tokenHash) % partitions;
  }
  const payloadHash = tokenHash === null ? "" : await sha256(canonicalFacts(facts));

  const result = await partitionStub(env, graph, partition).append({
    graph, partition, facts, tokenHash, payloadHash, session: token.session, after: token.after, bytes,
  });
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
  while ((manifest?.watermark ?? 0) < epoch) {
    if (Date.now() - t0 > SNAPSHOT_WAIT_MS) throw new GraphError(503, timeout, true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    manifest = await readManifest(env, graph, true);
  }
  return manifest;
}

export type ReadBody = Readonly<{ readToken?: unknown; consistency?: unknown }>;
export type QueryBody = ReadBody & Readonly<{ query?: unknown }>;
/**
 * A query's metrics as the graph serves them: the public ones, and the isolate that answered with
 * its segment caches after the query, which a load generator needs to tell isolates apart.
 */
export type ServedQueryMetrics = QueryMetrics & Readonly<{ isolate: string; cache: ReturnType<typeof segmentCacheStats> }>;
export type QueryAnswer = Readonly<{
  rows: readonly Readonly<Record<string, DatalogValue>>[];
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
  const consistency = parsedConsistency.value;
  const token = readToken(body.readToken, partitionsOf(env, graph));
  const needs = epochOf(token.after);
  let fresh = false;
  for (;;) {
    const t0 = Date.now();
    let manifest = await readManifest(env, graph, fresh);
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

export async function query(env: StorageEnv, graphInput: string, body: QueryBody): Promise<QueryAnswer> {
  const started = Date.now();
  const graph = parseGraph(graphInput);
  if (typeof body.query !== "string") throw new GraphError(400, "query must be a Datalog string");
  const parsed = parseDatalogQuery(body.query);
  if (!parsed.ok) throw new GraphError(400, parsed.error.message);
  const fields = new Set(parsed.value.facts.map((clause) => clause.predicate as string));
  const timings: ReadTimings = { manifestMs: 0, tailMs: 0, tailTxs: 0, restarts: 0, waitedMs: 0 };
  const view = await readView(env, graph, body, timings);

  const t2 = Date.now();
  const sourceMetrics: SourceMetrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
  const tail = view.tail.filter((f) => fields.has(f.field));
  const source = new SegmentFactSource(segmentStore(env), view.manifest?.buckets ?? {}, view.watermark, tail, sourceMetrics);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("query time budget exceeded", "TimeoutError")), QUERY_TIMEOUT_MS);
  const rows: Record<string, DatalogValue>[] = [];
  try {
    for await (const binding of evaluateDatalog(parsed.value, source, { maxResults: MAX_QUERY_RESULTS, signal: controller.signal })) rows.push(Object.fromEntries(binding));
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
  const answer: QueryAnswer = { rows, watermark: view.watermark, consistency: view.consistency, readToken: nextReadToken(view), metrics };
  if (JSON.stringify(answer).length > MAX_QUERY_RESPONSE_BYTES) throw new GraphError(413, "query response byte budget exceeded");
  return answer;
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

  const buckets = Object.values(view.manifest?.buckets ?? {})
    .map((refs) => refs.filter((ref) => ref.minEpoch <= view.watermark).sort((a, b) => a.minEpoch - b.minEpoch));
  const refs = buckets.flat();
  const counted = new Map<string, SegmentSchema>();
  for (let i = 0; i < refs.length; i += SCHEMA_READS) {
    await Promise.all(refs.slice(i, i + SCHEMA_READS).map(async (ref) => {
      counted.set(ref.name, ref.maxEpoch <= view.watermark
        ? (await readHeader(store, ref, metrics)).schema
        : schemaOf((await readEavFacts(env.INDEX, ref)).filter((f) => epochOf(f.ts) <= view.watermark)));
    }));
  }
  // Each field's counts, oldest first: a field is in one bucket, so its segments' order is the bucket's.
  const layers = new Map<string, FieldCounts[]>();
  const add = (counts: SegmentSchema): void => {
    for (const [field, tags] of Object.entries(counts)) layers.set(field, [...(layers.get(field) ?? []), tags]);
  };
  for (const ref of refs) add(counted.get(ref.name)!);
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
    if (active.size > 0) fields.push({ field, valueTags: [...active].sort() });
    if (fields.length > MAX_SCHEMA_FIELDS) throw new GraphError(413, `the graph has more than ${MAX_SCHEMA_FIELDS} fields`);
  }
  return { fields, watermark: view.watermark, consistency: view.consistency, readToken: nextReadToken(view) };
}

type FieldCounts = SegmentSchema[string];

/** The tags the counts show active, and those they leave open. `layers` are oldest first. */
export function tagsOf(layers: readonly FieldCounts[]): Readonly<{ active: Set<ValueTag>; open: Set<ValueTag> }> {
  const active = new Set<ValueTag>(), asserted = new Set<ValueTag>();
  const retractedLater = new Map<ValueTag, number>();
  for (let j = layers.length - 1; j >= 0; j--) {
    const entries = Object.entries(layers[j]!) as [ValueTag, TagCounts][];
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

export async function status(env: StorageEnv, graphInput: string) {
  const graph = parseGraph(graphInput);
  const { partitions, shards } = layoutOf(env, graph);
  const [root, shardStatus, parts] = await Promise.all([
    rootStub(env, graph).status(),
    Promise.all(Array.from({ length: shards }, (_, k) => shardStub(env, graph, k).status())),
    Promise.all(Array.from({ length: partitions }, (_, p) => partitionStub(env, graph, p).stats())),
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
  if (/-p\d+$/.test(graph.value) && !/-p([1-9]\d{0,2})$/.test(graph.value)) throw new GraphError(400, "a -p<n> suffix names the partition count");
  return graph.value;
}

function parseFacts(input: unknown): readonly FactDraft[] {
  if (Array.isArray(input) && input.length > MAX_TRANSACTION_FACTS) throw new GraphError(413, `a transaction cannot contain more than ${MAX_TRANSACTION_FACTS} facts`);
  const facts = parseFactDrafts(input);
  if (!facts.ok) throw new GraphError(400, facts.error.message);
  return facts.value;
}

function readToken(input: unknown, partitions: number): ReadTokenState {
  if (input === undefined || input === null) return newReadToken();
  const parsed = decodeToken(input, partitions);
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
