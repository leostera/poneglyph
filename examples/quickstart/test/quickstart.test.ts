import assert from "node:assert/strict";
import { test } from "vitest";
import { accessHeaders, appUrl, smoke } from "../scripts/smoke.ts";
import { startQuickstart } from "./runtime.ts";

test("the app reads its own write, a retry answers with it, and the index then has it", { timeout: 60_000 }, async () => {
  await using app = await startQuickstart({ quickstart: { "release-assistant": ["read", "write"] } });
  const report = await smoke({ url: app.url, indexTimeoutMs: 20_000 });
  assert.match(report.txId, /^poneglyph:tx:[0-9A-Za-z]{22}$/);
  assert.equal(report.replayed, false);
  assert.ok(report.watermark > 0, "the index read is at a watermark past the write");
});

test("an app without a grant for the graph is refused", { timeout: 60_000 }, async () => {
  await using app = await startQuickstart({ quickstart: { "another-graph": ["read", "write"] } });
  const response = await fetch(new URL("/release", app.url), { method: "POST" });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "this app has no grant to read graph release-assistant", kind: "denied" });
});

test("the smoke takes only an explicit https origin, or http on this machine, and both halves of a service token", () => {
  assert.equal(appUrl("https://quickstart.example.com").origin, "https://quickstart.example.com");
  assert.equal(appUrl("http://127.0.0.1:8787").origin, "http://127.0.0.1:8787");
  for (const input of [undefined, "", "http://quickstart.example.com", "https://user:pass@quickstart.example.com", "https://quickstart.example.com/release", "https://quickstart.example.com/?token=1"]) {
    assert.throws(() => appUrl(input), TypeError, String(input));
  }
  assert.deepEqual(accessHeaders({}), {});
  assert.deepEqual(accessHeaders({ CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "secret" }), { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "secret" });
  assert.throws(() => accessHeaders({ CF_ACCESS_CLIENT_ID: "id.access" }), TypeError);
});
