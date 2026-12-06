// A FateDB instance: the Worker an app binds to, with the Durable Objects that hold its graphs.
// `fatedb create` makes a project whose entry module re-exports this one, and whose config
// (`fatedb/cloudflare`) binds the storage. Apps call it over RPC: getGraph, query.
//
// Over HTTP it serves two callers. An app's binding reaches /mcp, as the binding's client id. With
// a console configured, its hostname, behind Cloudflare Access, serves the console and /mcp as the
// console's client id (console.ts, mcp.ts). Nothing else has a URL.

import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import {
  createInProcessGraph, type FactInput, type GraphClient, type QueryAnswer, type QueryManyAnswer, type QueryOptions,
  type TransactionOptions, type TransactionReceipt,
} from "../client.js";
import { denied, invalid, unavailable, type Operation, type ReadFailure, type WriteFailure } from "../domain/failure.js";
import { toValue, type FactValue, type Value } from "../domain/fact-value.js";
import { parseGraphId, type GraphId } from "../domain/graph-id.js";
import { parseMaxStalenessMs } from "../domain/read-token.js";
import { err, isRecord, ok, type Result } from "../domain/result.js";
import type { GraphSchemaObservation } from "../domain/schema-observation.js";
import type { StorageEnv } from "../storage/environment.js";
import { handleGraphRequest, jsonResponse, queryInProcess, queryManyInProcess } from "../storage/http.js";
import { GraphError } from "../storage/operations.js";
import { COMPATIBILITY_DATE, VERSION } from "../version.js";
import { authenticate, consoleConfig, isCrossSiteWrite, isRefusal } from "./access.js";
import { describeEntity, graphDetail, listGraphs, observedSchema, runQuery } from "./admin.js";
import { authorizeGraph, GraphAuthorizationError, parseIdentity, staticAuthorizer, type ClientIdentity, type GraphPermission } from "./authorization.js";
import type { RunResult } from "./mcp.js";
import { outcomeOfError, outcomeOfFailure, recordCall } from "./telemetry.js";

/**
 * /mcp and the console load on first use: the MCP SDK and the console's files are most of the
 * bundle, and apps' calls over RPC, most of what an instance serves, use neither, so an isolate
 * started for one does not run them.
 */
const loadMcp = () => import("./mcp.js");
const loadConsole = () => import("./console.js");

export { PartitionDO } from "../storage/partition.js";
export { IndexShardDO } from "../storage/shard.js";
export { GraphRootDO } from "../storage/root.js";
export { ProjectionDO } from "../storage/projection.js";
export { TelemetryDO } from "./telemetry-do.js";
export type { GraphGrants, GraphPermission } from "./authorization.js";

/**
 * A graph handle reads its own writes for as long as the caller holds it. To read them in a later
 * request, as an app's next page load does, pass back the readToken of an earlier answer.
 */
export type GraphReadOptions = Readonly<Pick<QueryOptions, "readToken" | "consistency" | "maxStalenessMs">>;
export type GraphWriteOptions = Readonly<Pick<TransactionOptions, "clientRequestToken" | "readToken">>;
/**
 * What the instance's config binds (`fatedb/cloudflare`): the storage, the grants, the
 * Worker Loader that runs agents' code, and the console's settings when it has one.
 */
export type ServiceEnv = StorageEnv & Readonly<{ GRAPH_GRANTS: unknown; LOADER: WorkerLoader; CONSOLE?: unknown }>;

function bindGraph(env: StorageEnv, graphId: GraphId): GraphClient {
  // The public client over the graph routes, in process: one parser and one code path, never a
  // network fetch, and no second database implementation. Its queries skip the routes' JSON: an
  // answer is most of what a read costs, and it would be serialized and parsed back for nothing.
  return createInProcessGraph({ graphId,
    fetch: async (input, init) => (await handleGraphRequest(new Request(input, init), env)) ?? jsonResponse({ error: "not found", retryable: false }, 404),
    inProcess: (id, request) => queryInProcess(env, id, request),
    inProcessMany: (id, request) => queryManyInProcess(env, id, request),
  });
}

/**
 * Runs an operation of the in-process client, whose failures are results already. Anything it
 * throws is a fault of ours: logged here, and answered as the graph being unavailable, so no
 * backend cause crosses RPC.
 */
async function guarded<T, E>(operation: Operation, run: () => Promise<Result<T, E>>): Promise<Result<T, E | ReadFailure>> {
  try {
    return await run();
  } catch (error) {
    console.error(JSON.stringify({ event: "graph.rpc_failed", operation, error: error instanceof Error ? error.message : String(error) }));
    return err(unavailable(operation, "FateDB failed to answer"));
  }
}

/** RPC options name only known keys: no AbortSignal, and nothing the caller could use to widen its authority. */
function parseOptions(input: unknown, keys: readonly string[], what: string): Result<Readonly<Record<string, unknown>>, ReadFailure> {
  if (input === undefined) return ok({});
  if (!isRecord(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    return err(invalid({ path: "options", message: `RPC ${what} accept only ${keys.join(", ")}` }));
  }
  return ok(input);
}

function parseReadOptionFields(fields: Readonly<Record<string, unknown>>): Result<GraphReadOptions, ReadFailure> {
  const result: { readToken?: string; consistency?: "own-writes" | "snapshot"; maxStalenessMs?: number } = {};
  if (fields["readToken"] !== undefined) {
    if (typeof fields["readToken"] !== "string") {
      return err(invalid({ path: "readToken", message: "expected a read token from an earlier answer" }));
    }
    result.readToken = fields["readToken"];
  }
  if (fields["consistency"] !== undefined) {
    if (fields["consistency"] !== "own-writes" && fields["consistency"] !== "snapshot") {
      return err(invalid({ path: "consistency", message: "expected own-writes or snapshot" }));
    }
    result.consistency = fields["consistency"];
  }
  if (fields["maxStalenessMs"] !== undefined) {
    const parsed = parseMaxStalenessMs(fields["maxStalenessMs"], "maxStalenessMs");
    if (!parsed.ok) return err(invalid(parsed.error));
    if (parsed.value !== undefined) result.maxStalenessMs = parsed.value;
  }
  return ok(result);
}

function readOptions(input: unknown): Result<GraphReadOptions, ReadFailure> {
  const fields = parseOptions(input, ["readToken", "consistency", "maxStalenessMs"], "reads");
  if (!fields.ok) return fields;
  return parseReadOptionFields(fields.value);
}

function writeOptions(input: unknown): Result<GraphWriteOptions, ReadFailure> {
  const fields = parseOptions(input, ["clientRequestToken", "readToken"], "writes");
  if (!fields.ok) return fields;
  const result: { clientRequestToken?: string; readToken?: string } = {};
  if (fields.value["clientRequestToken"] !== undefined) {
    if (typeof fields.value["clientRequestToken"] !== "string") {
      return err(invalid({ path: "clientRequestToken", message: "expected a non-empty client request token" }));
    }
    result.clientRequestToken = fields.value["clientRequestToken"];
  }
  if (fields.value["readToken"] !== undefined) {
    if (typeof fields.value["readToken"] !== "string") {
      return err(invalid({ path: "readToken", message: "expected a read token from an earlier answer" }));
    }
    result.readToken = fields.value["readToken"];
  }
  return ok(result);
}

/** What a handle may do: the graph's client, whether the app may write to it, and its caller identity. */
type Access = Result<Readonly<{ client: GraphClient; write: boolean; clientId: string }>, ReadFailure>;
type TelemetryContext = Readonly<{ env: StorageEnv; ctx: Pick<ExecutionContext, "waitUntil">; clientId: string }>;

/**
 * A graph, for an app (RFD0015). Its operations answer results, and never throw for what they are
 * given: a handle for a graph id that is not one answers `invalid`, one for a graph the app has no
 * grant for answers `denied`, and one without the write grant answers `denied` from `transact`.
 */
export class Graph extends RpcTarget implements GraphClient {
  readonly #id: string;
  readonly #access: Access;
  readonly #telemetry: TelemetryContext | undefined;

  constructor(id: string, access: Access, telemetry?: TelemetryContext) {
    super();
    this.#id = id;
    this.#access = access;
    this.#telemetry = telemetry;
  }

  get id(): string {
    return this.#id;
  }

  async query(source: string, options?: GraphReadOptions): Promise<Result<QueryAnswer, ReadFailure>> {
    const started = performance.now();
    const access = this.#access;
    const record = (result: Result<QueryAnswer, ReadFailure>): Result<QueryAnswer, ReadFailure> => {
      if (this.#telemetry !== undefined && this.#id !== "") {
        const client = access.ok ? access.value.clientId : this.#telemetry.clientId;
        recordCall(this.#telemetry.env, this.#telemetry.ctx, {
          graph: this.#id,
          client,
          operation: "query",
          outcome: result.ok ? "ok" : outcomeOfFailure(result.error),
          durationMs: performance.now() - started,
          ...(typeof source === "string"
            ? { query: { source, rows: result.ok ? result.value.rows.length : 0, tuples: result.ok ? result.value.metrics.source.tuplesRead : 0 } }
            : {}),
        });
      }
      return result;
    };
    if (!access.ok) return record(access);
    const read = readOptions(options);
    if (!read.ok) return record(read);
    return record(await guarded("read", () => access.value.client.query(source, read.value)));
  }

  async queryMany(sources: readonly string[], options?: GraphReadOptions): Promise<Result<QueryManyAnswer, ReadFailure>> {
    const started = performance.now();
    const access = this.#access;
    const record = (result: Result<QueryManyAnswer, ReadFailure>): Result<QueryManyAnswer, ReadFailure> => {
      if (this.#telemetry !== undefined && this.#id !== "") {
        const client = access.ok ? access.value.clientId : this.#telemetry.clientId;
        recordCall(this.#telemetry.env, this.#telemetry.ctx, {
          graph: this.#id,
          client,
          operation: "query",
          outcome: result.ok ? "ok" : outcomeOfFailure(result.error),
          durationMs: performance.now() - started,
        });
      }
      return result;
    };
    if (!access.ok) return record(access);
    const read = readOptions(options);
    if (!read.ok) return record(read);
    return record(await guarded("read", () => access.value.client.queryMany(sources, read.value)));
  }

  async getSchema(options?: GraphReadOptions): Promise<Result<GraphSchemaObservation, ReadFailure>> {
    const started = performance.now();
    const access = this.#access;
    const record = (result: Result<GraphSchemaObservation, ReadFailure>): Result<GraphSchemaObservation, ReadFailure> => {
      if (this.#telemetry !== undefined && this.#id !== "") {
        const client = access.ok ? access.value.clientId : this.#telemetry.clientId;
        recordCall(this.#telemetry.env, this.#telemetry.ctx, {
          graph: this.#id,
          client,
          operation: "getSchema",
          outcome: result.ok ? "ok" : outcomeOfFailure(result.error),
          durationMs: performance.now() - started,
        });
      }
      return result;
    };
    if (!access.ok) return record(access);
    const read = readOptions(options);
    if (!read.ok) return record(read);
    return record(await guarded("read", () => access.value.client.getSchema(read.value)));
  }

  async transact(facts: readonly FactInput[], options?: GraphWriteOptions): Promise<Result<TransactionReceipt, WriteFailure>> {
    const started = performance.now();
    const access = this.#access;
    const factCount = Array.isArray(facts) ? facts.length : 0;
    const record = (result: Result<TransactionReceipt, WriteFailure>): Result<TransactionReceipt, WriteFailure> => {
      if (this.#telemetry !== undefined && this.#id !== "") {
        const client = access.ok ? access.value.clientId : this.#telemetry.clientId;
        recordCall(this.#telemetry.env, this.#telemetry.ctx, {
          graph: this.#id,
          client,
          operation: "transact",
          outcome: result.ok ? "ok" : outcomeOfFailure(result.error),
          durationMs: performance.now() - started,
          ...(result.ok && !result.value.replayed ? { facts: factCount } : {}),
        });
      }
      return result;
    };
    if (!access.ok) return record(access);
    if (!access.value.write) return record(err(denied(`this app's grant for graph ${this.#id} is read only`)));
    const write = writeOptions(options);
    if (!write.ok) return record(write);
    return record(await guarded("write", () => access.value.client.transact(facts, write.value)));
  }
}

export default class FateDBService extends WorkerEntrypoint<ServiceEnv> {
  // A top-level RPC returning only data has its own execution context. Calls on one long-lived
  // RpcTarget instead share the getGraph invocation's budgets. Every one-shot call is authorized:
  // it is not a caller-supplied capability.
  async query(input: { graphId: string; query: string } & GraphReadOptions): Promise<Result<QueryAnswer, ReadFailure>> {
    const fields = parseOptions(input, ["graphId", "query", "readToken", "consistency", "maxStalenessMs"], "queries");
    if (!fields.ok) return fields;
    const { graphId, query, ...options } = fields.value;
    if (typeof query !== "string") return err(invalid({ path: "query", message: "expected a Datalog query string" }));
    const parsed = parseReadOptionFields(options);
    if (!parsed.ok) return parsed;
    const telemetry: TelemetryContext = { env: this.env, ctx: this.ctx, clientId: this.#clientId() };
    return new Graph(typeof graphId === "string" ? graphId : "", await this.#access(graphId), telemetry).query(query, parsed.value);
  }

  async queryMany(input: { graphId: string; queries: readonly string[] } & GraphReadOptions): Promise<Result<QueryManyAnswer, ReadFailure>> {
    const fields = parseOptions(input, ["graphId", "queries", "readToken", "consistency", "maxStalenessMs"], "batch queries");
    if (!fields.ok) return fields;
    const { graphId, queries, ...options } = fields.value;
    if (!Array.isArray(queries) || !queries.every((q): q is string => typeof q === "string")) {
      return err(invalid({ path: "queries", message: "expected an array of Datalog query strings" }));
    }
    const parsed = parseReadOptionFields(options);
    if (!parsed.ok) return parsed;
    const telemetry: TelemetryContext = { env: this.env, ctx: this.ctx, clientId: this.#clientId() };
    return new Graph(typeof graphId === "string" ? graphId : "", await this.#access(graphId), telemetry).queryMany(queries, parsed.value);
  }

  /** A handle for the graph, whatever it is given: its operations answer why they cannot run. */
  async getGraph(input: { graphId: string }): Promise<Graph> {
    const fields = parseOptions(input, ["graphId"], "graph handles");
    const graphId = fields.ok ? fields.value["graphId"] : undefined;
    const telemetry: TelemetryContext = { env: this.env, ctx: this.ctx, clientId: this.#clientId() };
    return new Graph(typeof graphId === "string" ? graphId : "", fields.ok ? await this.#access(graphId) : fields, telemetry);
  }

  #clientId(): string {
    try {
      return parseIdentity(this.ctx.props).clientId;
    } catch {
      return "unknown";
    }
  }

  /** What this app may do with the graph, by its binding's client id and the instance's grants. Acquiring it creates no data. */
  async #access(input: unknown): Promise<Access> {
    const graphId = parseGraphId(input);
    if (!graphId.ok) return err(invalid(graphId.error));
    let identity: ClientIdentity;
    try {
      identity = parseIdentity(this.ctx.props);
    } catch {
      return err(denied("this app's binding has no client id: bind the instance with props: { clientId }"));
    }
    let permissions: readonly GraphPermission[];
    try {
      permissions = await authorizeGraph(staticAuthorizer(this.env.GRAPH_GRANTS), identity, { graphId: graphId.value });
    } catch (error) {
      if (error instanceof GraphAuthorizationError) return err(denied(`this app has no grant to read graph ${graphId.value}`));
      throw error;
    }
    return ok({ client: bindGraph(this.env, graphId.value), write: permissions.includes("write"), clientId: identity.clientId });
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
      if (url.pathname !== "/mcp") return plain("Not found", 404);
      return (await loadMcp()).handleMcp(request, this.env, this.ctx, (code) => this.#run(clientId, code), VERSION);
    }
    const config = consoleConfig(this.env.CONSOLE);
    if (config === null || url.hostname !== config.hostname) return plain("Not found", 404);
    const viewer = await authenticate(request, config);
    if (isRefusal(viewer)) return plain(viewer.reason, viewer.status);
    if (isCrossSiteWrite(request)) return plain("Cross-site writes are refused", 403);
    if (url.pathname === "/mcp") return (await loadMcp()).handleMcp(request, this.env, this.ctx, (code) => this.#run(config.clientId, code), VERSION);
    const routes = await loadConsole();
    if (url.pathname.startsWith("/api/")) return routes.handleConsoleApi(request, this.env, config, viewer, this.ctx);
    return routes.serveConsole(request);
  }

  /** Runs an agent's code in a Dynamic Worker with no network, whose only binding is the read-only API as `clientId`. */
  async #run(clientId: string, code: string): Promise<RunResult> {
    const started = performance.now();
    const finish = (res: RunResult): RunResult => {
      recordCall(this.env, this.ctx, {
        graph: "_instance",
        client: clientId,
        operation: "execute",
        outcome: res.ok ? "ok" : "failed",
        durationMs: performance.now() - started,
      });
      return res;
    };
    const { normalizeCode, sandboxModule } = await loadMcp();
    const source = sandboxModule(normalizeCode(code));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)));
    const id = `${clientId}:${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const codemodeApi = getCodemodeApiFactory(this.ctx.exports);
    if (codemodeApi === null) return finish({ ok: false, error: "the code did not run: CodemodeApi export is unavailable", logs: [] });
    try {
      const worker = this.env.LOADER.get(id, () => ({
        compatibilityDate: COMPATIBILITY_DATE, mainModule: "run.js", modules: { "run.js": source },
        env: { FATEDB: codemodeApi({ props: { clientId } }) },
        globalOutbound: null,
      }));
      const entry = worker.getEntrypoint();
      if (!isSandboxEntrypoint(entry)) return finish({ ok: false, error: "the code did not run: sandbox entrypoint missing run()", logs: [] });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<RunResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: `the code ran for more than ${RUN_TIMEOUT_MS / 1000} s`, logs: [] }), RUN_TIMEOUT_MS);
      });
      const runPromise = entry.run();
      // Swallow any late rejection if timeout wins Promise.race (specs/mcp-sandbox-timeout-isolation.spock).
      void runPromise.catch(() => undefined);
      try {
        return finish(await Promise.race([runPromise, timeout]));
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return finish({ ok: false, error: `the code did not run: ${error instanceof Error ? error.message : String(error)}`, logs: [] });
    }
  }
}

const RUN_TIMEOUT_MS = 30_000;

type CodemodeApiFactory = (options: { props: { clientId: string } }) => Fetcher;

function isCodemodeApiFactory(value: unknown): value is CodemodeApiFactory {
  return typeof value === "function";
}

function getCodemodeApiFactory(exportsObj: unknown): CodemodeApiFactory | null {
  if (typeof exportsObj !== "object" || exportsObj === null || !("CodemodeApi" in exportsObj)) return null;
  const candidate: unknown = exportsObj.CodemodeApi;
  return isCodemodeApiFactory(candidate) ? candidate : null;
}

function isSandboxEntrypoint(value: unknown): value is { run(): Promise<RunResult> } {
  return typeof value === "object" && value !== null && "run" in value && typeof value.run === "function";
}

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
    const opt = isRecord(options) ? options : {};
    const consistency = opt["consistency"];
    const limit = opt["limit"];
    return forAgents(async () => {
      const started = performance.now();
      const client = this.#client();
      const graph = typeof graphId === "string" ? graphId : "";
      const source = typeof datalog === "string" ? datalog : "";
      try {
        if (typeof graphId !== "string" || typeof datalog !== "string") throw new GraphError(400, "query(datalog) takes a Datalog string");
        if (consistency !== undefined && consistency !== "own-writes" && consistency !== "snapshot") throw new GraphError(400, "consistency is own-writes or snapshot");
        if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10_000)) throw new GraphError(400, "limit is a whole number from 1 to 10,000");
        const answer = await runQuery(this.env, client, graphId, datalog, { ...(consistency === undefined ? {} : { consistency }), ...(limit === undefined ? {} : { limit }) });
        recordCall(this.env, this.ctx, {
          graph: graphId, client, operation: "query", outcome: "ok", durationMs: performance.now() - started,
          query: { source: datalog, rows: answer.rows.length, tuples: answer.metrics.tuplesRead },
        });
        return { ...answer, rows: answer.rows.map(values) };
      } catch (error) {
        if (graph !== "") {
          recordCall(this.env, this.ctx, {
            graph, client, operation: "query", outcome: outcomeOfError(error), durationMs: performance.now() - started,
            ...(source === "" ? {} : { query: { source, rows: 0, tuples: 0 } }),
          });
        }
        throw error;
      }
    });
  }
  schema(graphId: unknown) {
    return forAgents(async () => {
      if (typeof graphId !== "string") throw new GraphError(400, "graph id must be a string");
      const started = performance.now();
      const client = this.#client();
      try {
        const answer = await observedSchema(this.env, client, graphId);
        recordCall(this.env, this.ctx, { graph: graphId, client, operation: "getSchema", outcome: "ok", durationMs: performance.now() - started });
        return answer;
      } catch (error) {
        recordCall(this.env, this.ctx, { graph: graphId, client, operation: "getSchema", outcome: outcomeOfError(error), durationMs: performance.now() - started });
        throw error;
      }
    });
  }
  status(graphId: unknown) {
    return forAgents(async () => {
      if (typeof graphId !== "string") throw new GraphError(400, "graph id must be a string");
      return graphDetail(this.env, this.#client(), graphId);
    });
  }
  entity(graphId: unknown, entity: unknown) {
    return forAgents(async () => {
      if (typeof graphId !== "string") throw new GraphError(400, "graph id must be a string");
      const started = performance.now();
      const client = this.#client();
      try {
        if (typeof entity !== "string") throw new GraphError(400, "entity(id) takes an entity id");
        const described = await describeEntity(this.env, client, graphId, entity);
        recordCall(this.env, this.ctx, { graph: graphId, client, operation: "entity", outcome: "ok", durationMs: performance.now() - started });
        return { ...described, facts: described.facts.map((fact) => ({ field: fact.field, value: toValue(fact.value) })) };
      } catch (error) {
        recordCall(this.env, this.ctx, { graph: graphId, client, operation: "entity", outcome: outcomeOfError(error), durationMs: performance.now() - started });
        throw error;
      }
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
