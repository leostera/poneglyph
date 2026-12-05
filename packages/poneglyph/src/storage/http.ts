// The graph's HTTP routes, for the Worker that hosts storage:
//
//   POST /v1/graphs/:id/transactions  { facts, clientRequestToken?, readToken? }
//        → { txId, key, replayed, readToken }
//   POST /v1/graphs/:id/query         { query, readToken?, consistency?: "own-writes" | "snapshot" }
//        → { rows, watermark, consistency, readToken, metrics }
//   POST /v1/graphs/:id/schema        { readToken?, consistency? }
//        → { fields: [{ field, valueTags }], watermark, consistency, readToken }
//   GET  /v1/graphs/:id/status        → the root, every index shard and every partition
//   PUT  /v1/graphs/:id               { partitions?, shards? }
//        → { graph, created, partitions, shards }: makes the graph before its first write
//
// Callers pass the readToken of their last answer to read their own writes.

import { forRead, httpFailure, type ReadFailure } from "../domain/failure.js";
import type { Consistency } from "../domain/read-token.js";
import { err, isRecord, ok, type ParseError, type Result } from "../domain/result.js";
import { MAX_REQUEST_BYTES } from "./constants.js";
import type { StorageEnv } from "./environment.js";
import {
  answerJson, createGraph, GraphError, queryMany, schema, serveQuery, status, transact,
  type QueryAnswer, type QueryManyAnswer,
} from "./operations.js";

const ROUTE = /^\/v1\/graphs\/([^/]+)(?:\/(transactions|query|query-many|schema|status))?$/;

/** Answers a graph route, or undefined when `request` is for none. */
export async function handleGraphRequest(request: Request, env: StorageEnv): Promise<Response | undefined> {
  const match = ROUTE.exec(new URL(request.url).pathname);
  const rawGraph = match?.[1];
  if (match === null || rawGraph === undefined) return undefined;
  let graph: string;
  try {
    graph = decodeURIComponent(rawGraph);
  } catch {
    return jsonResponse({ error: "graph id is not valid percent-encoding", retryable: false }, 400);
  }
  const action = match[2] ?? "graph";
  if (action === "status") {
    if (request.method !== "GET") return jsonResponse({ error: "method not allowed", retryable: false }, 405, { allow: "GET" });
    return respond(() => status(env, graph));
  }
  const method = action === "graph" ? "PUT" : "POST";
  if (request.method !== method) return jsonResponse({ error: "method not allowed", retryable: false }, 405, { allow: method });
  const body = await readJsonBody(request, MAX_REQUEST_BYTES);
  if (!body.ok) return jsonResponse({ error: body.error.message, retryable: false }, body.status);
  if (!isRecord(body.value)) return jsonResponse({ error: "request body must be a JSON object", retryable: false }, 400);
  const input = body.value;
  if (action === "graph") return respond(() => createGraph(env, graph, input));
  if (action === "transactions") return respond(() => transact(env, graph, input), "write");
  if (action === "query") {
    try {
      const { answer, rowsJson } = await serveQuery(env, graph, input);
      return jsonTextResponse(answerJson(rowsJson ?? JSON.stringify(answer.rows), answer));
    } catch (error) {
      return failureResponse(error, "read");
    }
  }
  if (action === "query-many") return respond(() => queryMany(env, graph, input));
  return respond(() => schema(env, graph, input));
}

/** Runs an operation and answers with its result, or with the failure as `graphFailure` describes it. */
export async function respond<T>(run: () => Promise<T>, operation: "read" | "write" = "read"): Promise<Response> {
  try {
    return jsonResponse(await run());
  } catch (error) {
    return failureResponse(error, operation);
  }
}

function failureResponse(error: unknown, operation: "read" | "write"): Response {
  const failure = graphFailure(error, operation);
  return jsonResponse({ error: failure.message, retryable: failure.retryable }, failure.status, failure.retryable ? { "retry-after": "1" } : undefined);
}

/** A query as the in-process client sends it: the body the query route reads, without its encoding. */
export type InProcessQueryBody = Readonly<{ query: string; readToken: string; consistency?: Consistency; maxStalenessMs?: number }>;
/** A `queryMany` batch as the in-process client sends it. */
export type InProcessQueryManyBody = Readonly<{ queries: readonly string[]; readToken: string; consistency?: Consistency; maxStalenessMs?: number }>;

/**
 * The query route, for the instance's own Worker: the same refusals and answer, without encoding
 * the request and the answer as JSON and parsing them back. A failure is what the route's status
 * and message mean to the client (`httpFailure`), so both paths answer alike.
 */
export async function queryInProcess(env: StorageEnv, graph: string, body: InProcessQueryBody): Promise<Result<QueryAnswer, ReadFailure>> {
  const bytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
  if (bytes > MAX_REQUEST_BYTES) return err(forRead(httpFailure("read", 413, `request body exceeds the ${MAX_REQUEST_BYTES}-byte limit`, null)));
  try {
    const served = await serveQuery(env, graph, body);
    return ok(served.answer);
  } catch (error) {
    const failure = graphFailure(error, "read");
    return err(forRead(httpFailure("read", failure.status, failure.message, failure.retryable ? "1" : null)));
  }
}

/** The `query-many` route, in process: shares one manifest read and skips JSON round-tripping. */
export async function queryManyInProcess(env: StorageEnv, graph: string, body: InProcessQueryManyBody): Promise<Result<QueryManyAnswer, ReadFailure>> {
  const bytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
  if (bytes > MAX_REQUEST_BYTES) return err(forRead(httpFailure("read", 413, `request body exceeds the ${MAX_REQUEST_BYTES}-byte limit`, null)));
  try {
    return ok(await queryMany(env, graph, body));
  } catch (error) {
    const failure = graphFailure(error, "read");
    return err(forRead(httpFailure("read", failure.status, failure.message, failure.retryable ? "1" : null)));
  }
}

export type GraphFailure = Readonly<{ status: number; message: string; retryable: boolean }>;

/**
 * How a failed operation is answered. A refusal as itself; a layout out of range as 400; anything
 * else as a retryable 503 that says no more than that storage failed, since a write may or may not
 * be stored.
 */
export function graphFailure(error: unknown, operation: "read" | "write"): GraphFailure {
  if (error instanceof GraphError) return { status: error.status, message: error.message, retryable: error.retryable };
  if (error instanceof RangeError) return { status: 400, message: error.message, retryable: false };
  console.error(JSON.stringify({ event: "graph.failed", error: error instanceof Error ? error.message : String(error) }));
  const message = operation === "write"
    ? "storage failed; the write may have been stored: replay it with the same client request token and facts"
    : "storage failed; try the read again";
  return { status: 503, message, retryable: true };
}

export type JsonBody = Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; status: 400 | 413; error: ParseError }>;

/** Reads a JSON body of at most `maxBytes`, cancelling a longer one unread, and always releases the reader. */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBody> {
  if (request.body === null) return { ok: false, status: 400, error: { path: "body", message: "request body is required" } };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { ok: false, status: 413, error: { path: "body", message: `request body exceeds the ${maxBytes}-byte limit` } };
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    return { ok: false, status: 400, error: { path: "body", message: "could not read the request body" } };
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, status: 400, error: { path: "body", message: "request body must be valid JSON" } };
  }
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return jsonTextResponse(JSON.stringify(body), status, extraHeaders);
}

/** A JSON response from text already serialized. */
export function jsonTextResponse(text: string, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(text, { status, headers });
}
