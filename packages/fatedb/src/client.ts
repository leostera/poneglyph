import { MAX_QUERY_MANY } from "./datalog/ast.js";
import { parseDatalogQuery } from "./datalog/parser.js";
import { parseFactDrafts } from "./domain/fact.js";
import { parseFactValue, toValue, type FactValue, type FactValueInput, type Value } from "./domain/fact-value.js";
import { parseGraphId, type GraphId } from "./domain/graph-id.js";
import { err, isRecord, ok, type Result } from "./domain/result.js";
import { forRead, httpFailure, invalid, unavailable, type Operation, type ReadFailure, type WriteFailure } from "./domain/failure.js";
import { parseClientRequestToken, parseTransactionId, type TransactionId } from "./domain/identifiers.js";
import { parseQueryMetrics, type QueryMetrics } from "./domain/query-metrics.js";
import {
  encodeReadToken, mergeReadTokens, newReadToken, parseConsistency, parseMaxStalenessMs, parseReadToken,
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
  /**
   * Optional maximum manifest age in milliseconds (0–300000) acceptable for stale-while-revalidate
   * reads. Never weakens read-your-writes (`own-writes`), `snapshot`, or `readToken` monotonicity.
   */
  maxStalenessMs?: number;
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

export type QueryManyItem = Readonly<{
  rows: readonly QueryBinding[];
  metrics: QueryMetrics;
}>;

export type QueryManyAnswer = Readonly<{
  answers: readonly QueryManyItem[];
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
  queryMany(sources: readonly string[], options?: QueryOptions): Promise<Result<QueryManyAnswer, ReadFailure>>;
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
    throw new TypeError("FateDB config must be an object");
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
    if (!graphId.ok) throw new TypeError(`FateDB ${graphId.error.path}: ${graphId.error.message}`);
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

  queryMany(sources: readonly string[], options?: QueryOptions): Promise<Result<QueryManyAnswer, ReadFailure>> {
    return this.defaultGraph.queryMany(sources, options);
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

  readBody(options: QueryOptions): Result<Readonly<{ readToken: string; consistency?: Consistency; maxStalenessMs?: number }>, ReadFailure> {
    if (!isRecord(options)) return err(invalid({ path: "options", message: "expected an options object" }));
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) return err(invalid({ path: "options.signal", message: "expected an AbortSignal" }));
    const consistency = parseConsistency(options.consistency, "options.consistency");
    if (!consistency.ok) return err(invalid(consistency.error));
    const staleness = parseMaxStalenessMs(options.maxStalenessMs, "options.maxStalenessMs");
    if (!staleness.ok) return err(invalid(staleness.error));
    const readToken = this.readTokenFor(options);
    if (!readToken.ok) return readToken;
    return ok({
      readToken: readToken.value,
      ...(options.consistency === undefined ? {} : { consistency: consistency.value }),
      ...(staleness.value === undefined ? {} : { maxStalenessMs: staleness.value }),
    });
  }

  readTokenFor(options: Readonly<{ readToken?: string }>): Result<string, ReadFailure> {
    if (options.readToken === undefined) return ok(encodeReadToken(this.token));
    const given = parseReadToken(options.readToken, "options.readToken");
    return given.ok ? ok(options.readToken) : err(invalid(given.error));
  }

  currentWatermark(): number {
    return this.token.watermark;
  }

  /**
   * The answer's token, merged into this client's own unless the call sent another; null if it is
   * not one of this session's. If a call sent `sentWatermark >= this.token.watermark` and the
   * server authoritatively returned a lower watermark (recreated graph), follow the recreated
   * graph instead of pinning the dead watermark forever (specs/client-session-recreate-watermark.spock).
   */
  carry(input: unknown, options: Readonly<{ readToken?: string }>, sentWatermark?: number): ReadToken | null {
    const answer = parseReadToken(input, "readToken");
    if (!answer.ok) return null;
    if (options.readToken === undefined) {
      if (answer.value.session !== this.token.session) return null;
      if (sentWatermark !== undefined && sentWatermark >= this.token.watermark && answer.value.watermark < sentWatermark) {
        this.token = answer.value;
      } else {
        this.token = mergeReadTokens(this.token, answer.value);
      }
    }
    return encodeReadToken(answer.value);
  }
}

/** A query's body as the query route reads it. */
export type QueryRequest = Readonly<{ query: string; readToken: string; consistency?: Consistency; maxStalenessMs?: number }>;
/** A `queryMany` batch body as the route reads it. */
export type QueryManyRequest = Readonly<{ queries: readonly string[]; readToken: string; consistency?: Consistency; maxStalenessMs?: number }>;
/** An answer as storage holds it: rows of fact values, and metrics as the graph served them. */
export type StoredQueryAnswer = Readonly<{
  rows: readonly Readonly<Record<string, FactValue>>[];
  watermark: number;
  consistency: Consistency;
  readToken: string;
  metrics: unknown;
}>;
export type StoredQueryManyAnswer = Readonly<{
  answers: readonly Readonly<{ rows: readonly Readonly<Record<string, FactValue>>[]; metrics: unknown }>[];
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
export type InProcessQueryMany = (graphId: GraphId, request: QueryManyRequest) => Promise<Result<StoredQueryManyAnswer, ReadFailure>>;

class HttpGraphClient implements GraphClient {
  private readonly session = new ReadSession();

  constructor(
    private readonly transport: HttpTransport,
    readonly id: GraphId,
    private readonly inProcess: InProcessQuery | null = null,
    private readonly inProcessMany: InProcessQueryMany | null = null,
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
    if (!txId.ok || typeof replayed !== "boolean") return err(unavailable("write", "FateDB answered with an invalid transaction receipt"));
    const carried = this.session.carry(answer.value["readToken"], options);
    if (carried === null) return err(unavailable("write", "FateDB answered with an invalid read token"));
    return ok({ txId: txId.value, replayed, readToken: carried });
  }

  async getSchema(options: QueryOptions = {}): Promise<Result<GraphSchemaObservation, ReadFailure>> {
    const sentWatermark = this.session.currentWatermark();
    const body = this.session.readBody(options);
    if (!body.ok) return body;
    const answer = await this.transport.post(graphPath(this.id, "schema"), body.value, "read", options.signal);
    if (!answer.ok) return err(forRead(answer.error));
    const schema = parseGraphSchemaObservation(answer.value);
    if (!schema.ok) return err(unavailable("read", "FateDB answered with an invalid graph schema observation"));
    if (this.session.carry(schema.value.readToken, options, sentWatermark) === null) return err(unavailable("read", "FateDB answered with an invalid read token"));
    return ok(schema.value);
  }

  async query(source: string, options: QueryOptions = {}): Promise<Result<QueryAnswer, ReadFailure>> {
    if (typeof source !== "string") return err(invalid({ path: "query", message: "expected a Datalog query string" }));
    const parsedQuery = parseDatalogQuery(source);
    if (!parsedQuery.ok) return err(invalid(parsedQuery.error));
    const sentWatermark = this.session.currentWatermark();
    const body = this.session.readBody(options);
    if (!body.ok) return body;

    const request: QueryRequest = { query: source, ...body.value };
    const result = this.inProcess === null ? await this.queryOverHttp(request, options.signal) : await this.queryInProcess(this.inProcess, request);
    if (!result.ok) return result;
    if (this.session.carry(result.value.readToken, options, sentWatermark) === null) return err(unavailable("read", "FateDB answered with an invalid read token"));
    return result;
  }

  async queryMany(sources: readonly string[], options: QueryOptions = {}): Promise<Result<QueryManyAnswer, ReadFailure>> {
    if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_QUERY_MANY) {
      return err(invalid({ path: "queries", message: `expected an array of 1 to ${MAX_QUERY_MANY} Datalog query strings` }));
    }
    for (let i = 0; i < sources.length; i++) {
      const source: unknown = sources[i];
      if (typeof source !== "string") return err(invalid({ path: `queries[${i}]`, message: "expected a Datalog query string" }));
      const parsed = parseDatalogQuery(source);
      if (!parsed.ok) return err(invalid({ path: `queries[${i}].${parsed.error.path}`, message: parsed.error.message }));
    }
    const sentWatermark = this.session.currentWatermark();
    const body = this.session.readBody(options);
    if (!body.ok) return body;

    const request: QueryManyRequest = { queries: sources, ...body.value };
    const result = this.inProcessMany === null ? await this.queryManyOverHttp(request, options.signal) : await this.queryManyInProcess(this.inProcessMany, request);
    if (!result.ok) return result;
    if (this.session.carry(result.value.readToken, options, sentWatermark) === null) return err(unavailable("read", "FateDB answered with an invalid read token"));
    return result;
  }

  private async queryManyOverHttp(request: QueryManyRequest, signal: AbortSignal | undefined): Promise<Result<QueryManyAnswer, ReadFailure>> {
    const answer = await this.transport.post(graphPath(this.id, "query-many"), request, "read", signal);
    if (!answer.ok) return err(forRead(answer.error));
    const result = parseQueryManyAnswer(answer.value, request.queries.length);
    if (!result.ok) return err(unavailable("read", `FateDB answered with an invalid queryMany answer: ${result.error}`));
    return result;
  }

  private async queryManyInProcess(run: InProcessQueryMany, request: QueryManyRequest): Promise<Result<QueryManyAnswer, ReadFailure>> {
    const answer = await run(this.id, request);
    if (!answer.ok) return answer;
    if (answer.value.answers.length !== request.queries.length) {
      return err(unavailable("read", `FateDB answered with an invalid queryMany answer: expected ${request.queries.length} answers, got ${answer.value.answers.length}`));
    }
    const metrics = parseQueryMetrics(answer.value.metrics);
    if (!metrics.ok) return err(unavailable("read", `FateDB answered with an invalid queryMany answer: its metrics (${metrics.error.path})`));
    const readToken = parseReadToken(answer.value.readToken);
    if (!readToken.ok) return err(unavailable("read", "FateDB answered with an invalid queryMany answer: its read token"));
    const items: QueryManyItem[] = [];
    for (let i = 0; i < answer.value.answers.length; i++) {
      const item = answer.value.answers[i];
      if (item === undefined) return err(unavailable("read", `FateDB answered with an invalid queryMany answer: answers[${i}]`));
      const itemMetrics = parseQueryMetrics(item.metrics);
      if (!itemMetrics.ok) return err(unavailable("read", `FateDB answered with an invalid queryMany answer: answers[${i}].metrics`));
      items.push({ rows: item.rows.map(valuesOf), metrics: itemMetrics.value });
    }
    const { watermark, consistency } = answer.value;
    return ok({ answers: items, watermark, consistency, readToken: encodeReadToken(readToken.value), metrics: metrics.value });
  }

  private async queryOverHttp(request: QueryRequest, signal: AbortSignal | undefined): Promise<Result<QueryAnswer, ReadFailure>> {
    const answer = await this.transport.post(graphPath(this.id, "query"), request, "read", signal);
    if (!answer.ok) return err(forRead(answer.error));
    const result = parseQueryAnswer(answer.value);
    if (!result.ok) return err(unavailable("read", `FateDB answered with an invalid query answer: ${result.error}`));
    return result;
  }

  /** Storage's answer, from this Worker: its rows are storage's own, so they are only turned into JavaScript values. */
  private async queryInProcess(run: InProcessQuery, request: QueryRequest): Promise<Result<QueryAnswer, ReadFailure>> {
    const answer = await run(this.id, request);
    if (!answer.ok) return answer;
    const metrics = parseQueryMetrics(answer.value.metrics);
    if (!metrics.ok) return err(unavailable("read", `FateDB answered with an invalid query answer: its metrics (${metrics.error.path})`));
    const readToken = parseReadToken(answer.value.readToken);
    if (!readToken.ok) return err(unavailable("read", "FateDB answered with an invalid query answer: its read token"));
    const { watermark, consistency } = answer.value;
    return ok({ rows: answer.value.rows.map(valuesOf), watermark, consistency, readToken: encodeReadToken(readToken.value), metrics: metrics.value });
  }
}

/**
 * A graph client for the instance's own Worker: queries run in process (`inProcess`), and its other
 * operations over the graph routes `fetch` answers, with one read token for all of them.
 */
export function createInProcessGraph(config: Readonly<{
  graphId: GraphId;
  fetch: FetchFunction;
  inProcess: InProcessQuery;
  inProcessMany?: InProcessQueryMany;
}>): GraphClient {
  return new HttpGraphClient(
    new HttpTransport({ url: "https://fatedb.internal", fetch: config.fetch }),
    config.graphId,
    config.inProcess,
    config.inProcessMany ?? null,
  );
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
      throw new TypeError("FateDB requires a fetch implementation");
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
      return err(unavailable(operation, `FateDB could not be reached (${cause instanceof Error ? cause.name : "fetch failed"})`));
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (!response.ok) {
      const message = isRecord(value) && typeof value["error"] === "string" ? value["error"] : `FateDB answered HTTP ${response.status}`;
      return err(httpFailure(operation, response.status, message, response.headers.get("retry-after")));
    }
    if (!isRecord(value)) return err(unavailable(operation, "FateDB answered with something that is not a JSON object"));
    return ok(value);
  }
}

function graphPath(graphId: GraphId, action: "transactions" | "query" | "query-many" | "schema"): string {
  return `/v1/graphs/${encodeURIComponent(graphId)}/${action}`;
}

function parseBaseUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input instanceof URL ? input.href : input);
  } catch {
    throw new TypeError("FateDB config.url must be an absolute HTTP or HTTPS URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("FateDB config.url must use HTTP or HTTPS");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new TypeError("FateDB config.url cannot contain credentials, a query, or a fragment");
  }
  return url;
}

function parseHeaders(input: HeadersInit | undefined): Headers {
  try {
    return new Headers(input);
  } catch (cause) {
    throw new TypeError("FateDB config.headers must contain valid HTTP headers", { cause });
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

function parseQueryManyAnswer(input: Record<string, unknown>, expectedCount: number): Result<QueryManyAnswer, string> {
  const watermark = input["watermark"];
  if (typeof watermark !== "number" || !Number.isSafeInteger(watermark) || watermark < 0) return err("its watermark");
  const consistency = parseConsistency(input["consistency"]);
  if (!consistency.ok || input["consistency"] === undefined) return err("its consistency");
  const parsedToken = parseReadToken(input["readToken"]);
  if (!parsedToken.ok) return err("its read token");
  const rawAnswers = input["answers"];
  if (!Array.isArray(rawAnswers) || rawAnswers.length !== expectedCount) return err("its answers");
  const metrics = parseQueryMetrics(input["metrics"]);
  if (!metrics.ok) return err(`its metrics (${metrics.error.path})`);
  const items: QueryManyItem[] = [];
  for (let i = 0; i < rawAnswers.length; i++) {
    const rawItem: unknown = rawAnswers[i];
    if (!isRecord(rawItem) || !Array.isArray(rawItem["rows"])) return err(`answers[${i}]`);
    const itemMetrics = parseQueryMetrics(rawItem["metrics"]);
    if (!itemMetrics.ok) return err(`answers[${i}].metrics (${itemMetrics.error.path})`);
    const bindings: QueryBinding[] = [];
    for (let r = 0; r < rawItem["rows"].length; r++) {
      const binding = parseQueryBinding(rawItem["rows"][r]);
      if (binding === null) return err(`answers[${i}].rows[${r}]`);
      bindings.push(binding);
    }
    items.push({ rows: bindings, metrics: itemMetrics.value });
  }
  return ok({ answers: items, watermark, consistency: consistency.value, readToken: encodeReadToken(parsedToken.value), metrics: metrics.value });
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
