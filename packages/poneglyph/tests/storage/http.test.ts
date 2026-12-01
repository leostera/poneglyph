// The graph routes, as the storage Worker serves them.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_REQUEST_BYTES } from "../../src/storage/constants.js";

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
  return (await response.json()) as Record<string, unknown>;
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
