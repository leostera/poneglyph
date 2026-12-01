import { describe, expect, it } from "vitest";
import {
  createDatabase,
  PoneglyphInputError,
  type FactInput,
  type FetchFunction,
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
    const request = Object.freeze({ url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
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
  readToken: answerToken(request, (t) => ({ ...t, after: Math.max(t.after, 7), partitions: [...new Set([...t.partitions, partition])].sort() })),
});

const answer = (request: RecordedRequest, extra: Record<string, unknown> = {}) => ({
  rows: [], watermark: 3, consistency: "own-writes", readToken: answerToken(request), metrics, ...extra,
});

describe("Poneglyph TypeScript HTTP client", () => {
  it("sends facts, a client request token and its read token, and returns the receipt", async () => {
    const network = createFetch((request) => jsonResponse(receipt(request)));
    const db = createDatabase({
      url: "https://poneglyph.example/api/",
      graphId: "release-assistant",
      headers: { authorization: "Bearer test-token" },
      fetch: network.fetch,
    });

    const first = await db.transact(facts, { clientRequestToken: "release:seed-001" });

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
    expect((await graph.transact(facts)).txId).toBe("poneglyph:tx:1");
  });

  it("carries one session's token from every answer to its next call, so it reads its own writes", async () => {
    let partition = 0;
    const network = createFetch((request) => request.url.endsWith("/transactions")
      ? jsonResponse(receipt(request, partition++))
      : jsonResponse(answer(request)));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });

    // Two writes at once: each answer names its partition, and the client keeps both.
    await Promise.all([graph.transact(facts), graph.transact(facts)]);
    await graph.query("app:task:status(Task, Status)");

    const sent = network.requests.map((r) => parseReadToken(r.body["readToken"]));
    const sessions = new Set(sent.map((t) => (t.ok ? t.value.session : undefined)));
    expect(sessions.size).toBe(1);
    const last = sent[2]!;
    expect(last.ok && last.value.partitions).toEqual([0, 1]);
    expect(last.ok && last.value.after).toBe(7);
  });

  it("sends a given read token as it is, and leaves its own as it was", async () => {
    const network = createFetch((request) => jsonResponse(answer(request)));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    const other = encodeReadToken({ ...newReadToken("another-session"), after: 99, partitions: [3] });

    const result = await graph.query("app:task:status(Task, Status)", { readToken: other, consistency: "snapshot" });
    await graph.query("app:task:status(Task, Status)");

    expect(network.requests[0]?.body).toMatchObject({ readToken: other, consistency: "snapshot" });
    expect(result.readToken).toBe(other);
    const own = parseReadToken(network.requests[1]?.body["readToken"]);
    expect(own.ok && own.value.session).not.toBe("another-session");
    await expect(graph.query("x:y:z(A, B)", { readToken: "rw1.nope" })).rejects.toBeInstanceOf(PoneglyphInputError);
  });

  it("refuses an answer whose read token is of another session", async () => {
    const network = createFetch(() => jsonResponse({ ...metricsAnswer(), readToken: encodeReadToken(newReadToken("another-session")) }));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    await expect(graph.query("app:task:status(Task, Status)")).rejects.toMatchObject({ name: "PoneglyphProtocolError" });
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

    const result = await graph.query("app:service:blocked-by(Service, Task)");

    expect(network.requests[0]?.url).toBe("https://poneglyph.example/v1/graphs/team-memory/query");
    expect(network.requests[0]?.body).toMatchObject({ query: "app:service:blocked-by(Service, Task)" });
    expect(network.requests[0]?.body["consistency"]).toBeUndefined();
    expect(result.watermark).toBe(12);
    expect(result.consistency).toBe("own-writes");
    // Each value is the JavaScript value that holds it.
    expect({ ...result.rows[0] }).toEqual({
      Service: "app:service:auth-api", Task: "app:task:rotate-key", Priority: 12345678901234567890n, Cost: "0.1",
      Blocked: true, Due: new Date("2026-12-01T09:00:00.000Z"), Tags: ["security"],
    });
    expect(result.metrics).toEqual(metrics);
  });

  it("rejects malformed query metrics", async () => {
    for (const bad of [{ ...metrics, totalMs: -1 }, { ...metrics, tailMs: 1.5 }, { ...metrics, source: { ...metrics.source, bytesRead: undefined } }, {}, null]) {
      const network = createFetch((request) => jsonResponse(answer(request, { metrics: bad })));
      const graph = createDatabase({ url: "https://poneglyph.example", graphId: "test", fetch: network.fetch });
      await expect(graph.query("test:page:title(Page, Title)")).rejects.toThrow(/query metrics/);
    }
  });

  it("parses an observed schema at a watermark", async () => {
    const fields = [
      { field: "wiki:page:title", valueTags: ["text"] },
      { field: "wiki:page:type", valueTags: ["list", "text"] },
    ];
    const network = createFetch((request) => jsonResponse({ fields, watermark: 9, consistency: "own-writes", readToken: answerToken(request) }));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    const schema = await graph.getSchema();
    expect(schema.fields).toEqual(fields);
    expect(schema.watermark).toBe(9);
    expect(network.requests[0]?.url).toBe("https://poneglyph.example/v1/graphs/team-memory/schema");

    for (const bad of [[...fields].reverse(), [{ field: "wiki:page:type", valueTags: ["text", "list"] }], [{ field: "wiki:page:type", valueTags: [] }]]) {
      const malformed = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory",
        fetch: createFetch((request) => jsonResponse({ fields: bad, watermark: 9, consistency: "own-writes", readToken: answerToken(request) })).fetch });
      await expect(malformed.getSchema()).rejects.toMatchObject({ name: "PoneglyphProtocolError" });
    }
  });

  it("bounds client request tokens by UTF-8 bytes before network admission", async () => {
    const network = createFetch((request) => jsonResponse(receipt(request, 0, "poneglyph:tx:valid-token")));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
    await expect(graph.transact(facts, { clientRequestToken: "" })).rejects.toBeInstanceOf(PoneglyphInputError);
    await expect(graph.transact(facts, { clientRequestToken: "é".repeat(129) })).rejects.toBeInstanceOf(PoneglyphInputError);
    const valid = "é".repeat(128); // exactly 256 UTF-8 bytes
    await expect(graph.transact(facts, { clientRequestToken: valid })).resolves.toMatchObject({ txId: "poneglyph:tx:valid-token" });
    expect(network.requests).toHaveLength(1);
    expect(network.requests[0]?.body).toMatchObject({ clientRequestToken: valid });
  });

  it("rejects malformed writes and queries before performing network requests", async () => {
    const network = createFetch(() => jsonResponse({}));
    const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });

    await expect(graph.transact([{
      source: "agent:release-assistant",
      entity: "not-a-uri",
      field: "app:task:status",
      value: { type: "text", value: "open" },
    }])).rejects.toBeInstanceOf(PoneglyphInputError);
    await expect(graph.transact([])).rejects.toBeInstanceOf(PoneglyphInputError);
    await expect(graph.query("not a datalog query")).rejects.toBeInstanceOf(PoneglyphInputError);
    await expect(graph.query("app:task:status(T, S)", { consistency: "eventual" as never })).rejects.toBeInstanceOf(PoneglyphInputError);
    expect(network.requests).toHaveLength(0);
  });

  it("does not expose internal transaction IDs when delivery may be unknown", async () => {
    const failedNetwork = createFetch(() => Promise.reject(new Error("connection reset")));
    const networkDb = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: failedNetwork.fetch });
    await expect(networkDb.transact(facts, { clientRequestToken: "retry:logical-operation" })).rejects.toMatchObject({
      name: "PoneglyphNetworkError",
    });

    const failedResponse = createFetch(() => jsonResponse({ error: "storage failed; a write may or may not be stored", retryable: true }, 503, { "retry-after": "1" }));
    const responseDb = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: failedResponse.fetch });
    await expect(responseDb.transact(facts, { clientRequestToken: "retry:logical-operation" })).rejects.toMatchObject({
      name: "PoneglyphRequestError",
      status: 503,
      retryable: true,
      retryAfter: "1",
    });
  });

  it("honors explicit server retryability and falls back to status only when no boolean hint exists", async () => {
    for (const sample of [
      { status: 429, hint: false, expected: false },
      { status: 503, hint: false, expected: false },
      { status: 423, hint: true, expected: true },
      { status: 503, hint: undefined, expected: true },
      { status: 429, hint: "false", expected: true },
    ]) {
      const network = createFetch(() => jsonResponse({ error: "test failure", retryable: sample.hint }, sample.status));
      const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: network.fetch });
      await expect(graph.transact(facts, { clientRequestToken: "retry:hint:1" })).rejects.toMatchObject({
        name: "PoneglyphRequestError", status: sample.status, retryable: sample.expected,
      });
      expect(network.requests).toHaveLength(1);
    }
  });

  it("rejects malformed successful server responses instead of asserting a commit", async () => {
    for (const body of [{}, { txId: "poneglyph:tx:1", replayed: false }, { txId: "poneglyph:tx:1", readToken: "rw1.e30" }]) {
      const graph = createDatabase({ url: "https://poneglyph.example", graphId: "team-memory", fetch: createFetch(() => jsonResponse(body)).fetch });
      await expect(graph.transact(facts)).rejects.toMatchObject({ name: "PoneglyphProtocolError" });
    }
  });
});

function metricsAnswer() {
  return { rows: [], watermark: 3, consistency: "own-writes", metrics };
}
