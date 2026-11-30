// Poneglyph on partitioned logs (RFD0008): the prototype's API Worker.
//
//   POST /v1/graphs/:id/transactions  { facts, clientRequestToken?, readToken? }
//        → { txId, key, replayed, readToken }
//   POST /v1/graphs/:id/query         { query, readToken?, consistency?: "own-writes" | "snapshot" }
//        → { rows, watermark, snapshotSeq, consistency, readToken, metrics }
//   GET  /v1/graphs/:id/status        → the root's watermark, each index shard's flushes, and every partition's counters
//
// Callers pass the readToken of their last answer to read their own writes. The load generator
// reaches the same operations through the PoneglyphApi entrypoint, which has no route.

import { WorkerEntrypoint } from "cloudflare:workers";
import { accessConfig, authenticate, isCrossSiteWrite, isRefusal, refusal } from "./access.ts";
import { ApiError, query, rootStatus, status, transact, type QueryAnswer, type QueryBody, type TransactBody, type TransactReceipt } from "./api.ts";
import type { Env } from "./env.ts";

export { PartitionDO } from "./partition.ts";
export { IndexShardDO } from "./shard.ts";
export { GraphRootDO } from "./root.ts";

const MAX_BODY_BYTES = 1_100_000;

export type ApiResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; status: number; error: string; retryable: boolean }>;

/** The operations, for Workers on this account (the load generator). Errors are values: RPC drops error classes. */
export class PoneglyphApi extends WorkerEntrypoint<Env> {
  async transact(graph: string, body: TransactBody): Promise<ApiResult<TransactReceipt>> {
    return asResult(() => transact(this.env, graph, body, JSON.stringify(body).length));
  }

  async query(graph: string, body: QueryBody): Promise<ApiResult<QueryAnswer>> {
    return asResult(() => query(this.env, graph, body));
  }

  async status(graph: string) {
    return asResult(() => status(this.env, graph));
  }

  async root(graph: string) {
    return asResult(() => rootStatus(this.env, graph));
  }

  async version(): Promise<Readonly<{ id: string; tag: string; commit: string }>> {
    return { id: this.env.VERSION.id, tag: this.env.VERSION.tag, commit: this.env.GIT_COMMIT };
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const viewer = await authenticate(request, accessConfig(env));
    if (isRefusal(viewer)) return refusal(viewer);
    if (isCrossSiteWrite(request)) return refusal({ status: 403, reason: "Cross-site writes are refused" });

    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") return text(HELP);
    if (url.pathname === "/version" && request.method === "GET") return json({ id: env.VERSION.id, tag: env.VERSION.tag, commit: env.GIT_COMMIT });
    const route = /^\/v1\/graphs\/([^/]+)\/(transactions|query|status)$/.exec(url.pathname);
    if (route === null) return json({ error: "not found" }, 404);
    const graph = decodeURIComponent(route[1]!);
    const action = route[2]!;
    if (action === "status") {
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
      return respond(await asResult(() => status(env, graph)));
    }
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: "request body is too large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: "request body is not JSON" }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return json({ error: "request body must be an object" }, 400);
    return action === "transactions"
      ? respond(await asResult(() => transact(env, graph, body as TransactBody, new TextEncoder().encode(raw).byteLength)))
      : respond(await asResult(() => query(env, graph, body as QueryBody)));
  },
} satisfies ExportedHandler<Env>;

async function asResult<T>(run: () => Promise<T>): Promise<ApiResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, status: error.status, error: error.message, retryable: error.retryable };
    if (error instanceof RangeError) return { ok: false, status: 400, error: error.message, retryable: false };
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: "api.failed", error: message }));
    // An overloaded or restarted partition: the write may or may not be stored.
    return { ok: false, status: 503, error: `storage failed: ${message.slice(0, 300)}`, retryable: true };
  }
}

function respond<T>(result: ApiResult<T>): Response {
  if (result.ok) return json(result.value);
  return json({ error: result.error, retryable: result.retryable }, result.status, result.retryable ? { "retry-after": "1" } : {});
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

function text(value: string): Response {
  return new Response(value, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

const HELP = `Poneglyph on partitioned logs (RFD0008 prototype)

POST /v1/graphs/:id/transactions  {"facts": [...], "clientRequestToken"?: "...", "readToken"?: "rw1...."}
POST /v1/graphs/:id/query         {"query": "...", "readToken"?: "rw1....", "consistency"?: "own-writes" | "snapshot"}
GET  /v1/graphs/:id/status

A graph id ending in -p<n> has n partitions.
`;
