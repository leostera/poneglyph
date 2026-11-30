import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "vitest";
import { accessHeaders, appUrl, nextMessage, passphraseOf, smoke, type Socket } from "../scripts/smoke.ts";
import { PASSPHRASE, startTodo } from "./runtime.ts";

test("two pages share the list: a move reaches both, its mover reads it at once, and a snapshot read converges", { timeout: 60_000 }, async () => {
  await using app = await startTodo();
  const report = await smoke({ url: app.url, passphrase: PASSPHRASE });
  assert.equal(report["unauthenticatedRead"], 401);
  assert.equal(report["wrongPassphrase"], 401);
  assert.equal(report["unauthenticatedWebSocket"], 401);
  assert.equal(report["pagesInvalidated"], 2);
  assert.match(String(report["move"]), /^poneglyph:tx:[0-9A-Za-z]{22}$/);
});

test("the API refuses cross-origin writes and sockets and bad consistencies, and serves no graph routes", { timeout: 60_000 }, async () => {
  await using app = await startTodo();
  const login = await fetch(new URL("/api/todo/login", app.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: PASSPHRASE }) });
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(login.ok && cookie !== undefined);
  const crossOrigin = await fetch(new URL("/api/todo/tasks", app.url), {
    method: "POST", headers: { cookie, origin: "https://attacker.example", "content-type": "application/json" },
    body: JSON.stringify({ title: "forbidden", list: "todo:list:todo" }),
  });
  assert.equal(crossOrigin.status, 403);
  const graphRoute = await fetch(new URL("/v1/graphs/shared-todo/query", app.url), {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ query: "schema:name(E, N)" }),
  });
  assert.equal(graphRoute.status, 404, "the instance has no HTTP routes, and the app serves none for it");
  const badConsistency = await fetch(new URL("/api/todo/snapshot", app.url), { headers: { cookie, "poneglyph-consistency": "eventually" } });
  assert.equal(badConsistency.status, 400);
  const WebSocketClient = createRequire(import.meta.url)("ws") as new (url: string, options: { headers: Record<string, string> }) => Socket;
  const socket = new WebSocketClient(new URL("/api/todo/ws", app.url).toString().replace(/^http/, "ws"), { headers: { cookie, Origin: "https://attacker.example" } });
  const status = await new Promise<number>((resolve, reject) => {
    socket.once("unexpected-response", (_request, response) => { response.resume(); socket.terminate(); resolve(response.statusCode ?? 0); });
    socket.once("error", reject);
  });
  assert.equal(status, 403);
});

function emitter(): Socket & EventEmitter {
  return Object.assign(new EventEmitter(), { close() {}, terminate() {} });
}

test("an invalidation decodes from UTF-8 and its waiter removes every listener it added", async () => {
  const socket = emitter(), pending = nextMessage(socket);
  const event = { type: "invalidate", graphId: "shared-todo", txId: "poneglyph:tx:test-move" };
  socket.emit("message", Buffer.from(JSON.stringify(event)));
  assert.deepEqual(await pending, event);
  for (const name of ["message", "error", "close"]) assert.equal(socket.listenerCount(name), 0);
  for (const frame of ["{", "null", "[]", "1"]) {
    const other = emitter(), waiting = nextMessage(other);
    other.emit("message", frame);
    await assert.rejects(waiting);
  }
  for (const name of ["error", "close"] as const) {
    const other = emitter(), waiting = nextMessage(other), error = new Error("original socket error");
    other.emit(name, error);
    await assert.rejects(waiting, name === "error" ? error : /closed before/);
    for (const listener of ["message", "error", "close"]) assert.equal(other.listenerCount(listener), 0);
  }
});

test("the smoke takes only an explicit https origin, or http on this machine, both halves of a service token, and a passphrase", () => {
  assert.equal(appUrl("https://todo.example.com").origin, "https://todo.example.com");
  assert.equal(appUrl("http://localhost:5173").origin, "http://localhost:5173");
  for (const input of [undefined, "", "http://todo.example.com", "https://user:pass@todo.example.com", "https://todo.example.com/todo", "https://todo.example.com/#x"]) {
    assert.throws(() => appUrl(input), TypeError, String(input));
  }
  assert.deepEqual(accessHeaders({}), {});
  assert.throws(() => accessHeaders({ CF_ACCESS_CLIENT_SECRET: "secret" }), TypeError);
  assert.throws(() => passphraseOf({}), /PONEGLYPH_TODO_PASSPHRASE/);
  assert.equal(passphraseOf({ PONEGLYPH_TODO_PASSPHRASE: "shared" }), "shared");
});
