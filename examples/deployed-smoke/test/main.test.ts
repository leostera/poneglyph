import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { deploymentUrl, main } from "../src/main.ts";

const target = { PONEGLYPH_CLOUDFLARE_URL: "https://approved.poneglyph.leostera.dev" };

function fakeEndpoint(corrupt = false) {
  const writes: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const body: Record<string, unknown> = JSON.parse(String(init?.body));
    // A graph answers with the caller's read token, moved past what it saw; here, the same one.
    const readToken = body["readToken"];
    if (String(input).endsWith("/transactions")) {
      writes.push(body);
      return Response.json({ txId: "poneglyph:tx:smoke-witness", replayed: writes.length > 1, readToken });
    }
    const facts = writes[0]?.["facts"] as { entity: string; value: { value: string } }[];
    const rows = facts.map(fact => ({ Entity: { type: "string", value: fact.entity }, Name: { type: "string", value: fact.value.value } }));
    if (corrupt) rows[0]!.Name.value = "wrong value with unchanged row count";
    return Response.json({ rows, watermark: 11, consistency: "own-writes", readToken, metrics: { totalMs: 4, manifestMs: 1, tailMs: 1, evaluationMs: 2, waitedMs: 0, restarts: 0, tailTxs: 1, source: { scans: 1, tuplesRead: 4, segmentsTouched: 0, blocksRead: 0, bytesRead: 0, r2Gets: 0, edgeHits: 0, cacheHits: 0 } } });
  };
  return { writes, fetcher };
}

test("deployment target is explicit and rejects credentials, unrelated hosts and hidden URL components", () => {
  assert.equal(deploymentUrl(target.PONEGLYPH_CLOUDFLARE_URL).origin, target.PONEGLYPH_CLOUDFLARE_URL);
  for (const input of [undefined, "", "http://approved.poneglyph.leostera.dev", "https://elsewhere.example", "https://user:secret@approved.poneglyph.leostera.dev", `${target.PONEGLYPH_CLOUDFLARE_URL}?token=secret`, `${target.PONEGLYPH_CLOUDFLARE_URL}/wrong`]) {
    assert.throws(() => deploymentUrl(input));
  }
});

test("smoke verifies original identity/payload and exact typed rows of its own writes", async () => {
  const endpoint = fakeEndpoint(), log = vi.spyOn(console, "log").mockImplementation(() => {});
  await main(target, endpoint.fetcher);
  assert.equal(endpoint.writes.length, 2);
  assert.equal(typeof endpoint.writes[0]?.["clientRequestToken"], "string");
  assert.equal(Object.hasOwn(endpoint.writes[0]!, "txId"), false);
  assert.deepEqual([endpoint.writes[1]?.["facts"], endpoint.writes[1]?.["clientRequestToken"]], [endpoint.writes[0]?.["facts"], endpoint.writes[0]?.["clientRequestToken"]]);
  assert.equal(log.mock.calls.length, 1);
});

test("unchanged row count cannot hide an incorrect acknowledged value", async () => {
  await assert.rejects(main(target, fakeEndpoint(true).fetcher), /exact typed multiset/);
});

test("uncertain transport is surfaced once, not silently retried or counted as abort", async () => {
  let calls = 0;
  await assert.rejects(main(target, async () => { calls++; throw new Error("transport failed"); }), /could not reach/);
  assert.equal(calls, 1);
});

test("built cloud smoke imports without contacting an endpoint", async () => {
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("network forbidden"); });
  const entry = await import(new URL("../dist/main.js", import.meta.url).href);
  assert.equal(typeof entry.main, "function");
  assert.equal(network.mock.calls.length, 0);
});
