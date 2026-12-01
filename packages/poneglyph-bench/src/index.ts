// The API Worker of the hosted benchmarks: Poneglyph's storage (RFD0008) behind Cloudflare Access.
// HTTP serves storage's own routes (storage/http.ts) to the callers Access lets in; the load
// generator reaches the same operations through the PoneglyphApi entrypoint, which has no route.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { StorageEnv } from "../../poneglyph/src/storage/environment.ts";
import { graphFailure, handleGraphRequest, jsonResponse } from "../../poneglyph/src/storage/http.ts";
import {
  createGraph, GraphError, query, rootStatus, status, transact,
  type CreateBody, type CreatedGraph, type GraphStatus, type QueryAnswer, type QueryBody, type TransactBody, type TransactReceipt,
} from "../../poneglyph/src/storage/operations.ts";
import type { RootStatus } from "../../poneglyph/src/storage/root.ts";
import { accessConfig, authenticate, isCrossSiteWrite, isRefusal, refusal, type AccessEnv } from "./access.ts";

export { PartitionDO } from "../../poneglyph/src/storage/partition.ts";
export { IndexShardDO } from "../../poneglyph/src/storage/shard.ts";
export { GraphRootDO } from "../../poneglyph/src/storage/root.ts";

export interface ApiEnv extends StorageEnv, AccessEnv {
  GIT_COMMIT: string;
  VERSION: WorkerVersionMetadata;
}

export type ApiResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; status: number; error: string; retryable: boolean }>;

/** The operations, for Workers on this account (the load generator). Errors are values: RPC drops error classes. */
export class PoneglyphApi extends WorkerEntrypoint<ApiEnv> {
  async create(graph: string, body: CreateBody): Promise<ApiResult<CreatedGraph>> {
    return asResult(() => createGraph(this.env, graph, body));
  }

  async transact(graph: string, body: TransactBody): Promise<ApiResult<TransactReceipt>> {
    return asResult(() => transact(this.env, graph, body), "write");
  }

  async query(graph: string, body: QueryBody): Promise<ApiResult<QueryAnswer>> {
    return asResult(() => query(this.env, graph, body));
  }

  async status(graph: string): Promise<ApiResult<GraphStatus>> {
    return asResult(() => status(this.env, graph));
  }

  async root(graph: string): Promise<ApiResult<RootStatus>> {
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
    if (url.pathname === "/" && request.method === "GET") return new Response(HELP, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    if (url.pathname === "/version" && request.method === "GET") return jsonResponse({ id: env.VERSION.id, tag: env.VERSION.tag, commit: env.GIT_COMMIT });
    return (await handleGraphRequest(request, env)) ?? jsonResponse({ error: "not found", retryable: false }, 404);
  },
} satisfies ExportedHandler<ApiEnv>;

/**
 * An operation's answer or failure, as storage's HTTP routes give it. Behind Access a benchmark also
 * keeps what an unexpected failure was, so a run can count its failures by cause.
 */
async function asResult<T>(run: () => Promise<T>, operation: "read" | "write" = "read"): Promise<ApiResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    const failure = graphFailure(error, operation);
    const cause = error instanceof GraphError || error instanceof RangeError || !(error instanceof Error) ? "" : `: ${error.message.slice(0, 300)}`;
    return { ok: false, status: failure.status, error: `${failure.message}${cause}`, retryable: failure.retryable };
  }
}

const HELP = `Poneglyph on partitioned logs (RFD0008), for hosted benchmarks

POST /v1/graphs/:id/transactions  {"facts": [...], "clientRequestToken"?: "...", "readToken"?: "rw1...."}
POST /v1/graphs/:id/query         {"query": "...", "readToken"?: "rw1....", "consistency"?: "own-writes" | "snapshot"}
POST /v1/graphs/:id/schema        {"readToken"?: "rw1....", "consistency"?: "own-writes" | "snapshot"}
GET  /v1/graphs/:id/status
PUT  /v1/graphs/:id               {"partitions"?: n, "shards"?: k}: makes the graph before its first write

Graphs here keep the layout they were made with: a point measures one layout.
`;
