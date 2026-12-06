import assert from "node:assert/strict";
import { test } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare, Log, LogLevel } from "miniflare";
import { encodeReadToken, parseReadToken } from "../../src/domain/read-token.js";
import { epochOf, firstTsOf, wallEpoch } from "../../src/storage/keys.js";
import { PRIVATE_DETAIL } from "./support/private-detail.js";

type Receipt = { txId: string; replayed: boolean; readToken: string };
type Answer = { rows: unknown[]; watermark: number; consistency: string; readToken: string; metrics: Record<string, unknown> };

/** A graph's storage, as one service Worker binds it: small partitions and token window, and no index checks. */
const storage = (worker: string) => ({
  PARTITIONS: { type: "durable-object" as const, worker, exportName: "PartitionDO" },
  SHARDS: { type: "durable-object" as const, worker, exportName: "IndexShardDO" },
  ROOTS: { type: "durable-object" as const, worker, exportName: "GraphRootDO" },
  INDEX: { type: "r2" as const },
  INITIAL_PARTITIONS: { type: "text" as const, value: "4" },
  TOKEN_WINDOW_MS: { type: "text" as const, value: "10000" },
  INDEX_CHECK_MS: { type: "text" as const, value: "600000" },
});
const storageExports = {
  PartitionDO: { type: "durable-object" as const, storage: "sqlite" as const },
  IndexShardDO: { type: "durable-object" as const, storage: "sqlite" as const },
  GraphRootDO: { type: "durable-object" as const, storage: "sqlite" as const },
};

// Finite native RPC over real partitions, index shards and R2, with no mocked RpcTarget or transport.
test("graph-scoped native RPC preserves writes and results, reads the caller's writes, and denies ungranted capabilities", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "fatedb-service-test-"));
  let runtime: Miniflare | undefined;
  let complete = false;
  try {
    await build({ absWorkingDir: resolve(import.meta.dirname, "../.."), entryPoints: { service: "src/server/index.ts", faulty: "tests/node/support/faulty-service.ts", driver: "tests/node/support/driver.ts" }, outdir: directory, outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "browser", target: "es2024", external: ["cloudflare:*", "node:*"], conditions: ["workerd", "worker", "browser"] });
    const manifest = async (name: string) => ({ mainModule: "index.mjs", modules: { "index.mjs": { type: "esm" as const, contents: await readFile(resolve(directory, `${name}.mjs`), "utf8") } } });
    const binding = (props?: Record<string, unknown>, worker = "service") => ({ type: "worker" as const, worker, ...(props === undefined ? {} : { props }) });
    const grants = { type: "json" as const, value: { reader: { example: ["read"] }, writer: { example: ["read", "write"], other: ["read", "write"] } } };
    runtime = new Miniflare({ host: "127.0.0.1", port: 0, resourcePersistencePath: resolve(directory, "state"), telemetry: { enabled: false }, log: new Log(LogLevel.WARN), workers: [
      { config: { name: "driver", manifest: await manifest("driver"), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: {
        READER: binding({ clientId: "reader" }), WRITER: binding({ clientId: "writer" }), UNKNOWN: binding({ clientId: "unknown" }), MISSING: binding(),
        MALFORMED: binding({ clientId: "writer", permissions: ["write"] }), NO_STORAGE: binding({ clientId: "reader" }, "no-storage"), FAULTY: binding({ clientId: "writer" }, "faulty"),
      } } },
      { config: { name: "service", manifest: await manifest("service"), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: { ...storage("service"), GRAPH_GRANTS: grants }, exports: storageExports } },
      { config: { name: "faulty", manifest: await manifest("faulty"), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: { ...storage("faulty"), GRAPH_GRANTS: grants }, exports: storageExports } },
      // No storage bindings at all: handle acquisition and denial must still
      // succeed, proving neither path touches durable state.
      { config: { name: "no-storage", manifest: await manifest("service"), compatibilityDate: "2026-10-13", compatibilityFlags: ["nodejs_compat"], env: { GRAPH_GRANTS: { type: "json", value: { reader: { example: ["read"] } } } } } },
    ] });
    await runtime.ready;
    const active = runtime;
    const call = async <T = unknown>(path: string, body?: Record<string, unknown>): Promise<{ status: number; body: T }> => {
      const response = await active.dispatchFetch(`https://driver.test${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
      return { status: response.status, body: JSON.parse(await response.text()) };
    };
    // Every failure is an answer (RFD0015): a plain object that crossed RPC, with the kind of failure.
    const failure = async (path: string) => {
      const response = await call<{ kind: string; message: string; path?: string; offset?: number; retryAfter?: number }>(path);
      assert.equal(response.status, 400, `${path}: ${JSON.stringify(response.body)}`);
      return response.body;
    };
    for (const path of ["/unknown", "/missing", "/malformed", "/forbidden-graph", "/write", "/deny-before-storage", "/one-shot-denied", "/one-shot-unknown"]) {
      assert.equal((await failure(path)).kind, "denied", path);
    }
    assert.equal((await failure("/missing")).message, "this app's binding has no client id: bind the instance with props: { clientId }");
    assert.equal((await failure("/write")).message, "this app's grant for graph example is read only");
    assert.equal((await failure("/unknown")).message, "this app has no grant to read graph example");
    // A caller names the graph and nothing else: more keys make the request invalid, and grant nothing.
    assert.equal((await failure("/raw-selection")).kind, "invalid");
    assert.equal((await failure("/one-shot-forged")).kind, "invalid");
    assert.deepEqual(await call("/identity"), { status: 200, body: { id: "example" } });
    assert.deepEqual(await call("/acquire-only"), { status: 200, body: { id: "example" } });
    // A graph id that is not one still gives a handle, whose operations answer why.
    const notOne = { ok: false, error: { kind: "invalid", path: "graphId", message: "expected a lowercase graph ID using letters, digits, and hyphens" } };
    assert.deepEqual(await call("/not-a-graph"), { status: 200, body: { id: "Not A Graph", query: notOne, write: notOne } });
    const badWrite = await failure("/bad-write");
    assert.equal(badWrite.kind, "invalid");
    assert.equal(badWrite.path, "options.clientRequestToken");

    // Two sessions write the same request at once: one stores it, the other gets the same write,
    // answered once the index covers it, since that session's reads would not find it in a tail.
    const concurrent = await call<Receipt[]>("/parallel-seed");
    assert.equal(concurrent.status, 200, JSON.stringify(concurrent.body));
    const [a, b] = concurrent.body;
    assert.ok(a !== undefined && b !== undefined);
    assert.match(a.txId, /^fatedb:tx:[0-9A-Za-z]{22}$/);
    assert.equal(a.txId, b.txId, "simultaneous identical token requests share one durable outcome");
    assert.deepEqual([a.replayed, b.replayed].sort((x, y) => Number(x) - Number(y)), [false, true]);
    const seeded = await call<Receipt>("/seed"); // a later replay, from a third session
    assert.equal(seeded.status, 200);
    assert.equal(seeded.body.txId, a.txId);
    assert.equal(seeded.body.replayed, true);

    const rows = [
      { E: "test:e", T: "hello" },
      { E: "test:e", T: "hello" },
    ];
    for (const receipt of [a, b, seeded.body]) {
      const title = await call<Answer>("/query", { readToken: receipt.readToken });
      assert.equal(title.status, 200, JSON.stringify(title.body));
      assert.deepEqual(title.body.rows, rows, "every receipt's token reads the write, with duplicate rows from two sources");
      assert.equal(title.body.consistency, "own-writes");
      assert.ok(parseReadToken(title.body.readToken).ok);
      assert.equal(typeof title.body.metrics["totalMs"], "number");
    }
    const integer = await call<Answer>("/integer", { readToken: a.readToken });
    assert.deepEqual(integer.body.rows, [{ Value: { bigint: "9007199254740993" } }], "a number crosses RPC as a bigint, every digit kept");
    const pointed = await call<Answer>("/pointed-join", { readToken: a.readToken });
    assert.equal(pointed.status, 200, JSON.stringify(pointed.body));
    assert.deepEqual(pointed.body.rows, [
      { T: "hello", S: "active" },
      { T: "hello", S: "active" },
    ]);
    const oneShot = await call<Answer>("/one-shot", { readToken: a.readToken });
    assert.equal(oneShot.status, 200, JSON.stringify(oneShot.body));
    assert.deepEqual(oneShot.body.rows, pointed.body.rows);

    const snapshot = await call<Answer>("/query", { readToken: a.readToken, consistency: "snapshot" });
    assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
    const write = parseReadToken(a.readToken);
    assert.ok(write.ok);
    assert.ok(snapshot.body.watermark >= epochOf(write.value.after), "a snapshot read waits for the watermark to pass the caller's writes");
    assert.deepEqual(snapshot.body.rows, rows);

    const change = await call<Receipt>("/change-pointed", { readToken: a.readToken });
    assert.equal(change.status, 200, JSON.stringify(change.body));
    const changed = await call<Answer>("/one-shot", { readToken: change.body.readToken });
    assert.deepEqual(changed.body.rows, [
      { T: "hello", S: "inactive" },
      { T: "hello", S: "inactive" },
    ], "a retraction stamped after the read it followed wins");

    const own = await call<{ read: Answer }>("/own-writes");
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(own.body.read.rows, [{ T: "fresh" }], "a handle reads its own writes");

    const schema = await call<{ fields: { field: string; valueTags: string[] }[]; watermark: number; readToken: string }>("/schema", { readToken: a.readToken });
    assert.equal(schema.status, 200, JSON.stringify(schema.body));
    const observed = schema.body;
    assert.ok(observed.fields.some((field) => field.field === "test:title" && field.valueTags.includes("text")));
    assert.ok(observed.fields.some((field) => field.field === "test:bytes" && field.valueTags.includes("number")));
    assert.equal(typeof observed.watermark, "number");

    const invalid = await failure("/bad-query");
    assert.equal(invalid.kind, "invalid");
    assert.equal(typeof invalid.offset, "number");
    assert.equal((await call("/second")).status, 200); // the same request token on another graph, with other facts
    const isolated = await call<Answer>("/query", { readToken: a.readToken });
    assert.deepEqual(isolated.body.rows, rows, "no cross-graph leak");
    const many = await call<{ answers: Array<{ rows: unknown[] }> }>("/query-many", { readToken: a.readToken });
    assert.equal(many.status, 200, JSON.stringify(many.body));
    assert.equal(many.body.answers.length, 2, "queryMany returns one answer per query over RPC");
    assert.ok((many.body.answers[0]?.rows.length ?? 0) >= 1, "first queryMany answer has matching rows");
    assert.ok((many.body.answers[1]?.rows.length ?? 0) >= 1, "second queryMany answer has matching rows");
    const typed = await call("/typed");
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    assert.deepEqual(typed.body, {
      row: { E: "test:t", Count: { bigint: (2n ** 70n).toString() }, Price: "19.9", At: { date: "1997-07-22T00:00:00.000Z" }, Raw: { bytes: [1, 2] }, Done: true },
      left: {},
    }, "values cross RPC as JavaScript values, and written back retract the same facts");
    assert.deepEqual(await failure("/conflict"), { kind: "conflict", message: "client request token was used with different facts" });

    // A storage failure crosses RPC as the instance's own message, never with the backend's detail.
    const faultyWrite = await call("/faulty-write");
    assert.deepEqual(faultyWrite, { status: 400, body: {
      kind: "unavailable", message: "storage failed; the write may have been stored: replay it with the same client request token and facts", retryAfter: 1,
    } });
    const tail = encodeReadToken({ session: "faulty-session", after: firstTsOf(wallEpoch(Date.now())), watermark: 0, partitions: [0] });
    const faultyRead = await call("/faulty-read", { readToken: tail });
    assert.deepEqual(faultyRead, { status: 400, body: { kind: "unavailable", message: "storage failed; try the read again", retryAfter: 1 } });
    assert.ok(!JSON.stringify([faultyWrite, faultyRead]).includes(PRIVATE_DETAIL));

    const service = await active.getWorker("service");
    for (const path of ["/v1/graphs/example/query", "/v1/graphs/example/transactions", "/v1/graphs/example/status"]) {
      const response = await service.fetch(`https://private.test${path}`, { method: "POST", body: "{}" });
      assert.equal(response.status, 404, `${path} is not served over HTTP`); await response.text();
    }
    complete = true;
  } finally {
    if (runtime !== undefined) await runtime.dispose();
    if (complete) await rm(directory, { recursive: true, force: true });
    else console.error(JSON.stringify({ event: "incomplete-service-test", directory }));
  }
}, 120_000);
