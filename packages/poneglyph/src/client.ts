import { parseDatalogQuery } from "./datalog/parser.js";
import { parseFactDrafts } from "./domain/fact.js";
import { parseFactValue, toValue, type FactValue, type FactValueInput, type Value } from "./domain/fact-value.js";
import { parseGraphId, type GraphId } from "./domain/graph-id.js";
import { err, isRecord, ok, type Result } from "./domain/result.js";
import { forRead, httpFailure, invalid, unavailable, type Operation, type ReadFailure, type WriteFailure } from "./domain/failure.js";
import { parseClientRequestToken, parseTransactionId, type TransactionId } from "./domain/identifiers.js";
import { parseQueryMetrics, type QueryMetrics } from "./domain/query-metrics.js";
import {
  encodeReadToken, mergeReadTokens, newReadToken, parseConsistency, parseReadToken,
  type Consistency, type ReadToken, type ReadTokenState,
} from "./domain/read-token.js";
import { parseGraphSchemaObservation, type GraphSchemaObservation } from "./domain/schema-observation.js";
export type { QueryMetrics, ReadCosts } from "./domain/query-metrics.js";
export type { Consistency, ReadToken } from "./domain/read-token.js";
export type { GraphSchemaObservation, ObservedField, ObservedValueTag } from "./domain/schema-observation.js";
export type { ReadFailure, WriteFailure } from "./domain/failure.js";
export type { ParseError, ParseResult, Result } from "./domain/result.js";

export type FetchFunction = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type DatabaseConfig = Readonly<{
  url: string | URL;
  graphId?: string;
  headers?: HeadersInit;
  fetch?: FetchFunction;
}>;

export type GraphDefinition = Readonly<{ id: string }>;

/** A fact to write. Its value may hold the JavaScript values queries return, such as a bigint or a Date. */
export type FactInput = Readonly<{
  source: string;
  entity: string;
  field: string;
  value: FactValueInput;
  retraction?: boolean;
}>;

/**
 * A graph client reads its own writes: it carries a read token from every answer to its next call.
 * `readToken` sends another one for this call instead, such as one from another process, and
 * leaves the client's own as it was.
 */
export type TransactionOptions = Readonly<{
  clientRequestToken?: string;
  readToken?: string;
  signal?: AbortSignal;
}>;

export type QueryOptions = Readonly<{
  consistency?: Consistency;
  readToken?: string;
  signal?: AbortSignal;
}>;

/** `replayed`: a retry with the same client request token, answered from the first write. */
export type TransactionReceipt = Readonly<{ txId: TransactionId; replayed: boolean; readToken: ReadToken }>;

/** A query's row: each variable's value, as JavaScript holds it (`Value`). */
export type QueryBinding = Readonly<Record<string, Value>>;

export type QueryAnswer = Readonly<{
  rows: readonly QueryBinding[];
  /** Every write in an epoch at or below this one is reflected, with the caller's own writes above it. */
  watermark: number;
  consistency: Consistency;
  readToken: ReadToken;
  metrics: QueryMetrics;
}>;

/**
 * A graph's operations (RFD0015). Each answers a Result, a plain object that crosses Workers RPC
 * as it is, and never throws for what it is given: a failure's kind says what to do about it.
 */
export interface GraphClient {
  readonly id: string;
  transact(facts: readonly FactInput[], options?: TransactionOptions): Promise<Result<TransactionReceipt, WriteFailure>>;
  query(source: string, options?: QueryOptions): Promise<Result<QueryAnswer, ReadFailure>>;
  getSchema(options?: QueryOptions): Promise<Result<GraphSchemaObservation, ReadFailure>>;
}

export interface DatabaseClient {
  defineGraph(definition: GraphDefinition): GraphClient;
}

export interface DatabaseWithDefaultGraph extends DatabaseClient, GraphClient {}

/**
 * A client of an instance's HTTP routes. It throws a TypeError for a config that cannot be right,
 * such as a URL that is not one or a graph id that is not one; its graphs' operations answer results.
 */
export function createDatabase(config: DatabaseConfig & { graphId: string }): DatabaseWithDefaultGraph;
export function createDatabase(config: DatabaseConfig & { graphId?: undefined }): DatabaseClient;
export function createDatabase(config: DatabaseConfig): DatabaseClient | DatabaseWithDefaultGraph {
  if (typeof config !== "object" || config === null) {
    throw new TypeError("Poneglyph config must be an object");
  }
  const transport = new HttpTransport(config);
  const database = new Database(transport);

  if (config.graphId === undefined) return database;

  const graph = database.defineGraph({ id: config.graphId });
  return new DatabaseWithGraph(transport, graph);
}

class Database implements DatabaseClient {
  constructor(private readonly transport: HttpTransport) {}

  defineGraph(definition: GraphDefinition): GraphClient {
    const graphId = parseGraphId(definition?.id, "graph.id");
    if (!graphId.ok) throw new TypeError(`Poneglyph ${graphId.error.path}: ${graphId.error.message}`);
    return new HttpGraphClient(this.transport, graphId.value);
  }
}

class DatabaseWithGraph extends Database implements DatabaseWithDefaultGraph {
  constructor(transport: HttpTransport, private readonly defaultGraph: GraphClient) {
    super(transport);
    this.id = defaultGraph.id;
  }

  readonly id: string;

  transact(facts: readonly FactInput[], options?: TransactionOptions): Promise<Result<TransactionReceipt, WriteFailure>> {
    return this.defaultGraph.transact(facts, options);
  }

  query(source: string, options?: QueryOptions): Promise<Result<QueryAnswer, ReadFailure>> {
    return this.defaultGraph.query(source, options);
  }

  getSchema(options?: QueryOptions): Promise<Result<GraphSchemaObservation, ReadFailure>> {
    return this.defaultGraph.getSchema(options);
  }
}

/**
 * What a graph client has seen: the read token it sends with every call, merged with every answer's.
 * A call that sends another token reads with that one, and leaves the client's own as it was.
 */
class ReadSession {
  private token: ReadTokenState = newReadToken();

  readBody(options: QueryOptions): Result<Readonly<{ readToken: string; consistency?: Consistency }>, ReadFailure> {
    if (!isRecord(options)) return err(invalid({ path: "options", message: "expected an options object" }));
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) return err(invalid({ path: "options.signal", message: "expected an AbortSignal" }));
    const consistency = parseConsistency(options.consistency, "options.consistency");
    if (!consistency.ok) return err(invalid(consistency.error));
    const readToken = this.readTokenFor(options);
    if (!readToken.ok) return readToken;
    return ok({ readToken: readToken.value, ...(options.consistency === undefined ? {} : { consistency: consistency.value }) });
  }

  readTokenFor(options: Readonly<{ readToken?: string }>): Result<string, ReadFailure> {
    if (options.readToken === undefined) return ok(encodeReadToken(this.token));
    const given = parseReadToken(options.readToken, "options.readToken");
    return given.ok ? ok(options.readToken) : err(invalid(given.error));
  }

  /** The answer's token, merged into this client's own unless the call sent another; null if it is not one of this session's. */
  carry(input: unknown, options: Readonly<{ readToken?: string }>): ReadToken | null {
    const answer = parseReadToken(input, "readToken");
    if (!answer.ok) return null;
    if (options.readToken === undefined) {
      if (answer.value.session !== this.token.session) return null;
      this.token = mergeReadTokens(this.token, answer.value);
    }
    return encodeReadToken(answer.value);
  }
}

/** A query's body as the query route reads it. */
export type QueryRequest = Readonly<{ query: string; readToken: string; consistency?: Consistency }>;
/** An answer as storage holds it: rows of fact values, and metrics as the graph served them. */
export type StoredQueryAnswer = Readonly<{
  rows: readonly Readonly<Record<string, FactValue>>[];
  watermark: number;
  consistency: Consistency;
  readToken: string;
  metrics: unknown;
}>;
/**
 * Runs a query in the instance's own Worker, without encoding it and its answer as JSON: what the
 * query route would answer, or the failure its status would mean.
 */
export type InProcessQuery = (graphId: GraphId, request: QueryRequest) => Promise<Result<StoredQueryAnswer, ReadFailure>>;

class HttpGraphClient implements GraphClient {
  private readonly session = new ReadSession();

  constructor(
    private readonly transport: HttpTransport,
    readonly id: GraphId,
    private readonly inProcess: InProcessQuery | null = null,
  ) {}

  async transact(facts: readonly FactInput[], options: TransactionOptions = {}): Promise<Result<TransactionReceipt, WriteFailure>> {
    const drafts = parseFactDrafts(facts);
    if (!drafts.ok) return err(invalid(drafts.error));
    if (!isRecord(options)) return err(invalid({ path: "options", message: "expected an options object" }));
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) return err(invalid({ path: "options.signal", message: "expected an AbortSignal" }));
    const token = options.clientRequestToken === undefined ? undefined : parseClientRequestToken(options.clientRequestToken, "options.clientRequestToken");
    if (token !== undefined && !token.ok) return err(invalid(token.error));
    const readToken = this.session.readTokenFor(options);
    if (!readToken.ok) return readToken;

    const body = { facts: drafts.value, readToken: readToken.value, ...(token === undefined ? {} : { clientRequestToken: token.value }) };
    const answer = await this.transport.post(graphPath(this.id, "transactions"), body, "write", options.signal);
    if (!answer.ok) return answer;
    const txId = parseTransactionId(answer.value["txId"], "receipt.txId");
    const replayed = answer.value["replayed"];
    if (!txId.ok || typeof replayed !== "boolean") return err(unavailable("write", "Poneglyph answered with an invalid transaction receipt"));
    const carried = this.session.carry(answer.value["readToken"], options);
    if (carried === null) return err(unavailable("write", "Poneglyph answered with an invalid read token"));
    return ok({ txId: txId.value, replayed, readToken: carried });
  }

  async getSchema(options: QueryOptions = {}): Promise<Result<GraphSchemaObservation, ReadFailure>> {
    const body = this.session.readBody(options);
    if (!body.ok) return body;
    const answer = await this.transport.post(graphPath(this.id, "schema"), body.value, "read", options.signal);
    if (!answer.ok) return err(forRead(answer.error));
    const schema = parseGraphSchemaObservation(answer.value);
    if (!schema.ok) return err(unavailable("read", "Poneglyph answered with an invalid graph schema observation"));
    if (this.session.carry(schema.value.readToken, options) === null) return err(unavailable("read", "Poneglyph answered with an invalid read token"));
    return ok(schema.value);
  }

  async query(source: string, options: QueryOptions = {}): Promise<Result<QueryAnswer, ReadFailure>> {
    if (typeof source !== "string") return err(invalid({ path: "query", message: "expected a Datalog query string" }));
    const parsedQuery = parseDatalogQuery(source);
    if (!parsedQuery.ok) return err(invalid(parsedQuery.error));
    const body = this.session.readBody(options);
    if (!body.ok) return body;

    const request: QueryRequest = { query: source, ...body.value };
    const result = this.inProcess === null ? await this.queryOverHttp(request, options.signal) : await this.queryInProcess(this.inProcess, request);
    if (!result.ok) return result;
    if (this.session.carry(result.value.readToken, options) === null) return err(unavailable("read", "Poneglyph answered with an invalid read token"));
    return result;
  }

  private async queryOverHttp(request: QueryRequest, signal: AbortSignal | undefined): Promise<Result<QueryAnswer, ReadFailure>> {
    const answer = await this.transport.post(graphPath(this.id, "query"), request, "read", signal);
    if (!answer.ok) return err(forRead(answer.error));
    const result = parseQueryAnswer(answer.value);
    if (!result.ok) return err(unavailable("read", `Poneglyph answered with an invalid query answer: ${result.error}`));
    return result;
  }

  /** Storage's answer, from this Worker: its rows are storage's own, so they are only turned into JavaScript values. */
  private async queryInProcess(run: InProcessQuery, request: QueryRequest): Promise<Result<QueryAnswer, ReadFailure>> {
    const answer = await run(this.id, request);
    if (!answer.ok) return answer;
    const metrics = parseQueryMetrics(answer.value.metrics);
    if (!metrics.ok) return err(unavailable("read", `Poneglyph answered with an invalid query answer: its metrics (${metrics.error.path})`));
    const readToken = parseReadToken(answer.value.readToken);
    if (!readToken.ok) return err(unavailable("read", "Poneglyph answered with an invalid query answer: its read token"));
    const { watermark, consistency } = answer.value;
    return ok({ rows: answer.value.rows.map(valuesOf), watermark, consistency, readToken: encodeReadToken(readToken.value), metrics: metrics.value });
  }
}

/**
 * A graph client for the instance's own Worker: queries run in process (`inProcess`), and its other
 * operations over the graph routes `fetch` answers, with one read token for all of them.
 */
export function createInProcessGraph(config: Readonly<{ graphId: GraphId; fetch: FetchFunction; inProcess: InProcessQuery }>): GraphClient {
  return new HttpGraphClient(new HttpTransport({ url: "https://poneglyph.internal", fetch: config.fetch }), config.graphId, config.inProcess);
}

class HttpTransport {
  private readonly origin: string;
  private readonly pathPrefix: string;
  private readonly headers: Headers;
  private readonly fetcher: FetchFunction;

  constructor(config: DatabaseConfig) {
    const baseUrl = parseBaseUrl(config.url);
    this.origin = baseUrl.origin;
    this.pathPrefix = baseUrl.pathname.replace(/\/+$/, "");
    this.headers = parseHeaders(config.headers);
    const fetcher = config.fetch ?? globalThis.fetch;
    if (typeof fetcher !== "function") {
      throw new TypeError("Poneglyph requires a fetch implementation");
    }
    this.fetcher = fetcher;
  }

  /** POSTs a JSON body, and answers the response's JSON object, or the failure its status means. */
  async post(path: string, body: unknown, operation: Operation, signal?: AbortSignal): Promise<Result<Record<string, unknown>, WriteFailure>> {
    const headers = new Headers(this.headers);
    headers.set("content-type", "application/json");
    const init: RequestInit = { method: "POST", headers, body: JSON.stringify(body) };
    if (signal !== undefined) init.signal = signal;

    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(`${this.origin}${this.pathPrefix}${path}`, init);
      text = await response.text();
    } catch (cause) {
      return err(unavailable(operation, `Poneglyph could not be reached (${cause instanceof Error ? cause.name : "fetch failed"})`));
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (!response.ok) {
      const message = isRecord(value) && typeof value["error"] === "string" ? value["error"] : `Poneglyph answered HTTP ${response.status}`;
      return err(httpFailure(operation, response.status, message, response.headers.get("retry-after")));
    }
    if (!isRecord(value)) return err(unavailable(operation, "Poneglyph answered with something that is not a JSON object"));
    return ok(value);
  }
}

function graphPath(graphId: GraphId, action: "transactions" | "query" | "schema"): string {
  return `/v1/graphs/${encodeURIComponent(graphId)}/${action}`;
}

function parseBaseUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input instanceof URL ? input.href : input);
  } catch {
    throw new TypeError("Poneglyph config.url must be an absolute HTTP or HTTPS URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("Poneglyph config.url must use HTTP or HTTPS");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new TypeError("Poneglyph config.url cannot contain credentials, a query, or a fragment");
  }
  return url;
}

function parseHeaders(input: HeadersInit | undefined): Headers {
  try {
    return new Headers(input);
  } catch (cause) {
    throw new TypeError("Poneglyph config.headers must contain valid HTTP headers", { cause });
  }
}

/** A query answer as the instance sends it, or what is wrong with it. */
function parseQueryAnswer(input: Record<string, unknown>): Result<QueryAnswer, string> {
  const watermark = input["watermark"];
  if (typeof watermark !== "number" || !Number.isSafeInteger(watermark) || watermark < 0) return err("its watermark");
  const consistency = parseConsistency(input["consistency"]);
  if (!consistency.ok || input["consistency"] === undefined) return err("its consistency");
  const parsedToken = parseReadToken(input["readToken"]);
  if (!parsedToken.ok) return err("its read token");
  const rows = input["rows"];
  if (!Array.isArray(rows)) return err("its rows");
  const metrics = parseQueryMetrics(input["metrics"]);
  if (!metrics.ok) return err(`its metrics (${metrics.error.path})`);
  const bindings: QueryBinding[] = [];
  for (const [index, row] of rows.entries()) {
    const binding = parseQueryBinding(row);
    if (binding === null) return err(`row ${index}`);
    bindings.push(binding);
  }
  return ok({ rows: bindings, watermark, consistency: consistency.value, readToken: encodeReadToken(parsedToken.value), metrics: metrics.value });
}

/** A row of storage's own fact values, as JavaScript values. Its keys are variables, which start with a capital letter. */
function valuesOf(row: Readonly<Record<string, FactValue>>): QueryBinding {
  const binding: Record<string, Value> = {};
  for (const variable in row) {
    const value = row[variable];
    if (value !== undefined) binding[variable] = toValue(value);
  }
  return binding;
}

/** A row's bindings as JavaScript values, as plain objects, so an answer crosses RPC as it is; null if it is not a row. */
function parseQueryBinding(input: unknown): QueryBinding | null {
  if (!isRecord(input)) return null;
  const binding: [string, Value][] = [];
  for (const [variable, value] of Object.entries(input)) {
    const parsedValue = parseFactValue(value, variable);
    if (!parsedValue.ok) return null;
    binding.push([variable, toValue(parsedValue.value)]);
  }
  // fromEntries defines each variable as its own property, whatever its name.
  return Object.fromEntries(binding);
}
