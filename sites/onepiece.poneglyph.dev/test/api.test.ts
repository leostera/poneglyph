import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { encodeReadToken, newReadToken } from "@leostera/poneglyph";
import { ANONYMOUS_AUTHOR, createApiHandler, READ_TOKEN_HEADER, type ApiEnv } from "../src/api.js";

const ORIGIN = "https://onepiece.poneglyph.dev";
const handler = createApiHandler({ host: "onepiece.poneglyph.dev", graphId: "onepiece-wiki", session: {} });
const allow = { limit: async () => ({ success: true }) };
const post = (path: string, body: unknown) => new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
const write = { facts: [{ entity: "playground:x:1", field: "onepiece:name", value: { type: "text", value: "X" } }], requestToken: "token-1234" };
function writer(error: unknown): ApiEnv["PONEGLYPH_WRITER"] {
  return { async getGraph() { return { transact: async () => { throw error; }, [Symbol.dispose]() {} }; } };
}

describe("playground API admission and outcome classification", () => {
  it("admits anonymous visitors under a shared author, rate limited per edge IP", async () => {
    const keys: string[] = [];
    const recording = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } };
    const response = await handler(new Request(`${ORIGIN}/api/session`, { headers: { "cf-connecting-ip": "203.0.113.7" } }), { API_RATE_LIMITER: recording });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { user: unknown }).user, { author: ANONYMOUS_AUTHOR });
    assert.equal((await handler(new Request(`${ORIGIN}/api/session`), { API_RATE_LIMITER: recording })).status, 200);
    assert.deepEqual(keys, ["api:ip:203.0.113.7", "api:ip:unknown-client"]);
  });

  it("fails closed without a limiter, when the limiter throws, and on exhaustion", async () => {
    assert.equal((await handler(new Request(`${ORIGIN}/api/session`), {})).status, 503);
    assert.equal((await handler(new Request(`${ORIGIN}/api/session`), { API_RATE_LIMITER: { limit: async () => { throw new Error("down"); } } })).status, 503);
    const limited = await handler(new Request(`${ORIGIN}/api/session`), { API_RATE_LIMITER: { limit: async () => ({ success: false }) } });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    const writesLimited = await handler(post("/api/facts", write), { API_RATE_LIMITER: allow, WRITE_RATE_LIMITER: { limit: async () => ({ success: false }) } });
    assert.equal(writesLimited.status, 429);
  });

  it("reports storage 4xx as definitive and everything else as unknown delivery", async () => {
    const env = (error: unknown): ApiEnv => ({ API_RATE_LIMITER: allow, WRITE_RATE_LIMITER: allow, PONEGLYPH_WRITER: writer(error) });
    const conflict = await handler(post("/api/facts", write), env({ name: "PoneglyphRequestError", status: 409, message: "client request token was used with different facts" }));
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json() as { delivery: string }).delivery, "rejected");
    const invalid = await handler(post("/api/facts", write), env({ name: "PoneglyphInputError", message: "bad uri" }));
    assert.equal(invalid.status, 400);
    for (const failure of [{ name: "PoneglyphRequestError", status: 503, message: "x" }, { name: "PoneglyphNetworkError" }, new Error("disconnected")]) {
      const unknown = await handler(post("/api/facts", write), env(failure));
      assert.equal(unknown.status, 503);
      const body = await unknown.json() as { delivery: string; requestToken: string };
      assert.equal(body.delivery, "unknown");
      assert.equal(body.requestToken, "token-1234");
    }
  });

  it("passes the visitor's read token to storage and answers with the next one, and refuses a malformed one first", async () => {
    const sent = encodeReadToken(newReadToken("visitor-session"));
    const next = encodeReadToken({ ...newReadToken("visitor-session"), after: 7, watermark: 0, partitions: [2] });
    const seen: unknown[] = [];
    const metrics = { totalMs: 2, manifestMs: 1, tailMs: 0, evaluationMs: 1, waitedMs: 0, restarts: 0, tailTxs: 0,
      source: { scans: 1, tuplesRead: 1, segmentsTouched: 1, blocksRead: 1, bytesRead: 10, r2Gets: 1, edgeHits: 0, cacheHits: 0 } };
    const env: ApiEnv = {
      API_RATE_LIMITER: allow, WRITE_RATE_LIMITER: allow,
      PONEGLYPH: {
        query: async (input) => { seen.push(input.readToken); return { rows: [], watermark: 3, consistency: "own-writes", readToken: next as never, metrics }; },
        getGraph: async () => ({ getSchema: async (options) => { seen.push(options?.readToken); return { watermark: 3, consistency: "own-writes", readToken: next as never, fields: [] }; }, [Symbol.dispose]() {} }),
      },
      PONEGLYPH_WRITER: { getGraph: async () => ({ transact: async (_facts, options) => { seen.push(options.readToken); return { txId: "poneglyph:tx:1" as never, replayed: false, readToken: next as never }; }, [Symbol.dispose]() {} }) },
    };
    const queried = await (await handler(post("/api/query", { query: "a(B, C)", readToken: sent }), env)).json() as { watermark: number; readToken: string };
    assert.deepEqual(queried.readToken, next);
    assert.equal(queried.watermark, 3);
    const wrote = await (await handler(post("/api/facts", { ...write, readToken: sent }), env)).json() as { readToken: string };
    assert.equal(wrote.readToken, next);
    const { timing: _timing, ...schema } = await (await handler(new Request(`${ORIGIN}/api/schema`, { headers: { [READ_TOKEN_HEADER]: sent } }), env)).json() as { schema: unknown; readToken: string; timing: unknown };
    assert.deepEqual(schema, { schema: { watermark: 3, fields: [] }, readToken: next });
    assert.deepEqual(seen, [sent, sent, sent]);
    for (const response of [
      await handler(post("/api/query", { query: "a(B, C)", readToken: "rw1.forged" }), env),
      await handler(post("/api/facts", { ...write, readToken: 42 }), env),
      await handler(new Request(`${ORIGIN}/api/schema`, { headers: { [READ_TOKEN_HEADER]: "nope" } }), env),
    ]) assert.equal(response.status, 400);
    assert.equal(seen.length, 3, "a malformed token never reaches storage");
  });

  it("never forwards backend detail for unavailable reads", async () => {
    const env: ApiEnv = { API_RATE_LIMITER: allow, PONEGLYPH: { query: async () => { throw Object.assign(new Error("secret stack detail"), { status: 500 }); }, getGraph: async () => { throw new Error("x"); } } };
    const response = await handler(post("/api/query", { query: "a(B, C)" }), env);
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /secret/);
  });
});
