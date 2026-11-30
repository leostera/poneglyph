import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { quickstart } from "../src/main.ts";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const metrics = { totalMs: 4, manifestMs: 1, tailMs: 1, evaluationMs: 2, waitedMs: 0, restarts: 0, tailTxs: 1, source: { scans: 3, tuplesRead: 3, segmentsTouched: 0, blocksRead: 0, bytesRead: 0, r2Gets: 0, edgeHits: 0, cacheHits: 0 } };

test("quickstart uses packaged client exports, request-token idempotency and the three-relation join", async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const rows = [{ Service: { type: "string", value: "app:service:auth-api" }, Task: { type: "string", value: "app:task:rotate-key" }, Owner: { type: "string", value: "app:person:ari" } }];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input), body: Record<string, unknown> = JSON.parse(String(init?.body));
    requests.push({ url, body });
    // A graph answers with the caller's read token, moved past what it saw; here, the same one.
    const readToken = body["readToken"];
    return url.endsWith("/transactions")
      ? json({ txId: "poneglyph:tx:server-minted", replayed: false, readToken })
      : json({ rows, watermark: 7, consistency: "own-writes", readToken, metrics });
  };
  const result = await quickstart("https://example.invalid", fetcher);
  // The client intentionally returns prototype-free bindings. Compare exact
  // typed content without making the example depend on a record prototype.
  assert.deepEqual({...result, rows: result.rows.map(row => ({...row}))}, {txId: "poneglyph:tx:server-minted", watermark: 7, rows});
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, "https://example.invalid/v1/graphs/release-assistant/transactions");
  assert.equal(requests[0]?.body["clientRequestToken"], "release:quickstart-v1");
  assert.equal((requests[0]?.body["facts"] as unknown[]).length, 3);
  assert.equal(requests[1]?.body["query"], 'app:service:blocked-by(Service, Task), app:task:status(Task, "open"), app:task:owner(Task, Owner)');
  // The query carries the write's read token, so it reads the write.
  assert.equal(typeof requests[0]?.body["readToken"], "string");
  assert.equal(requests[1]?.body["readToken"], requests[0]?.body["readToken"]);
});

test("quickstart rejects malformed successful receipts before querying", async () => {
  let requests = 0;
  await assert.rejects(quickstart("https://example.invalid", async () => { requests++; return json({ replayed: false }); }));
  assert.equal(requests, 1);
});

test("built quickstart imports without writing to an endpoint", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network forbidden"); });
  const entry = await import(new URL("../dist/main.js", import.meta.url).href);
  assert.equal(typeof entry.main, "function");
  assert.equal(network.mock.calls.length, 0);
});
