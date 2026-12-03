import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { describe, expect, test } from "vitest";
import { poneglyph, toJsonValue } from "../../src/cloudflare.js";
import {
  projectionEntityKey, type ProjectionDeadLetter, type ProjectionDelivery, type ProjectionState,
} from "../../src/domain/projection.js";
import { parseProjectionsConfig } from "../../src/projection-config.js";
import { SCHEMA } from "../../src/domain/vocabulary.js";

describe("poneglyph({ projections }) config validation & bindings", () => {
  test("wires ProjectionDO, PROJECTIONS_CONFIG, and deduplicated worker/R2 sink bindings", () => {
    const worker = poneglyph({
      name: "my-db",
      entrypoint: "./index.ts",
      grants: { app: { "*": ["read", "write"] } },
      projections: {
        "crew-rpc": {
          graph: "onepiece",
          select: { entityKind: "onepiece:class:crew", fields: ["onepiece:bounty"] },
          sink: { kind: "worker", worker: "crew-projector", entrypoint: "CrewProjector" },
          batch: { maxEntities: 50 },
          retry: { maxAttempts: 4, initialBackoffMs: 500, maxBackoffMs: 10_000 },
        },
        "crew-rpc-2": {
          graph: ["onepiece", "marine"],
          sink: { kind: "worker", worker: "crew-projector", entrypoint: "CrewProjector" },
        },
        "entities-r2": {
          graph: "*",
          select: { where: "app:status(E, 'active')" },
          sink: { kind: "r2", bucket: "my-export-bucket", prefix: "v1/" },
          deadLetter: false,
          autoStart: false,
        },
      },
    });

    expect(worker.exports.ProjectionDO).toEqual({ type: "durable-object", storage: "sqlite" });
    expect(worker.env.PROJECTIONS).toEqual({ type: "durable-object", worker: "my-db", exportName: "ProjectionDO" });
    expect(worker.env["PROJECTION_WORKER_0"]).toEqual({ type: "worker", worker: "crew-projector", exportName: "CrewProjector" });
    // Shared worker + entrypoint is deduplicated onto the same binding.
    expect(worker.env["PROJECTION_WORKER_1"]).toBeUndefined();
    expect(worker.env["PROJECTION_R2_0"]).toEqual({ type: "r2", name: "my-export-bucket" });
    const cfgValue: readonly { select: { whereEntityVar: string | null; whereFields: readonly string[] } }[] = Object.assign({ v: structuredClone(worker.env.PROJECTIONS_CONFIG?.value ?? []) }).v;
    expect(cfgValue.length).toBe(3);
    expect(cfgValue[2]?.select.whereEntityVar).toBe("E");
    expect(cfgValue[2]?.select.whereFields).toEqual(["app:status"]);
  });

  test("rejects malformed projection configs with clear RangeErrors", () => {
    const bad = (projections: unknown) => () => poneglyph(Object.assign({ name: "my-db", entrypoint: "./index.ts", projections }));
    expect(bad({ "Bad Name": { graph: "g", sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: ["*", "g"], sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "Not A Graph", sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", select: { fields: ["not-a-uri"] }, sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", select: { where: "not valid datalog" }, sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", select: { where: "app:a('x', 'y')" }, sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", sink: { kind: "r2", bucket: "ab" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", sink: { kind: "r2", bucket: "abc", prefix: "../escape" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", sink: { kind: "worker", worker: "BAD_WORKER" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", batch: { maxEntities: 0 }, sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
    expect(bad({ p: { graph: "g", retry: { maxAttempts: 0 }, sink: { kind: "r2", bucket: "abc" } } })).toThrow(RangeError);
  });

  test("formats deterministic R2 keys as entities/{ns}/{kind}/{id}.json by default", () => {
    expect(projectionEntityKey("entities/", "onepiece", "onepiece:character:luffy"))
      .toBe("entities/onepiece/character/luffy.json");
    expect(projectionEntityKey("entities/", "onepiece", "character:luffy"))
      .toBe("entities/onepiece/character/luffy.json");
    expect(projectionEntityKey("entities/", "onepiece", "luffy"))
      .toBe("entities/onepiece/entity/luffy.json");
    expect(projectionEntityKey("entities/", "onepiece", "https://example.com/crew/luffy"))
      .toBe("entities/onepiece/entity/https%3A%2F%2Fexample.com%2Fcrew%2Fluffy.json");
    expect(projectionEntityKey("", "onepiece", "onepiece:crew:straw-hat"))
      .toBe("onepiece/crew/straw-hat.json");
  });
});

test("cross-Worker RPC projection sink delivers batches, retries failures, dead-letters, and replays", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-proj-rpc-"));
  let runtime: Miniflare | undefined;
  try {
    const pkgDir = resolve(import.meta.dirname, "../..");
    await build({
      absWorkingDir: pkgDir,
      entryPoints: {
        service: "src/server/index.ts",
        sink: "tests/node/support/projection-sink.ts",
      },
      outdir: directory,
      outExtension: { ".js": ".mjs" },
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2024",
      external: ["cloudflare:*", "node:*"],
      conditions: ["workerd", "worker", "browser"],
    });

    const parsed = parseProjectionsConfig({
      "crew-dlq": {
        graph: "onepiece",
        select: { entityKind: "onepiece:class:crew" },
        sink: { kind: "worker", worker: "sink", entrypoint: "TestProjectionSink" },
        retry: { maxAttempts: 2, initialBackoffMs: 100, maxBackoffMs: 200 },
        deadLetter: true,
      },
      "crew-nodlq": {
        graph: "marine",
        sink: { kind: "worker", worker: "sink", entrypoint: "TestProjectionSink" },
        retry: { maxAttempts: 2, initialBackoffMs: 100, maxBackoffMs: 200 },
        deadLetter: false,
      },
    });

    // Build a tiny driver Worker that talks to service RPC + ProjectionDO admin directly.
    const driverCode = `
      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          if (url.pathname === "/write" && request.method === "POST") {
            const { graphId, facts } = await request.json();
            using graph = await env.SERVICE.getGraph({ graphId });
            return Response.json(await graph.transact(facts));
          }
          if (url.pathname === "/query" && request.method === "POST") {
            const { graphId, query } = await request.json();
            return Response.json(await env.SERVICE.query({ graphId, query }));
          }
          if (url.pathname === "/proj" && request.method === "POST") {
            const { graph, projection, op, arg } = await request.json();
            const stub = env.PROJECTIONS.get(env.PROJECTIONS.idFromName(graph + "/projection/" + projection));
            const res = await stub[op]({ graph, projection, ...(arg ?? {}) });
            return Response.json(res ?? { ok: true });
          }
          if (url.pathname.startsWith("/sink/")) {
            const sub = new URL(url.pathname.slice("/sink".length) + url.search, "https://sink.internal");
            return env.SINK.fetch(new Request(sub, request));
          }
          return new Response("not found", { status: 404 });
        }
      };
    `;

    const loadModule = async (name: string) => ({
      mainModule: "index.mjs",
      modules: { "index.mjs": { type: "esm" as const, contents: await readFile(resolve(directory, `${name}.mjs`), "utf8") } },
    });

    runtime = new Miniflare({
      host: "127.0.0.1",
      port: 0,
      resourcePersistencePath: resolve(directory, "state"),
      telemetry: { enabled: false },
      log: new Log(LogLevel.WARN),
      workers: [
        {
          config: {
            name: "driver",
            manifest: { mainModule: "index.mjs", modules: { "index.mjs": { type: "esm", contents: driverCode } } },
            compatibilityDate: "2026-10-13",
            compatibilityFlags: ["nodejs_compat"],
            env: {
              SERVICE: { type: "worker", worker: "service", props: { clientId: "writer" } },
              SINK: { type: "worker", worker: "sink" },
              PROJECTIONS: { type: "durable-object", worker: "service", exportName: "ProjectionDO" },
            },
          },
        },
        {
          config: {
            name: "service",
            manifest: await loadModule("service"),
            compatibilityDate: "2026-10-13",
            compatibilityFlags: ["nodejs_compat"],
            env: {
              PARTITIONS: { type: "durable-object", worker: "service", exportName: "PartitionDO" },
              SHARDS: { type: "durable-object", worker: "service", exportName: "IndexShardDO" },
              ROOTS: { type: "durable-object", worker: "service", exportName: "GraphRootDO" },
              PROJECTIONS: { type: "durable-object", worker: "service", exportName: "ProjectionDO" },
              INDEX: { type: "r2" },
              GRAPH_GRANTS: { type: "json", value: { writer: { "*": ["read", "write"] } } },
              PROJECTIONS_CONFIG: { type: "json", value: toJsonValue(parsed.configs) },
              PROJECTION_WORKER_0: { type: "worker", worker: "sink", exportName: "TestProjectionSink" },
              INITIAL_PARTITIONS: { type: "text", value: "1" },
              TOKEN_WINDOW_MS: { type: "text", value: "10000" },
              INDEX_CHECK_MS: { type: "text", value: "600000" },
            },
            exports: {
              PartitionDO: { type: "durable-object", storage: "sqlite" },
              IndexShardDO: { type: "durable-object", storage: "sqlite" },
              GraphRootDO: { type: "durable-object", storage: "sqlite" },
              ProjectionDO: { type: "durable-object", storage: "sqlite" },
            },
          },
        },
        {
          config: {
            name: "sink",
            manifest: await loadModule("sink"),
            compatibilityDate: "2026-10-13",
            compatibilityFlags: ["nodejs_compat"],
            exports: {
              TestProjectionSink: { type: "worker" },
            },
          },
        },
      ],
    });
    await runtime.ready;
    const mf = runtime;

    const driver = async <T>(path: string, body: unknown): Promise<T> => {
      const res = await mf.dispatchFetch(`https://driver.test${path}`, { method: "POST", body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return JSON.parse(await res.text());
    };
    const sinkCall = async <T>(path: string, body?: unknown): Promise<T> => {
      const res = await mf.dispatchFetch(`https://driver.test/sink${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return JSON.parse(await res.text());
    };
    const waitUntil = async (fn: () => Promise<boolean>, label: string, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`timed out waiting for ${label}`);
    };

    // 1. Live delivery over real Workers RPC service binding, with transient 1st-attempt failure -> retry succeeds!
    await sinkCall("/fail", { count: 1 });
    const w1 = await driver<{ ok: boolean }>("/write", {
      graphId: "onepiece",
      facts: [
        { source: "app:test", entity: "onepiece:luffy", field: SCHEMA.type, value: { type: "reference", value: "onepiece:class:crew" } },
        { source: "app:test", entity: "onepiece:luffy", field: "onepiece:name", value: { type: "text", value: "Luffy" } },
      ],
    });
    assert.equal(w1.ok, true);

    await waitUntil(async () => {
      const got = await sinkCall<ProjectionDelivery[]>("/deliveries");
      return got.some((d) => d.projection === "crew-dlq" && d.entities.includes("onepiece:luffy"));
    }, "initial RPC delivery after transient retry");

    const st1 = await driver<ProjectionState>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "status" });
    expect(st1.counters.deliveredBatches).toBeGreaterThanOrEqual(1);
    expect(st1.counters.failedDeliveries).toBeGreaterThanOrEqual(1);
    expect(st1.counters.deadLetters).toBe(0);

    // 2. Persistent sink failure -> exhausts maxAttempts (2) -> parks batch in dead_letters!
    await sinkCall("/fail", { always: true });
    await driver("/write", {
      graphId: "onepiece",
      facts: [
        { source: "app:test", entity: "onepiece:zoro", field: SCHEMA.type, value: { type: "reference", value: "onepiece:class:crew" } },
      ],
    });

    await waitUntil(async () => {
      const dlq = await driver<ProjectionDeadLetter[]>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "deadLetters" });
      return dlq.some((d) => d.entities.includes("onepiece:zoro"));
    }, "dead-lettering zoro batch");

    const dlq = await driver<ProjectionDeadLetter[]>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "deadLetters" });
    const zoroDlq = dlq.find((d) => d.entities.includes("onepiece:zoro"));
    if (zoroDlq === undefined) throw new Error("expected zoro dead letter");
    expect(zoroDlq.attempts).toBe(2);
    expect(zoroDlq.lastError).toContain("sink worker exploded");

    // 3. Sink recovers -> replayDeadLetters delivers zoro with reason "replay" and clears DLQ!
    await sinkCall("/fail", { always: false, count: 0 });
    const replayed = await driver<{ replayed: number }>("/proj", {
      graph: "onepiece", projection: "crew-dlq", op: "replayDeadLetters", arg: { deliveryIds: [zoroDlq.deliveryId] },
    });
    expect(replayed.replayed).toBe(1);

    await waitUntil(async () => {
      const got = await sinkCall<ProjectionDelivery[]>("/deliveries");
      return got.some((d) => d.reason === "replay" && d.entities.includes("onepiece:zoro"));
    }, "replayed zoro delivery");

    const dlqAfter = await driver<ProjectionDeadLetter[]>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "deadLetters" });
    expect(dlqAfter.length).toBe(0);

    // 4. deadLetter: false -> enters "error" status after maxAttempts, then recovers on start()!
    await sinkCall("/fail", { always: true });
    await driver("/write", {
      graphId: "marine",
      facts: [{ source: "app:test", entity: "marine:garp", field: "marine:rank", value: { type: "text", value: "Vice Admiral" } }],
    });
    await waitUntil(async () => {
      const st = await driver<ProjectionState>("/proj", { graph: "marine", projection: "crew-nodlq", op: "status" });
      return st.status === "error";
    }, "crew-nodlq entering error state");

    await sinkCall("/fail", { always: false, count: 0 });
    await driver("/proj", { graph: "marine", projection: "crew-nodlq", op: "start" });
    await waitUntil(async () => {
      const got = await sinkCall<ProjectionDelivery[]>("/deliveries");
      return got.some((d) => d.projection === "crew-nodlq" && d.entities.includes("marine:garp"));
    }, "crew-nodlq recovery delivery after start()");

    // 5. discardDeadLetters permanently removes a dead-lettered batch without re-delivering it.
    await sinkCall("/fail", { always: true });
    await driver("/write", {
      graphId: "onepiece",
      facts: [{ source: "app:test", entity: "onepiece:nami", field: SCHEMA.type, value: { type: "reference", value: "onepiece:class:crew" } }],
    });
    await waitUntil(async () => {
      const dlq2 = await driver<ProjectionDeadLetter[]>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "deadLetters" });
      return dlq2.some((d) => d.entities.includes("onepiece:nami"));
    }, "dead-lettering nami batch");

    const dlq2 = await driver<ProjectionDeadLetter[]>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "deadLetters" });
    const namiDlq = dlq2.find((d) => d.entities.includes("onepiece:nami"));
    if (namiDlq === undefined) throw new Error("expected nami dead letter");
    const discarded = await driver<{ discarded: number }>("/proj", {
      graph: "onepiece", projection: "crew-dlq", op: "discardDeadLetters", arg: { deliveryIds: [namiDlq.deliveryId] },
    });
    expect(discarded.discarded).toBe(1);
    const dlqFinal = await driver<ProjectionDeadLetter[]>("/proj", { graph: "onepiece", projection: "crew-dlq", op: "deadLetters" });
    expect(dlqFinal.length).toBe(0);
  } finally {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}, 40_000);
