// A Poneglyph instance: the Worker an app binds to, with the Durable Objects that hold its graphs.
// `poneglyph create` makes a project whose entry module re-exports this one, and whose config
// (`@leostera/poneglyph/cloudflare`) binds the storage. Apps call it over RPC: getGraph, query.

import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import {
  createDatabase, PoneglyphInputError, PoneglyphNetworkError, PoneglyphProtocolError, PoneglyphRequestError,
  type FactInput, type GraphClient, type QueryOptions, type QueryResult, type TransactionOptions, type TransactionReceipt,
} from "../client.js";
import type { GraphId } from "../domain/graph-id.js";
import type { GraphSchemaObservation } from "../domain/schema-observation.js";
import type { StorageEnv } from "../storage/environment.js";
import { handleGraphRequest, jsonResponse } from "../storage/http.js";
import { authorizeGraph, GraphAuthorizationError, parseGraphRequest, parseIdentity, staticAuthorizer } from "./authorization.js";

export { PartitionDO } from "../storage/partition.js";
export { IndexShardDO } from "../storage/shard.js";
export { GraphRootDO } from "../storage/root.js";
export type { GraphGrants, GraphPermission } from "./authorization.js";

/**
 * A graph handle reads its own writes for as long as the caller holds it. To read them in a later
 * request, as an app's next page load does, pass back the readToken of an earlier answer.
 */
export type GraphReadOptions = Readonly<Pick<QueryOptions, "readToken" | "consistency">>;
export type GraphWriteOptions = Readonly<Pick<TransactionOptions, "clientRequestToken" | "readToken">>;
/** What the instance's config binds (`@leostera/poneglyph/cloudflare`): the storage, and the grants. */
export type ServiceEnv = StorageEnv & Readonly<{ GRAPH_GRANTS: unknown }>;

// Only safe, small serializable public error fields cross RPC. In particular,
// never serialize backend causes/stacks. Disconnection still means unknown
// write delivery: callers may only safely replay with the same request token/facts.
async function runGraphOperation<T>(run: () => Promise<T>, operation: "read" | "write" = "read"): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof PoneglyphInputError) throw new PoneglyphInputError(error.message);
    if (error instanceof PoneglyphRequestError) throw new PoneglyphRequestError({
      status: error.status, retryable: error.retryable,
      message: error.status < 500 ? error.message : operation === "write"
        ? "Graph write failed; delivery may be unknown"
        : "Graph read failed; a complete answer is unavailable",
      ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
    });
    if (error instanceof PoneglyphProtocolError) throw new PoneglyphProtocolError(operation === "write"
      ? "Graph write did not return a valid receipt; delivery may be unknown"
      : "Graph did not return a valid complete read answer");
    if (error instanceof PoneglyphNetworkError) throw new PoneglyphNetworkError(operation === "write"
      ? "Graph delivery is unavailable; write outcome may be unknown"
      : "Graph read is unavailable", undefined);
    throw new Error(operation === "write" ? "Graph write failed; delivery may be unknown" : "Graph read failed; a complete answer is unavailable");
  }
}

function bindGraph(env: StorageEnv, graphId: GraphId): GraphClient {
  // The public client over the graph routes, in process: one parser and one code path, never a
  // network fetch, and no second database implementation.
  return createDatabase({ url: "https://poneglyph.internal", graphId,
    fetch: async (input, init) => (await handleGraphRequest(new Request(input, init), env)) ?? jsonResponse({ error: "not found", retryable: false }, 404),
  });
}

/** RPC options name only known keys: no AbortSignal, and nothing the caller could use to widen its authority. */
function parseOptions(input: unknown, keys: readonly string[], what: string): Readonly<Record<string, unknown>> {
  if (input === undefined) return {};
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new PoneglyphInputError(`RPC ${what} accept only ${keys.join(", ")}`);
  }
  return input as Readonly<Record<string, unknown>>;
}

const readOptions = (input: unknown): GraphReadOptions => parseOptions(input, ["readToken", "consistency"], "reads") as GraphReadOptions;
const writeOptions = (input: unknown): GraphWriteOptions => parseOptions(input, ["clientRequestToken", "readToken"], "writes") as GraphWriteOptions;

/** Plain objects for RPC: the client's rows have no prototype, and its answers are frozen. */
function plainResult(result: QueryResult): QueryResult {
  return { ...result, rows: result.rows.map((row) => ({ ...row })), metrics: { ...result.metrics, source: { ...result.metrics.source } } };
}

export class ReadGraph extends RpcTarget {
  #graph: GraphClient;
  constructor(graph: GraphClient) { super(); this.#graph = graph; }
  get id(): GraphId { return this.#graph.id; }
  query(source: string, options?: GraphReadOptions): Promise<QueryResult> {
    return runGraphOperation(async () => plainResult(await this.#graph.query(source, readOptions(options))));
  }
  getSchema(options?: GraphReadOptions): Promise<GraphSchemaObservation> {
    return runGraphOperation(async () => {
      const schema = await this.#graph.getSchema(readOptions(options));
      return { ...schema, fields: schema.fields.map((field) => ({ ...field, valueTags: [...field.valueTags] })) };
    });
  }
  // Stable API shape, but no write implementation/capability on a read handle.
  async transact(_facts: readonly FactInput[], _options?: GraphWriteOptions): Promise<TransactionReceipt> { throw new GraphAuthorizationError(); }
}

export class ReadWriteGraph extends ReadGraph {
  #graph: GraphClient;
  constructor(graph: GraphClient) { super(graph); this.#graph = graph; }
  override transact(facts: readonly FactInput[], options?: GraphWriteOptions): Promise<TransactionReceipt> {
    return runGraphOperation(async () => ({ ...(await this.#graph.transact(facts, writeOptions(options))) }), "write");
  }
}

export default class PoneglyphService extends WorkerEntrypoint<ServiceEnv> {
  // A top-level RPC returning only data has its own execution context. Calls on
  // one long-lived RpcTarget instead share the getGraph invocation's budgets.
  // Authorize every one-shot call; this is not a caller-supplied capability.
  async query(input: { graphId: string; query: string } & GraphReadOptions): Promise<QueryResult> {
    const identity = parseIdentity(this.ctx.props);
    const { graphId, query, ...options } = parseOptions(input, ["graphId", "query", "readToken", "consistency"], "queries");
    if (typeof query !== "string") throw new PoneglyphInputError("query requires a graphId and Datalog string");
    const request = parseGraphRequest({ graphId });
    await authorizeGraph(staticAuthorizer(this.env.GRAPH_GRANTS), identity, request);
    return runGraphOperation(async () => plainResult(await bindGraph(this.env, request.graphId).query(query, readOptions(options))));
  }

  async getGraph(input: { graphId: string }): Promise<ReadGraph> {
    const identity = parseIdentity(this.ctx.props);
    const request = parseGraphRequest(input);
    const permissions = await authorizeGraph(staticAuthorizer(this.env.GRAPH_GRANTS), identity, request);
    // Acquiring a capability creates no durable objects or graph data.
    const graph = bindGraph(this.env, request.graphId);
    return permissions.includes("write") ? new ReadWriteGraph(graph) : new ReadGraph(graph);
  }
  override async fetch(): Promise<Response> { return new Response("Not found", { status: 404 }); }
}
