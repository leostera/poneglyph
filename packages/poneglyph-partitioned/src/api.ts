// The public operations: `transact` and `query` (RFD0008, "The write path" and "Reads").

import { parseFactDraft, type FactDraft } from "../../poneglyph/src/domain/fact.js";
import { parseGraphId } from "../../poneglyph/src/domain/graph-id.js";
import { parseClientRequestToken } from "../../poneglyph/src/domain/identifiers.js";
import { parseDatalogQuery } from "../../poneglyph/src/datalog/parser.js";
import { evaluateDatalog, QueryResultLimitExceeded } from "../../poneglyph/src/datalog/evaluator.js";
import type { DatalogValue } from "../../poneglyph/src/datalog/value.js";
import { MAX_QUERY_RESPONSE_BYTES, MAX_QUERY_TUPLES, MAX_TRANSACTION_BYTES, MAX_TRANSACTION_FACTS } from "../../poneglyph/src/storage/constants.js";
import { indexerStub, partitionStub, partitionsOf, type Env } from "./env.ts";
import { ActiveFacts, bucketOf, canonicalValue, factsOf, resolveActive, type IndexedFact } from "./facts.ts";
import { afterRead, afterWrite, decodeToken, encodeToken, epochOf, hash32, newToken, wallEpoch, type Key, type RywToken } from "./keys.ts";
import { BUCKETS, readManifest, readSegment } from "./store.ts";

const MAX_CLOCK_AHEAD_EPOCHS = 40; // 2 s: a token's clock comes from a partition, so it cannot be far ahead
const SNAPSHOT_WAIT_MS = 5_000;
const MAX_READ_RESTARTS = 4;
const MAX_QUERY_RESULTS = 10_000;

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly retryable = false) {
    super(message);
  }
}

export type TransactBody = Readonly<{ facts?: unknown; clientRequestToken?: unknown; readToken?: unknown }>;
export type TransactReceipt = Readonly<{ txId: string; key: Key; replayed: boolean; readToken: string }>;

export async function transact(env: Env, graphInput: string, body: TransactBody, bodyBytes: number): Promise<TransactReceipt> {
  const graph = parseGraph(graphInput);
  const partitions = partitionsOf(env, graph);
  if (bodyBytes > MAX_TRANSACTION_BYTES) throw new ApiError(413, `a transaction cannot exceed ${MAX_TRANSACTION_BYTES} bytes`);
  const facts = parseFacts(body.facts);
  const token = readToken(body.readToken, partitions);
  if (epochOf(token.after) > wallEpoch(Date.now()) + MAX_CLOCK_AHEAD_EPOCHS) throw new ApiError(400, "read token clock is ahead of the graph");

  let tokenHash: string | null = null;
  let partition = Math.floor(Math.random() * partitions);
  if (body.clientRequestToken !== undefined) {
    const parsed = parseClientRequestToken(body.clientRequestToken);
    if (!parsed.ok) throw new ApiError(400, parsed.error.message);
    tokenHash = await sha256(`${graph}\u0000${parsed.value}`);
    partition = hash32(tokenHash) % partitions;
  }
  const payloadHash = tokenHash === null ? "" : await sha256(canonicalFacts(facts));

  const result = await partitionStub(env, graph, partition).append({
    graph, partition, facts, tokenHash, payloadHash, session: token.session, after: token.after, bytes: bodyBytes,
  });
  if (result.kind === "conflict") throw new ApiError(409, "client request token was used with different facts");
  return { txId: result.txId, key: result.key, replayed: result.kind === "replayed", readToken: encodeToken(afterWrite(token, result.key)) };
}

export type QueryBody = Readonly<{ query?: unknown; readToken?: unknown; consistency?: unknown }>;
export type QueryMetrics = {
  manifestMs: number; tailMs: number; segmentMs: number; evaluationMs: number; totalMs: number;
  segmentsRead: number; factsScanned: number; tailTxs: number; restarts: number; waitedMs: number;
};
export type QueryAnswer = Readonly<{
  rows: readonly Readonly<Record<string, DatalogValue>>[];
  watermark: number;
  snapshotSeq: number;
  consistency: "own-writes" | "snapshot";
  readToken: string;
  metrics: QueryMetrics;
}>;

/**
 * Answers at the latest watermark. "own-writes" (the default) adds the caller's writes above the
 * watermark from the partitions holding them; "snapshot" waits until the watermark has passed them.
 */
export async function query(env: Env, graphInput: string, body: QueryBody): Promise<QueryAnswer> {
  const started = Date.now();
  const graph = parseGraph(graphInput);
  if (typeof body.query !== "string") throw new ApiError(400, "query must be a Datalog string");
  const parsed = parseDatalogQuery(body.query);
  if (!parsed.ok) throw new ApiError(400, parsed.error.message);
  const consistency = body.consistency ?? "own-writes";
  if (consistency !== "own-writes" && consistency !== "snapshot") throw new ApiError(400, "consistency must be own-writes or snapshot");
  const partitions = partitionsOf(env, graph);
  const token = readToken(body.readToken, partitions);
  const fields = [...new Set(parsed.value.facts.map((clause) => clause.predicate as string))];
  const metrics: QueryMetrics = { manifestMs: 0, tailMs: 0, segmentMs: 0, evaluationMs: 0, totalMs: 0, segmentsRead: 0, factsScanned: 0, tailTxs: 0, restarts: 0, waitedMs: 0 };

  const needs = epochOf(token.after);
  let fresh = false;
  for (;;) {
    const t0 = Date.now();
    let manifest = await readManifest(env, graph, fresh);
    if (consistency === "snapshot") {
      while ((manifest?.watermark ?? 0) < needs && token.after > 0) {
        if (Date.now() - t0 > SNAPSHOT_WAIT_MS) throw new ApiError(503, "the graph's watermark has not reached your writes yet", true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        manifest = await readManifest(env, graph, true);
      }
      metrics.waitedMs += Date.now() - t0;
    }
    const watermark = manifest?.watermark ?? 0;
    metrics.manifestMs += Date.now() - t0;

    // Own writes above the watermark, read from the partitions that hold them.
    const t1 = Date.now();
    const asking = needs > watermark ? token.partitions : [];
    const tails = await Promise.all(asking.map(async (p) => ({ p, tail: await partitionStub(env, graph, p).sessionTail({ session: token.session, watermark }) })));
    metrics.tailMs += Date.now() - t1;
    if (tails.some(({ tail }) => tail.floor > watermark)) {
      // The partition deleted rows this read needs; a newer manifest holds them (rule trimmedTailsRestartReads).
      if (++metrics.restarts > MAX_READ_RESTARTS) throw new ApiError(503, "the graph's index is moving faster than this read", true);
      fresh = true;
      continue;
    }
    const tailFacts = tails.flatMap(({ tail }) => tail.txs.flatMap(factsOf)).filter((f) => fields.includes(f.field));
    metrics.tailTxs = tails.reduce((n, { tail }) => n + tail.txs.length, 0);

    const t2 = Date.now();
    const names = [...new Set(fields.map((f) => String(bucketOf(f, BUCKETS))))].flatMap((b) => (manifest?.buckets[b] ?? []).map((r) => r.name));
    const segments = await Promise.all(names.map((name) => readSegment(env, name)));
    metrics.segmentMs = Date.now() - t2;
    metrics.segmentsRead = names.length;
    const indexed: IndexedFact[] = [];
    for (const segment of segments) for (const f of segment) if (fields.includes(f.field)) indexed.push(f);
    metrics.factsScanned = indexed.length + tailFacts.length;
    if (metrics.factsScanned > MAX_QUERY_TUPLES * 20) throw new ApiError(413, "query reads too many facts for this prototype");

    const t3 = Date.now();
    const source = new ActiveFacts(resolveActive([...indexed, ...tailFacts]));
    const rows: Record<string, DatalogValue>[] = [];
    try {
      for await (const binding of evaluateDatalog(parsed.value, source, { maxResults: MAX_QUERY_RESULTS })) rows.push(Object.fromEntries(binding));
    } catch (error) {
      if (error instanceof QueryResultLimitExceeded) throw new ApiError(413, error.message);
      throw error;
    }
    metrics.evaluationMs = Date.now() - t3;
    metrics.totalMs = Date.now() - started;
    const stillAbove = tails.filter(({ tail }) => tail.txs.length > 0).map(({ p }) => p);
    const answer: QueryAnswer = {
      rows, watermark, snapshotSeq: watermark, consistency,
      readToken: encodeToken(afterRead(token, watermark, consistency === "snapshot" ? [] : stillAbove)), metrics,
    };
    if (JSON.stringify(answer).length > MAX_QUERY_RESPONSE_BYTES) throw new ApiError(413, "query response byte budget exceeded");
    return answer;
  }
}

export type GraphStatus = Awaited<ReturnType<typeof status>>;

export async function status(env: Env, graphInput: string) {
  const graph = parseGraph(graphInput);
  const partitions = partitionsOf(env, graph);
  const [indexer, parts] = await Promise.all([
    indexerStub(env, graph).status(),
    Promise.all(Array.from({ length: partitions }, (_, p) => partitionStub(env, graph, p).stats())),
  ]);
  const now = Date.now();
  return { graph, now, nowEpoch: wallEpoch(now), indexer, partitions: parts };
}

export async function indexerStatus(env: Env, graphInput: string) {
  return indexerStub(env, parseGraph(graphInput)).status(true);
}

function parseGraph(input: string): string {
  const graph = parseGraphId(input);
  if (!graph.ok) throw new ApiError(400, graph.error.message);
  if (/-p\d+$/.test(graph.value) && !/-p([1-9]\d{0,2})$/.test(graph.value)) throw new ApiError(400, "a -p<n> suffix names the partition count");
  return graph.value;
}

function parseFacts(input: unknown): FactDraft[] {
  if (!Array.isArray(input) || input.length === 0) throw new ApiError(400, "facts must be a non-empty array");
  if (input.length > MAX_TRANSACTION_FACTS) throw new ApiError(413, `a transaction cannot contain more than ${MAX_TRANSACTION_FACTS} facts`);
  return input.map((raw, index) => {
    const withDefault = typeof raw === "object" && raw !== null && !("retraction" in raw) ? { ...raw, retraction: false } : raw;
    const fact = parseFactDraft(withDefault, `facts[${index}]`);
    if (!fact.ok) throw new ApiError(400, fact.error.message);
    return fact.value;
  });
}

function readToken(input: unknown, partitions: number): RywToken {
  if (input === undefined || input === null) return newToken(randomSession());
  const parsed = decodeToken(input, partitions);
  if (!parsed.ok) throw new ApiError(400, parsed.error);
  return parsed.token;
}

function randomSession(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function canonicalFacts(facts: readonly FactDraft[]): string {
  return JSON.stringify(facts.map((f) => [f.source, f.entity, f.field, canonicalValue(f.value), f.retraction]));
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
