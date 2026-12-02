import { describe, expect, it } from "vitest";
import {
  createDatabase,
  type FactInput,
  type FetchFunction,
  type Result,
} from "../src/client.js";
import { encodeReadToken, newReadToken, parseReadToken, type ReadTokenState } from "../src/domain/read-token.js";

type RecordedRequest = Readonly<{ url: string; init: RequestInit; body: Record<string, unknown> }>;

const facts: readonly FactInput[] = [
  {
    source: "agent:release-assistant",
    entity: "app:service:auth-api",
    field: "app:service:blocked-by",
    value: { type: "reference", value: "app:task:rotate-key" },
  },
  {
    source: "agent:release-assistant",
    entity: "app:task:rotate-key",
    field: "app:task:status",
    value: { type: "text", value: "open" },
  },
];

const metrics = {
  totalMs: 9, manifestMs: 1, tailMs: 2, evaluationMs: 5, waitedMs: 0, restarts: 0, tailTxs: 1,
  source: { scans: 2, tuplesRead: 5, segmentsTouched: 1, blocksRead: 1, bytesRead: 420, r2Gets: 1, edgeHits: 0, cacheHits: 0 },
};

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function createFetch(response: (request: RecordedRequest) => Response | Promise<Response>): {
  fetch: FetchFunction;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetch: FetchFunction = async (input, init = {}) => {
    const url = input instanceof URL ? input.href : String(input);
    const parsedBody: Record<string, unknown> = JSON.parse(String(init.body));
    const request = Object.freeze({ url, init, body: parsedBody });
    requests.push(request);
    return response(request);
  };
  return { fetch, requests };
}

/** The token a graph answers with: the one sent, moved on as `change` says. */
function answerToken(request: RecordedRequest, change: (sent: ReadTokenState) => ReadTokenState = (sent) => sent): string {
  const sent = parseReadToken(request.body["readToken"]);
  if (!sent.ok) throw new Error("the client sent no read token");
  return encodeReadToken(change(sent.value));
}

const receipt = (request: RecordedRequest, partition = 0, txId = "poneglyph:tx:server-minted") => ({
  txId, key: { ts: 7, partition, offset: 0 }, replayed: false,
  readToken: answerToken(request, (t) => ({ ...t, after: Math.max(t.after, 7), partitions: [...new Set([...t.partitions, partition])].sort((a, b) => a - b) })),
});

const answer = (request: RecordedRequest, extra: Record<string, unknown> = {}) => ({
  rows: [], watermark: 3, consistency: "own-writes", readToken: answerToken(request), metrics, ...extra,
});

/** The value of an answer that must have one. */
function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) throw new Error(`expected an answer, not ${JSON.stringify(result.error)}`);
  return result.value;
}

/** The failure of an answer that must have none. */
function failure<E>(result: Result<unknown, E>): E {
  if (result.ok) throw new Error("expected a failure, not an answer");
  return result.error;
}

describe("Poneglyph TypeScript HTTP client", () => {
  it("sends facts, a client request token and its read token, and returns the receipt", async () => {
    const network = createFetch((request) => jsonResponse(receipt(request)));
    const db = createDatabase({
      url: "https://poneglyph.example/api/",
      graphId: "release-assistant",
      headers: { authorization: "Bearer test-token" },
      fetch: network.fetch,
    });

    const first = value(await db.transact(facts, { clientRequestToken: "release:seed-001" }));

    expect(first.txId).toBe("poneglyph:tx:server-minted");
    expect(first.replayed).toBe(false);
    expect(parseReadToken(first.readToken).ok).toBe(true);
    expect(network.requests[0]?.url).toBe("https://poneglyph.example/api/v1/graphs/release-assistant/transactions");
    expect(new Headers(network.requests[0]?.init.headers).get("authorization")).toBe("Bearer test-token");
    expect(network.requests[0]?.body).toMatchObject({
      clientRequestToken: "release:seed-001",
      facts: [
        { field: "app:service:blocked-by", retraction: false },
        { field: "app:task:status", retraction: false },
      ],
    });
    expect(parseReadToken(network.requests[0]?.body["readToken"]).ok).toBe(true);
  });

  it("creates a graph-scoped client without making a network request", async () => {
    const network = createFetch((request) => jsonResponse(receipt(request, 0, "poneglyph:tx:1")));
    const db = createDatabase({ url: "https://poneglyph.example", fetch: network.fetch });
    const graph = db.defineGraph({ id: "team-memory" });

    expect(graph.id).toBe("team-memory");
    expect(network.requests).toHaveLength(0);
    expect(value(await graph.transact(facts)).txId).toBe("poneglyph:tx:1");
  });

  it("throws a TypeError for a config that cannot be right, as constructors do", () => {
    expect(() => createDatabase({ url: "https://poneglyph.example", graphId: "Team Memory" })).toThrow(TypeError);
    expect(() => createDatabase({ url: "https://poneglyph.example" }).defineGraph({ id: "" })).toThrow(TypeError);
    expect(() => createDatabase({ url: "ftp://poneglyph.example" })).toThrow(TypeError);
  });

  it("carries one session's token from every answer to its next call, so it reads its own writes", async () => {
    let partition = 0;
    const network = createFetch((request) => request.url.endsWith("/transactions")
      ? jsonResponse(receipt(request, partition++))
      : jsonResponse(answer(request)));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });

    // Two writes at once: each answer names its partition, and the client keeps both.
    await Promise.all([graph.transact(facts), graph.transact(facts)]);
    value(await graph.query("app:task:status(Task, Status)"));

    const sent = network.requests.map((r) => parseReadToken(r.body["readToken"]));
    const sessions = new Set(sent.map((t) => (t.ok ? t.value.session : undefined)));
    expect(sessions.size).toBe(1);
    const last = sent[2];
    expect(last !== undefined && last.ok && last.value.partitions).toEqual([0, 1]);
    expect(last !== undefined && last.ok && last.value.after).toBe(7);
  });

  it("sends a given read token as it is, and leaves its own as it was", async () => {
    const network = createFetch((request) => jsonResponse(answer(request)));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    const other = encodeReadToken({ ...newReadToken("another-session"), after: 99, partitions: [3] });

    const result = value(await graph.query("app:task:status(Task, Status)", { readToken: other, consistency: "snapshot" }));
    value(await graph.query("app:task:status(Task, Status)"));

    expect(network.requests[0]?.body).toMatchObject({ readToken: other, consistency: "snapshot" });
    expect(result.readToken).toBe(other);
    const own = parseReadToken(network.requests[1]?.body["readToken"]);
    expect(own.ok && own.value.session).not.toBe("another-session");
    expect(failure(await graph.query("x:y:z(A, B)", { readToken: "rw1.nope" }))).toMatchObject({ kind: "invalid", path: "options.readToken" });
  });

  it("answers unavailable when an answer's read token is of another session", async () => {
    const network = createFetch(() => jsonResponse({ ...metricsAnswer(), readToken: encodeReadToken(newReadToken("another-session")) }));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    expect(failure(await graph.query("app:task:status(Task, Status)"))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/read token/) });
  });

  it("parses query bindings, the watermark, the consistency and the metrics", async () => {
    const network = createFetch((request) => jsonResponse(answer(request, {
      rows: [{
        Service: { type: "reference", value: "app:service:auth-api" },
        Task: { type: "reference", value: "app:task:rotate-key" },
        Priority: { type: "number", value: "12345678901234567890" },
        Cost: { type: "decimal", value: "0.1" },
        Blocked: { type: "boolean", value: true },
        Due: { type: "date_time", value: "2026-12-01T09:00:00.000Z" },
        Tags: { type: "list", value: [{ type: "text", value: "security" }] },
      }],
      watermark: 12,
    })));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });

    const result = value(await graph.query("app:service:blocked-by(Service, Task)"));

    expect(network.requests[0]?.url).toBe("https://poneglyph.example/v1/graphs/team-memory/query");
    expect(network.requests[0]?.body).toMatchObject({ query: "app:service:blocked-by(Service, Task)" });
    expect(network.requests[0]?.body["consistency"]).toBeUndefined();
    expect(result.watermark).toBe(12);
    expect(result.consistency).toBe("own-writes");
    // Each value is the JavaScript value that holds it, in a plain object.
    expect(Object.getPrototypeOf(result.rows[0])).toBe(Object.prototype);
    expect(result.rows[0]).toEqual({
      Service: "app:service:auth-api", Task: "app:task:rotate-key", Priority: 12345678901234567890n, Cost: "0.1",
      Blocked: true, Due: new Date("2026-12-01T09:00:00.000Z"), Tags: ["security"],
    });
    expect(result.metrics).toEqual(metrics);
  });

  it("answers unavailable for malformed query metrics", async () => {
    for (const bad of [{ ...metrics, totalMs: -1 }, { ...metrics, tailMs: 1.5 }, { ...metrics, source: { ...metrics.source, bytesRead: undefined } }, {}, null]) {
      const network = createFetch((request) => jsonResponse(answer(request, { metrics: bad })));
      const graph = createDatabase({ url: "https://poneglyph.example", graphId: "test", fetch: network.fetch });
      expect(failure(await graph.query("test:page:title(Page, Title)"))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/metrics/) });
    }
  });

  it("parses an observed schema at a watermark", async () => {
    const fields = [
      { field: "wiki:page:title", valueTags: ["text"] },
      { field: "wiki:page:type", valueTags: ["list", "text"] },
    ];
    const network = createFetch((request) => jsonResponse({ fields, watermark: 9, consistency: "own-writes", readToken: answerToken(request) }));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    const schema = value(await graph.getSchema());
    expect(schema.fields).toEqual(fields);
    expect(schema.watermark).toBe(9);
    expect(network.requests[0]?.url).toBe("https://poneglyph.example/v1/graphs/team-memory/schema");

    for (const bad of [[...fields].reverse(), [{ field: "wiki:page:type", valueTags: ["text", "list"] }], [{ field: "wiki:page:type", valueTags: [] }]]) {
      const malformed = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory",
        fetch: createFetch((request) => jsonResponse({ fields: bad, watermark: 9, consistency: "own-writes", readToken: answerToken(request) })).fetch });
      expect(failure(await malformed.getSchema())).toMatchObject({ kind: "unavailable" });
    }
  });

  it("bounds client request tokens by UTF-8 bytes before network admission", async () => {
    const network = createFetch((request) => jsonResponse(receipt(request, 0, "poneglyph:tx:valid-token")));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    expect(failure(await graph.transact(facts, { clientRequestToken: "" }))).toMatchObject({ kind: "invalid", path: "options.clientRequestToken" });
    expect(failure(await graph.transact(facts, { clientRequestToken: "é".repeat(129) }))).toMatchObject({ kind: "invalid", path: "options.clientRequestToken" });
    const valid = "é".repeat(128); // exactly 256 UTF-8 bytes
    expect(value(await graph.transact(facts, { clientRequestToken: valid }))).toMatchObject({ txId: "poneglyph:tx:valid-token" });
    expect(network.requests).toHaveLength(1);
    expect(network.requests[0]?.body).toMatchObject({ clientRequestToken: valid });
  });

  it("answers invalid for malformed writes and queries, with where, before any network request", async () => {
    const network = createFetch(() => jsonResponse({}));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });

    const entity = failure(await graph.transact([{ source: "agent:release-assistant", entity: "not-a-uri", field: "app:task:status", value: { type: "text", value: "open" } }]));
    expect(entity).toMatchObject({ kind: "invalid", path: expect.stringMatching(/entity/) });
    expect(failure(await graph.transact([]))).toMatchObject({ kind: "invalid" });
    expect(failure(await Reflect.apply(graph.transact, graph, ["facts"]))).toMatchObject({ kind: "invalid" });
    expect(failure(await graph.query("not a datalog query"))).toMatchObject({ kind: "invalid", offset: expect.any(Number) });
    expect(failure(await Reflect.apply(graph.query, graph, [42]))).toMatchObject({ kind: "invalid", path: "query" });
    expect(failure(await Reflect.apply(graph.query, graph, ["app:task:status(T, S)", { consistency: "eventual" }]))).toMatchObject({ kind: "invalid", path: "options.consistency" });
    expect(failure(await Reflect.apply(graph.transact, graph, [facts, null]))).toMatchObject({ kind: "invalid", path: "options" });
    expect(failure(await Reflect.apply(graph.query, graph, ["app:task:status(T, S)", null]))).toMatchObject({ kind: "invalid", path: "options" });
    expect(failure(await Reflect.apply(graph.getSchema, graph, [null]))).toMatchObject({ kind: "invalid", path: "options" });
    expect(failure(await Reflect.apply(graph.transact, graph, [facts, { signal: "nope" }]))).toMatchObject({ kind: "invalid", path: "options.signal" });
    expect(failure(await Reflect.apply(graph.query, graph, ["app:task:status(T, S)", { signal: "nope" }]))).toMatchObject({ kind: "invalid", path: "options.signal" });
    expect(network.requests).toHaveLength(0);
  });

  it("answers unavailable, never a receipt, when a write may or may not have been stored", async () => {
    const failedNetwork = createFetch(() => Promise.reject(new Error("connection reset")));
    const networkDb = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: failedNetwork.fetch });
    const lost = failure(await networkDb.transact(facts, { clientRequestToken: "retry:logical-operation" }));
    expect(lost).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/may have been stored: replay it with the same client request token and facts/) });
    expect(lost.message).not.toMatch(/connection reset/);

    const failedResponse = createFetch(() => jsonResponse({ error: "storage failed; the write may have been stored: replay it with the same client request token and facts", retryable: true }, 503, { "retry-after": "1" }));
    const responseDb = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: failedResponse.fetch });
    expect(failure(await responseDb.transact(facts, { clientRequestToken: "retry:logical-operation" }))).toEqual({
      kind: "unavailable", message: "storage failed; the write may have been stored: replay it with the same client request token and facts", retryAfter: 1,
    });

    for (const body of [{}, { txId: "poneglyph:tx:1", replayed: false }, { txId: "poneglyph:tx:1", readToken: "rw1.e30" }]) {
      const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: createFetch(() => jsonResponse(body)).fetch });
      expect(failure(await graph.transact(facts))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/may have been stored/) });
    }
  });

  it("answers the kind of failure each status means", async () => {
    const kinds: readonly (readonly [number, string, string])[] = [
      [400, "invalid", "invalid"], [404, "invalid", "invalid"], [405, "invalid", "invalid"], [401, "denied", "denied"], [403, "denied", "denied"],
      [409, "conflict", "invalid"], [413, "too-large", "too-large"], [429, "unavailable", "unavailable"], [500, "unavailable", "unavailable"],
      [503, "unavailable", "unavailable"], [504, "unavailable", "unavailable"],
    ];
    for (const [status, write, read] of kinds) {
      const network = createFetch(() => jsonResponse({ error: `failed with ${status}`, retryable: false }, status));
      const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
      expect(failure(await graph.transact(facts)), `write ${status}`).toEqual({ kind: write, message: `failed with ${status}` });
      expect(failure(await graph.query("app:task:status(T, S)")), `read ${status}`).toEqual({ kind: read, message: `failed with ${status}` });
    }
    const throttled = createFetch(() => new Response("slow down", { status: 429, headers: { "retry-after": "7" } }));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: throttled.fetch });
    expect(failure(await graph.query("app:task:status(T, S)"))).toEqual({ kind: "unavailable", message: "Poneglyph answered HTTP 429", retryAfter: 7 });
    const dated = createFetch(() => jsonResponse({ error: "busy" }, 503, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }));
    expect(failure(await createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: dated.fetch }).query("a:b(X, Y)"))).toEqual({ kind: "unavailable", message: "busy" });
  });
});

function metricsAnswer() {
  return { rows: [], watermark: 3, consistency: "own-writes", metrics };
}
