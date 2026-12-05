// The graph routes, as the storage Worker serves them.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_REQUEST_BYTES } from "../../src/storage/constants.js";
import { createDatabase, createInProcessGraph, type FactInput, type FetchFunction, type GraphClient, type QueryAnswer, type Result } from "../../src/client.js";
import type { ReadFailure } from "../../src/domain/failure.js";
import { parseGraphId } from "../../src/domain/graph-id.js";
import { backgroundSettled } from "../../src/storage/environment.js";
import { handleGraphRequest, jsonResponse, queryInProcess, queryManyInProcess } from "../../src/storage/http.js";
import { readManifest } from "../../src/storage/manifest.js";
import { clearQueryCache } from "../../src/storage/operations.js";
import { freshGraph as makeGraph, getTestEnv } from "./support/graphs.js";

const origin = "https://poneglyph.test";
let graphs = 0;
// Made by its first write, with the instance's initial partitions (4 here).
const freshGraph = () => `h${Date.now().toString(36)}-${graphs++}`;

const fact = (entity: string, value: string) => ({
  source: "test:source", entity, field: "test:status", value: { type: "text", value },
});

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(new Request(`${origin}${path}`, init));
}

const post = (path: string, body: unknown) =>
  call(path, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const put = (path: string, body: unknown) => call(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function json(response: Response): Promise<Record<string, unknown>> {
  return JSON.parse(await response.text());
}

describe("the graph routes", () => {
  it("write, then read the write back with the answer's read token", async () => {
    const graph = freshGraph();
    const written = await post(`/v1/graphs/${graph}/transactions`, { facts: [fact("app:task:1", "open")], clientRequestToken: "route-1" });
    expect(written.status).toBe(200);
    const receipt = await json(written);
    expect(receipt["txId"]).toMatch(/^poneglyph:tx:[0-9A-Za-z]{22}$/);
    expect(receipt["replayed"]).toBe(false);
    expect(receipt["readToken"]).toMatch(/^rw1\./);

    const read = await post(`/v1/graphs/${graph}/query`, { query: `'test:status'(Task, Status)`, readToken: receipt["readToken"] });
    expect(read.status).toBe(200);
    const answer = await json(read);
    expect(answer).toMatchObject({ consistency: "own-writes", rows: [{ Task: { type: "reference", value: "app:task:1" }, Status: { type: "text", value: "open" } }] });
    expect(answer["snapshotSeq"]).toBeUndefined();

    const schema = await json(await post(`/v1/graphs/${graph}/schema`, { readToken: answer["readToken"] }));
    expect(schema).toMatchObject({ fields: [{ field: "test:status", valueTags: ["text"] }], consistency: "own-writes" });

    const again = await json(await post(`/v1/graphs/${graph}/transactions`, { facts: [fact("app:task:1", "open")], clientRequestToken: "route-1" }));
    expect(again).toMatchObject({ txId: receipt["txId"], replayed: true });

    const status = await call(`/v1/graphs/${graph}/status`);
    expect(status.status).toBe(200);
    expect(await json(status)).toMatchObject({ graph, partitions: expect.any(Array), shards: expect.any(Array) });
  });

  it("answer refusals with their status, and whether the same call may succeed later", async () => {
    const graph = freshGraph();
    const refusals: [Promise<Response>, number][] = [
      [call("/v1/graphs"), 404],
      [call(`/v1/graphs/${graph}/entities`, { method: "POST", body: "{}" }), 404],
      [call(`/v1/graphs/${graph}/transactions`), 405],
      [call(`/v1/graphs/${graph}/status`, { method: "POST", body: "{}" }), 405],
      [post(`/v1/graphs/${graph}/query`, "not json"), 400],
      [post(`/v1/graphs/${graph}/query`, []), 400],
      [post(`/v1/graphs/${graph}/query`, { query: 42 }), 400],
      [post(`/v1/graphs/${graph}/query`, { query: "nope" }), 400],
      [post(`/v1/graphs/${graph}/query`, { query: `'test:status'(T, S)`, consistency: "eventual" }), 400],
      [post(`/v1/graphs/${graph}/query`, { query: `'test:status'(T, S)`, readToken: "rw1.e30" }), 400],
      [post(`/v1/graphs/${graph}/transactions`, { facts: [] }), 400],
      [post(`/v1/graphs/${graph}/transactions`, { facts: [{ ...fact("not a uri", "open") }] }), 400],
      [post(`/v1/graphs/${graph}/transactions`, "x".repeat(MAX_REQUEST_BYTES + 1)), 413],
      [post(`/v1/graphs/${graph}/transactions`, { facts: Array.from({ length: 1_001 }, (_, i) => fact(`app:task:${i}`, "open")) }), 413],
      [post("/v1/graphs/%E0%A4%A/query", { query: `'test:status'(T, S)` }), 400],
      [call(`/v1/graphs/${graph}`), 405],
      [put(`/v1/graphs/${graph}`, { partitions: 0 }), 400],
      [put(`/v1/graphs/${graph}`, { partitions: 513 }), 400],
      [put(`/v1/graphs/${graph}`, { partitions: 1.5 }), 400],
      [put(`/v1/graphs/${graph}`, { shards: 3 }), 400],
      [put(`/v1/graphs/${graph}`, { shards: 128 }), 400],
    ];
    for (const [response, expected] of refusals) {
      const answer = await response;
      expect(answer.status).toBe(expected);
      const body = await json(answer);
      expect(typeof body["error"]).toBe("string");
      expect(body["retryable"]).toBe(false);
    }

    await post(`/v1/graphs/${graph}/transactions`, { facts: [fact("app:task:1", "open")], clientRequestToken: "route-2" });
    const conflict = await post(`/v1/graphs/${graph}/transactions`, { facts: [fact("app:task:1", "done")], clientRequestToken: "route-2" });
    expect(conflict.status).toBe(409);
  });

  it("make a graph before its first write, with the layout asked for, once", async () => {
    const graph = freshGraph();
    expect(await json(await put(`/v1/graphs/${graph}`, { partitions: 8, shards: 2 }))).toEqual({ graph, created: true, partitions: 8, shards: 2 });
    expect(await json(await put(`/v1/graphs/${graph}`, {}))).toEqual({ graph, created: false, partitions: 8, shards: 2 });
    expect(await json(await call(`/v1/graphs/${graph}/status`))).toMatchObject({ root: { partitions: 8, shards: 2, watermark: 0 } });
    const other = freshGraph();
    expect(await json(await put(`/v1/graphs/${other}`, {}))).toEqual({ graph: other, created: true, partitions: 4, shards: 1 });
  });
});

// The instance's own Worker queries in process, without the query route's JSON: it must answer what
// the route answers through the public client, for every value type, refusal and cache tier, and a
// handle must still read its own writes with one read token for all its operations.
const testEnv = getTestEnv();
const routes: FetchFunction = async (input, init) => (await handleGraphRequest(new Request(input, init), testEnv)) ?? jsonResponse({ error: "not found", retryable: false }, 404);

function clients(graph: string): Readonly<{ http: GraphClient; inProcess: GraphClient }> {
  const id = parseGraphId(graph);
  if (!id.ok) throw new Error(id.error.message);
  return {
    http: createDatabase({ url: "https://poneglyph.internal", graphId: graph, fetch: routes }),
    inProcess: createInProcessGraph({
      graphId: id.value,
      fetch: routes,
      inProcess: (g, request) => queryInProcess(testEnv, g, request),
      inProcessMany: (g, request) => queryManyInProcess(testEnv, g, request),
    }),
  };
}

const typedFact = (entity: string, field: string, value: FactInput["value"]): FactInput => ({ source: "test:in-process", entity, field, value });
const FACTS: readonly FactInput[] = [
  typedFact("test:e1", "test:title", { type: "text", value: "hello" }),
  typedFact("test:e1", "test:count", { type: "number", value: 2n ** 70n }),
  typedFact("test:e1", "test:price", { type: "decimal", value: "19.90" }),
  typedFact("test:e1", "test:done", { type: "boolean", value: true }),
  typedFact("test:e1", "test:raw", { type: "bytes", value: new Uint8Array([1, 2, 255]) }),
  typedFact("test:e1", "test:link", { type: "reference", value: "test:e2" }),
  typedFact("test:e1", "test:day", { type: "date", value: "1997-07-22" }),
  typedFact("test:e1", "test:at", { type: "date_time", value: "1997-07-22T09:00:00+09:00" }),
  typedFact("test:e1", "test:tags", { type: "list", value: [{ type: "text", value: "a" }, { type: "number", value: 7n }] }),
  typedFact("test:e1", "test:meta", { type: "map", value: { b: { type: "boolean", value: false }, a: { type: "null" } } }),
  typedFact("test:e2", "test:title", { type: "text", value: "world" }),
  typedFact("test:e2", "test:link", { type: "reference", value: "test:e1" }),
];
const QUERIES = [
  "test:title(E, T)",
  "test:count(E, C), test:price(E, P), test:done(E, D), test:raw(E, R), test:day(E, Day), test:at(E, At)",
  "test:link(E, O), test:title(O, T)",
  "test:tags(E, L), test:meta(E, M)",
  'test:title(E, T), startsWith(T, "wor")',
  'test:title("test:e2", T)',
  "test:missing(E, X)",
];

/** An answer, without what differs by session and by run: its read token and timings. */
function comparable(result: Result<QueryAnswer, ReadFailure>) {
  if (!result.ok) return result;
  const { readToken: _token, metrics, ...rest } = result.value;
  return { ok: true, value: { ...rest, metrics: Object.keys(metrics).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) } };
}

describe("the query route, in process", () => {
  it("answer what the query route answers, evaluated or from either cache", async () => {
    const graph = await makeGraph("ip", 2);
    const { http, inProcess } = clients(graph);
    const receipt = await http.transact(FACTS);
    if (!receipt.ok) throw new Error(JSON.stringify(receipt.error));
    // A snapshot read waits for the watermark to cover the write; then nobody's tail holds it.
    let settled = await http.query("test:title(E, T)", { consistency: "snapshot", readToken: receipt.value.readToken });
    for (let tries = 0; !settled.ok && settled.error.kind === "unavailable" && tries < 3; tries++) {
      settled = await http.query("test:title(E, T)", { consistency: "snapshot", readToken: receipt.value.readToken });
    }
    if (!settled.ok) throw new Error(JSON.stringify(settled.error));
    await readManifest(testEnv, graph, true);

    for (const source of QUERIES) {
      // Evaluated by the route, then from this isolate's cache in process; then evaluated in
      // process, and from the colo's cache (this isolate's dropped) by the route.
      clearQueryCache();
      const routed = await clients(graph).http.query(source);
      const cached = await clients(graph).inProcess.query(source);
      expect(comparable(cached), source).toEqual(comparable(routed));
      expect(cached.ok && cached.value.metrics.source.cacheHits, source).toBe(1);
      await backgroundSettled();
      clearQueryCache();
      const fromColo = await clients(graph).inProcess.query(source);
      expect(comparable(fromColo), source).toEqual(comparable(routed));
      if (routed.ok && routed.value.watermark > 0) expect(fromColo.ok && fromColo.value.metrics.source.edgeHits, source).toBe(1);
    }
    // Values cross as JavaScript values; a list binds each of its items.
    const typed = await inProcess.query("test:count(E, C), test:raw(E, R), test:at(E, At), test:tags(E, L), test:meta(E, M)");
    const base = { E: "test:e1", C: 2n ** 70n, R: new Uint8Array([1, 2, 255]), At: new Date("1997-07-22T00:00:00.000Z"), M: { a: null, b: false } };
    expect(typed.ok && [...typed.value.rows].sort((x, y) => String(x["L"]).localeCompare(String(y["L"])))).toEqual([{ ...base, L: 7n }, { ...base, L: "a" }]);
  });

  it("refuse what the route refuses, alike", async () => {
    const graph = await makeGraph("ipr", 2);
    const { http, inProcess } = clients(graph);
    const refused: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
      ["test:title(E,", {}],
      ["nope(E, T)", {}],
      [`test:title(E, "${"x".repeat(MAX_REQUEST_BYTES)}")`, {}],
      ["test:title(E, T)", { consistency: "sometimes" }],
      ["test:title(E, T)", { readToken: "rw1.not-a-token" }],
      ["test:title(E, T)", { maxStalenessMs: -5 }],
      ["test:title(E, T)", { maxStalenessMs: 300_001 }],
    ];
    for (const [source, options] of refused) {
      // Options as an untyped caller sends them (Object.assign of one object is untyped).
      const a = await http.query(source, Object.assign({ ...options }));
      const b = await inProcess.query(source, Object.assign({ ...options }));
      expect(a.ok).toBe(false);
      expect(b, source.slice(0, 40)).toEqual(a);
    }
  });

  it("read the handle's own writes before the index has them", async () => {
    const graph = await makeGraph("ipw", 2);
    const { inProcess } = clients(graph);
    const written = await inProcess.transact([typedFact("test:e9", "test:title", { type: "text", value: "fresh" })]);
    expect(written.ok).toBe(true);
    const read = await inProcess.query('test:title("test:e9", T)');
    expect(read.ok && read.value.rows).toEqual([{ T: "fresh" }]);
    const again = await inProcess.query('test:title("test:e9", T)');
    expect(again.ok && again.value.rows).toEqual([{ T: "fresh" }]);
  });

  it("answer queryMany identically over HTTP and in-process", async () => {
    const graph = await makeGraph("ipm", 2);
    const { http, inProcess } = clients(graph);
    const written = await http.transact(FACTS);
    expect(written.ok).toBe(true);
    const token = written.ok ? written.value.readToken : undefined;
    const queries = ['test:title(E, T)', 'test:count(E, C)', 'test:link(A, B), test:title(B, T)'];
    const opts = { ...(token === undefined ? {} : { readToken: token }), maxStalenessMs: 30_000 };
    const a = await http.queryMany(queries, opts);
    const b = await inProcess.queryMany(queries, opts);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(b.value.watermark).toBe(a.value.watermark);
      expect(b.value.answers.map((x) => x.rows)).toEqual(a.value.answers.map((x) => x.rows));
    }
  });
});
