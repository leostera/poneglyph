// A Poneglyph instance: the Worker an app binds to, with the Durable Objects that hold its graphs.
// `poneglyph create` makes a project whose entry module re-exports this one, and whose config
// (`@leostera/poneglyph/cloudflare`) binds the storage. Apps call it over RPC: getGraph, query.
//
// Over HTTP it serves two callers. An app's binding reaches /mcp, as the binding's client id. With
// a console configured, its hostname, behind Cloudflare Access, serves the console and /mcp as the
// console's client id (console.ts, mcp.ts). Nothing else has a URL.

import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import {
  createDatabase, PoneglyphInputError, PoneglyphNetworkError, PoneglyphProtocolError, PoneglyphRequestError,
  type FactInput, type GraphClient, type QueryOptions, type QueryResult, type TransactionOptions, type TransactionReceipt,
} from "../client.js";
import { toValue, type FactValue, type Value } from "../domain/fact-value.js";
import type { GraphId } from "../domain/graph-id.js";
import type { GraphSchemaObservation } from "../domain/schema-observation.js";
import type { StorageEnv } from "../storage/environment.js";
import { handleGraphRequest, jsonResponse } from "../storage/http.js";
import { GraphError } from "../storage/operations.js";
import { COMPATIBILITY_DATE, VERSION } from "../version.js";
import { authenticate, consoleConfig, isCrossSiteWrite, isRefusal } from "./access.js";
import { describeEntity, graphDetail, listGraphs, observedSchema, runQuery } from "./admin.js";
import { authorizeGraph, GraphAuthorizationError, parseGraphRequest, parseIdentity, staticAuthorizer } from "./authorization.js";
import { handleConsoleApi, serveConsole } from "./console.js";
import { handleMcp, normalizeCode, sandboxModule, type RunResult } from "./mcp.js";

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
/**
 * What the instance's config binds (`@leostera/poneglyph/cloudflare`): the storage, the grants, the
 * Worker Loader that runs agents' code, and the console's settings when it has one.
 */
export type ServiceEnv = StorageEnv & Readonly<{ GRAPH_GRANTS: unknown; LOADER: WorkerLoader; CONSOLE?: unknown }>;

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
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const props = this.ctx.props;
    if (typeof props === "object" && props !== null && Object.keys(props).length > 0) {
      let clientId: string;
      try {
        ({ clientId } = parseIdentity(props));
      } catch {
        return plain("Graph access denied", 403);
      }
      return url.pathname === "/mcp" ? handleMcp(request, (code) => this.#run(clientId, code), VERSION) : plain("Not found", 404);
    }
    const config = consoleConfig(this.env.CONSOLE);
    if (config === null || url.hostname !== config.hostname) return plain("Not found", 404);
    const viewer = await authenticate(request, config);
    if (isRefusal(viewer)) return plain(viewer.reason, viewer.status);
    if (isCrossSiteWrite(request)) return plain("Cross-site writes are refused", 403);
    if (url.pathname === "/mcp") return handleMcp(request, (code) => this.#run(config.clientId, code), VERSION);
    if (url.pathname.startsWith("/api/")) return handleConsoleApi(request, this.env, config, viewer);
    return serveConsole(request);
  }

  /** Runs an agent's code in a Dynamic Worker with no network, whose only binding is the read-only API as `clientId`. */
  async #run(clientId: string, code: string): Promise<RunResult> {
    const source = sandboxModule(normalizeCode(code));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)));
    const id = `${clientId}:${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const exports = this.ctx.exports as unknown as { CodemodeApi(options: { props: { clientId: string } }): Fetcher };
    try {
      const worker = this.env.LOADER.get(id, () => ({
        compatibilityDate: COMPATIBILITY_DATE, mainModule: "run.js", modules: { "run.js": source },
        env: { PONEGLYPH: exports.CodemodeApi({ props: { clientId } }) },
        globalOutbound: null,
      }));
      const entry = worker.getEntrypoint() as unknown as { run(): Promise<RunResult> };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<RunResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: `the code ran for more than ${RUN_TIMEOUT_MS / 1000} s`, logs: [] }), RUN_TIMEOUT_MS);
      });
      try {
        return await Promise.race([entry.run(), timeout]);
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return { ok: false, error: `the code did not run: ${error instanceof Error ? error.message : String(error)}`, logs: [] };
    }
  }
}

const RUN_TIMEOUT_MS = 30_000;

function plain(text: string, status: number): Response {
  return new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

/** The read-only API agents' code calls from its sandbox, as the client id in its props. */
export class CodemodeApi extends WorkerEntrypoint<ServiceEnv> {
  #client(): string {
    return parseIdentity(this.ctx.props).clientId;
  }
  graphs() {
    return forAgents(() => listGraphs(this.env, this.#client()));
  }
  query(graphId: unknown, datalog: unknown, options?: unknown) {
    const { consistency, limit } = (typeof options === "object" && options !== null ? options : {}) as { consistency?: unknown; limit?: unknown };
    return forAgents(async () => {
      if (typeof graphId !== "string" || typeof datalog !== "string") throw new GraphError(400, "query(datalog) takes a Datalog string");
      if (consistency !== undefined && consistency !== "own-writes" && consistency !== "snapshot") throw new GraphError(400, "consistency is own-writes or snapshot");
      if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10_000)) throw new GraphError(400, "limit is a whole number from 1 to 10,000");
      const answer = await runQuery(this.env, this.#client(), graphId, datalog, { ...(consistency === undefined ? {} : { consistency }), ...(limit === undefined ? {} : { limit }) });
      return { ...answer, rows: answer.rows.map(values) };
    });
  }
  schema(graphId: unknown) {
    return forAgents(() => observedSchema(this.env, this.#client(), String(graphId)));
  }
  status(graphId: unknown) {
    return forAgents(() => graphDetail(this.env, this.#client(), String(graphId)));
  }
  entity(graphId: unknown, entity: unknown) {
    return forAgents(async () => {
      if (typeof entity !== "string") throw new GraphError(400, "entity(id) takes an entity id");
      const described = await describeEntity(this.env, this.#client(), String(graphId), entity);
      return { ...described, facts: described.facts.map((fact) => ({ field: fact.field, value: toValue(fact.value) })) };
    });
  }
}

/** A row as agents' code reads it: each value as JavaScript holds it. */
const values = (row: Readonly<Record<string, FactValue>>): Record<string, Value> =>
  Object.fromEntries(Object.entries(row).map(([variable, value]) => [variable, toValue(value)]));

/** Errors an agent's code can read: what was refused and why, and nothing of storage's internals. */
async function forAgents<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GraphError && error.status < 500) throw new Error(error.message);
    if (error instanceof GraphAuthorizationError || error instanceof RangeError) throw new Error(error.message);
    throw new Error("storage failed; try again");
  }
}
