import { parseDatalogQuery } from "./datalog/parser.js";
import { parseFactDrafts } from "./domain/fact.js";
import { parseFactValue, toValue, type FactValueInput, type Value } from "./domain/fact-value.js";
import { parseGraphId, type GraphId } from "./domain/graph-id.js";
import { isRecord, type ParseError } from "./domain/result.js";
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

export type QueryResult = Readonly<{
  rows: readonly QueryBinding[];
  /** Every write in an epoch at or below this one is reflected, with the caller's own writes above it. */
  watermark: number;
  consistency: Consistency;
  readToken: ReadToken;
  metrics: QueryMetrics;
}>;

export interface GraphClient {
  readonly id: GraphId;
  transact(facts: readonly FactInput[], options?: TransactionOptions): Promise<TransactionReceipt>;
  query(source: string, options?: QueryOptions): Promise<QueryResult>;
  getSchema(options?: QueryOptions): Promise<GraphSchemaObservation>;
}

export interface DatabaseClient {
  defineGraph(definition: GraphDefinition): GraphClient;
}

export interface DatabaseWithDefaultGraph extends DatabaseClient, GraphClient {}

export class PoneglyphInputError extends TypeError {
  readonly path?: string;
  readonly offset?: number;

  constructor(message: string, parseError?: ParseError) {
    super(message);
    this.name = "PoneglyphInputError";
    if (parseError !== undefined) {
      this.path = parseError.path;
      if (parseError.offset !== undefined) this.offset = parseError.offset;
    }
  }
}

export class PoneglyphNetworkError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "PoneglyphNetworkError";
  }
}

export class PoneglyphRequestError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfter?: string;

  constructor(input: Readonly<{
    status: number;
    message: string;
    retryable: boolean;
    retryAfter?: string;
  }>) {
    super(input.message);
    this.name = "PoneglyphRequestError";
    this.status = input.status;
    this.retryable = input.retryable;
    if (input.retryAfter !== undefined) this.retryAfter = input.retryAfter;
  }
}

export class PoneglyphProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoneglyphProtocolError";
  }
}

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
    if (!graphId.ok) throw new PoneglyphInputError(graphId.error.message, graphId.error);
    return new HttpGraphClient(this.transport, graphId.value);
  }
}

class DatabaseWithGraph extends Database implements DatabaseWithDefaultGraph {
  constructor(transport: HttpTransport, private readonly defaultGraph: GraphClient) {
    super(transport);
    this.id = defaultGraph.id;
  }

  readonly id: GraphId;

  transact(facts: readonly FactInput[], options?: TransactionOptions): Promise<TransactionReceipt> {
    return this.defaultGraph.transact(facts, options);
  }

  query(source: string, options?: QueryOptions): Promise<QueryResult> {
    return this.defaultGraph.query(source, options);
  }

  getSchema(options?: QueryOptions): Promise<GraphSchemaObservation> {
    return this.defaultGraph.getSchema(options);
  }
}

class HttpGraphClient implements GraphClient {
  /** What this client has seen: sent with every call, and merged with every answer's token. */
  private token: ReadTokenState = newReadToken();

  constructor(
    private readonly transport: HttpTransport,
    readonly id: GraphId,
  ) {}

  async transact(facts: readonly FactInput[], options: TransactionOptions = {}): Promise<TransactionReceipt> {
    const drafts = parseFactDrafts(facts);
    if (!drafts.ok) throw new PoneglyphInputError(drafts.error.message, drafts.error);

    const token = options.clientRequestToken === undefined
      ? undefined
      : parseClientRequestToken(options.clientRequestToken);
    if (token !== undefined && !token.ok) throw new PoneglyphInputError(token.error.message, token.error);

    const body = {
      facts: drafts.value,
      readToken: this.readTokenFor(options),
      ...(token === undefined ? {} : { clientRequestToken: token.value }),
    };
    const response = await this.transport.post(graphPath(this.id, "transactions"), body, options.signal);
    const txId = parseTransactionId(response["txId"], "receipt.txId");
    if (!txId.ok || typeof response["replayed"] !== "boolean") {
      throw new PoneglyphProtocolError("Poneglyph Worker returned an invalid transaction receipt");
    }
    return Object.freeze({ txId: txId.value, replayed: response["replayed"], readToken: this.carry(response["readToken"], options) });
  }

  async getSchema(options: QueryOptions = {}): Promise<GraphSchemaObservation> {
    const response = await this.transport.post(graphPath(this.id, "schema"), this.readBody(options), options.signal);
    const schema = parseGraphSchemaObservation(response);
    if (!schema.ok) throw new PoneglyphProtocolError("Poneglyph Worker returned an invalid graph schema observation");
    this.carry(schema.value.readToken, options);
    return schema.value;
  }

  async query(source: string, options: QueryOptions = {}): Promise<QueryResult> {
    if (typeof source !== "string") throw new PoneglyphInputError("query must be a Datalog string");
    const parsedQuery = parseDatalogQuery(source);
    if (!parsedQuery.ok) throw new PoneglyphInputError(parsedQuery.error.message, parsedQuery.error);

    const response = await this.transport.post(graphPath(this.id, "query"), { query: source, ...this.readBody(options) }, options.signal);
    const result = parseQueryResult(response);
    this.carry(result.readToken, options);
    return result;
  }

  private readBody(options: QueryOptions): Readonly<{ readToken: string; consistency?: Consistency }> {
    const consistency = parseConsistency(options.consistency, "options.consistency");
    if (!consistency.ok) throw new PoneglyphInputError(consistency.error.message, consistency.error);
    return { readToken: this.readTokenFor(options), ...(options.consistency === undefined ? {} : { consistency: consistency.value }) };
  }

  private readTokenFor(options: Readonly<{ readToken?: string }>): string {
    if (options.readToken === undefined) return encodeReadToken(this.token);
    const given = parseReadToken(options.readToken, "options.readToken");
    if (!given.ok) throw new PoneglyphInputError(given.error.message, given.error);
    return options.readToken;
  }

  /** The answer's token; merged into this client's own unless the call sent another. */
  private carry(input: unknown, options: Readonly<{ readToken?: string }>): ReadToken {
    const answer = parseReadToken(input, "readToken");
    if (!answer.ok) throw new PoneglyphProtocolError("Poneglyph Worker returned an invalid read token");
    if (options.readToken === undefined) {
      if (answer.value.session !== this.token.session) throw new PoneglyphProtocolError("Poneglyph Worker returned a read token of another session");
      this.token = mergeReadTokens(this.token, answer.value);
    }
    return input as ReadToken;
  }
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

  async post(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const headers = new Headers(this.headers);
    headers.set("content-type", "application/json");
    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    };
    if (signal !== undefined) init.signal = signal;

    let response: Response;
    try {
      response = await this.fetcher(`${this.origin}${this.pathPrefix}${path}`, init);
    } catch (cause) {
      throw new PoneglyphNetworkError("Poneglyph request could not reach the Worker", cause);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw new PoneglyphNetworkError("Poneglyph response could not be read", cause);
    }
    let bodyValue: unknown;
    try {
      bodyValue = JSON.parse(text) as unknown;
    } catch {
      if (response.ok) throw new PoneglyphProtocolError("Poneglyph Worker returned invalid JSON");
      bodyValue = { error: text.slice(0, 512) };
    }

    if (!response.ok) {
      const message = isRecord(bodyValue) && typeof bodyValue["error"] === "string"
        ? bodyValue["error"]
        : `Poneglyph request failed with HTTP ${response.status}`;
      const retryAfter = response.headers.get("retry-after") ?? undefined;
      throw new PoneglyphRequestError({
        status: response.status,
        message,
        retryable: isRecord(bodyValue) && typeof bodyValue["retryable"] === "boolean"
          ? bodyValue["retryable"]
          : isRetryableStatus(response.status),
        ...(retryAfter === undefined ? {} : { retryAfter }),
      });
    }

    if (!isRecord(bodyValue)) throw new PoneglyphProtocolError("Poneglyph Worker returned a non-object response");
    return bodyValue;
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

function parseQueryResult(input: Record<string, unknown>): QueryResult {
  const watermark = input["watermark"];
  if (typeof watermark !== "number" || !Number.isSafeInteger(watermark) || watermark < 0) {
    throw new PoneglyphProtocolError("Poneglyph Worker returned an invalid query watermark");
  }
  const consistency = parseConsistency(input["consistency"]);
  if (!consistency.ok || input["consistency"] === undefined) throw new PoneglyphProtocolError("Poneglyph Worker returned an invalid query consistency");
  const readToken = input["readToken"];
  if (!parseReadToken(readToken).ok) throw new PoneglyphProtocolError("Poneglyph Worker returned an invalid read token");
  const rows = input["rows"];
  if (!Array.isArray(rows)) throw new PoneglyphProtocolError("Poneglyph Worker returned invalid query rows");
  const metrics = parseQueryMetrics(input["metrics"]);
  if (!metrics.ok) throw new PoneglyphProtocolError(`Poneglyph Worker returned invalid query metrics (${metrics.error.path})`);
  return Object.freeze({
    rows: Object.freeze(rows.map((row, index) => parseQueryBinding(row, index))),
    watermark,
    consistency: consistency.value,
    readToken: readToken as ReadToken,
    metrics: metrics.value,
  });
}

function parseQueryBinding(input: unknown, index: number): QueryBinding {
  if (!isRecord(input)) throw new PoneglyphProtocolError(`Poneglyph query row ${index} is not an object`);
  const binding: Record<string, Value> = Object.create(null) as Record<string, Value>;
  for (const [variable, value] of Object.entries(input)) {
    const parsedValue = parseFactValue(value, `rows[${index}].${variable}`);
    if (!parsedValue.ok) {
      throw new PoneglyphProtocolError(`Poneglyph query row ${index} contains an invalid binding for ${variable}`);
    }
    binding[variable] = toValue(parsedValue.value);
  }
  return Object.freeze(binding);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 423 || status === 429 || status >= 500;
}
