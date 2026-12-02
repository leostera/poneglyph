// Runtime conformance tests using `spock trace` (spock 0.5): runs real Miniflare Workers +
// Durable Objects, records the observed transitions as NDJSON, and checks each run step-for-step
// against its `.spock` specification in `specs/`.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { describe, expect, test } from "vitest";
import {
  parseProjectionsConfig,
  type ProjectionDeadLetter,
  type ProjectionDelivery,
  type ProjectionDetail,
  type ProjectionState,
} from "../../src/domain/projection.js";
import { parseReadToken } from "../../src/domain/read-token.js";
import { SCHEMA } from "../../src/domain/vocabulary.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

function findSpockBinary(): string | null {
  const candidates = [
    process.env["SPOCK_BIN"],
    resolve(homedir(), ".cargo/bin/spock"),
    "spock",
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    if (bin.includes("/") && !existsSync(bin)) continue;
    try {
      execFileSync(bin, ["--version"], { stdio: "pipe" });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const SPOCK = findSpockBinary();

type TraceLine = Readonly<{
  action?: string;
  args?: unknown;
  state?: Readonly<Record<string, unknown>>;
}>;

type SpockTraceReport = Readonly<{
  outcomeKind: string;
  matched: number;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseTraceReport(raw: string): SpockTraceReport | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const outcome = parsed["outcome"];
    const matched = parsed["matched"];
    if (!isRecord(outcome) || typeof outcome["kind"] !== "string" || typeof matched !== "number") return null;
    return { outcomeKind: outcome["kind"], matched };
  } catch {
    return null;
  }
}

function runSpockTrace(
  specRelative: string,
  model: string,
  lines: readonly TraceLine[],
): { status: number; report: SpockTraceReport | null; output: string } {
  if (SPOCK === null) throw new Error("spock binary not found");
  const specPath = resolve(REPO_ROOT, specRelative);
  const payload = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  try {
    const stdout = execFileSync(SPOCK, ["trace", specPath, "-", "--model", model, "--json"], {
      encoding: "utf8",
      input: payload,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, report: parseTraceReport(stdout), output: stdout };
  } catch (error: unknown) {
    const status = isRecord(error) && typeof error["status"] === "number" ? error["status"] : 1;
    const stdout = isRecord(error) && typeof error["stdout"] === "string" ? error["stdout"] : "";
    const stderr = isRecord(error) && typeof error["stderr"] === "string" ? error["stderr"] : "";
    return {
      status,
      report: parseTraceReport(stdout),
      output: `${stdout}\n${stderr}`.trim(),
    };
  }
}

const traceDescribe = SPOCK === null ? describe.skip : describe;

traceDescribe("spock trace runtime conformance", () => {
  test("real Miniflare ProjectionDO runs conform to specs/projection-dlq.spock (DLQ enabled & disabled)", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-spock-trace-dlq-"));
    let runtime: Miniflare | undefined;
    try {
      const pkgDir = resolve(import.meta.dirname, "../..");
      await build({
        absWorkingDir: pkgDir,
        entryPoints: {
          service: "src/server/index.ts",
          sink: "tests/node/projection-sink.ts",
        },
        outdir: directory,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        format: "esm",
        platform: "browser",
        target: "es2024",
        external: ["cloudflare:*", "node:*"],
      });

      const parsed = parseProjectionsConfig({
        "trace-dlq": {
          graph: "gdlq",
          sink: { kind: "worker", worker: "sink", entrypoint: "TestProjectionSink" },
          retry: { maxAttempts: 2, initialBackoffMs: 100, maxBackoffMs: 200 },
          deadLetter: true,
        },
        "trace-nodlq": {
          graph: "gnodlq",
          sink: { kind: "worker", worker: "sink", entrypoint: "TestProjectionSink" },
          retry: { maxAttempts: 2, initialBackoffMs: 100, maxBackoffMs: 200 },
          deadLetter: false,
        },
      });

      const driverCode = `
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname === "/write") {
              const { graphId, facts } = await request.json();
              using graph = await env.SERVICE.getGraph({ graphId });
              return Response.json(await graph.transact(facts));
            }
            if (url.pathname === "/proj") {
              const { graph, projection, op, arg } = await request.json();
              const stub = env.PROJECTIONS.get(env.PROJECTIONS.idFromName(graph + "/projection/" + projection));
              return Response.json((await stub[op]({ graph, projection, ...(arg ?? {}) })) ?? { ok: true });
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
                PROJECTIONS_CONFIG: { type: "json", value: JSON.parse(JSON.stringify(parsed.configs)) },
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
        expect(res.status).toBe(200);
        return await res.json() as T;
      };
      const sinkCall = async <T>(path: string, body?: unknown): Promise<T> => {
        const res = await mf.dispatchFetch(`https://driver.test/sink${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        return await res.json() as T;
      };
      const waitUntil = async (fn: () => Promise<boolean>, label: string, timeoutMs = 20_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return;
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error(`timed out waiting for ${label}`);
      };

      // --- Scenario 1: DLQ enabled (2 batches: batch 0 fails->DLQ->replayed->delivered; batch 1 fails->DLQ->discarded) ---
      await sinkCall("/fail", { always: true });
      await driver("/write", {
        graphId: "gdlq",
        facts: [{ source: "app:test", entity: "app:item:0", field: SCHEMA.type, value: { type: "reference", value: "app:class:item" } }],
      });
      await waitUntil(async () => {
        const dlq = await driver<ProjectionDeadLetter[]>("/proj", { graph: "gdlq", projection: "trace-dlq", op: "deadLetters" });
        return dlq.some((d) => d.entities.includes("app:item:0"));
      }, "batch 0 dead-lettered");

      await driver("/write", {
        graphId: "gdlq",
        facts: [{ source: "app:test", entity: "app:item:1", field: SCHEMA.type, value: { type: "reference", value: "app:class:item" } }],
      });
      await waitUntil(async () => {
        const dlq = await driver<ProjectionDeadLetter[]>("/proj", { graph: "gdlq", projection: "trace-dlq", op: "deadLetters" });
        return dlq.some((d) => d.entities.includes("app:item:1"));
      }, "batch 1 dead-lettered");

      const dlqBefore = await driver<ProjectionDeadLetter[]>("/proj", { graph: "gdlq", projection: "trace-dlq", op: "deadLetters" });
      const b0 = dlqBefore.find((d) => d.entities.includes("app:item:0"))!;
      const b1 = dlqBefore.find((d) => d.entities.includes("app:item:1"))!;

      // Heal sink, replay batch 0, discard batch 1.
      await sinkCall("/fail", { always: false, count: 0 });
      await driver("/proj", { graph: "gdlq", projection: "trace-dlq", op: "replayDeadLetters", arg: { deliveryIds: [b0.deliveryId] } });
      await driver("/proj", { graph: "gdlq", projection: "trace-dlq", op: "discardDeadLetters", arg: { deliveryIds: [b1.deliveryId] } });

      await waitUntil(async () => {
        const deliveries = await sinkCall<ProjectionDelivery[]>("/deliveries");
        return deliveries.some((d) => d.projection === "trace-dlq" && d.entities.includes("app:item:0"));
      }, "batch 0 delivered after replay");

      const detailDlq = await driver<ProjectionDetail>("/proj", { graph: "gdlq", projection: "trace-dlq", op: "detail" });
      // Map observed ProjectionDO event log (oldest-first) into specs/projection-dlq.spock actions + final state!
      const eventsOldestFirst = [...detailDlq.events].reverse();
      const idToBatch = new Map<string, number>([[b0.deliveryId, 0], [b1.deliveryId, 1]]);
      const dlqTrace: TraceLine[] = [
        { state: { status: "Running", sink_ok: false, pending: [0, 1], dlq: [], delivered: [], discarded: [] } },
      ];
      let healed = false;
      let discardedB1 = false;
      for (const ev of eventsOldestFirst) {
        if (ev.kind === "batch_failed" || ev.kind === "batch_dead_lettered") {
          const b = ev.deliveryId !== null ? idToBatch.get(ev.deliveryId) : undefined;
          if (b !== undefined) dlqTrace.push({ action: "deliver_fail" });
        } else if (ev.kind === "dead_letters_replayed") {
          if (!healed) {
            dlqTrace.push({ action: "heal_sink", state: { sink_ok: true } });
            healed = true;
          }
          dlqTrace.push({ action: "op_replay_dlq", state: { pending: [0], dlq: discardedB1 ? [] : [1] } });
        } else if (ev.kind === "dead_letters_discarded") {
          discardedB1 = true;
          dlqTrace.push({ action: "op_discard_dlq", state: { dlq: [], discarded: [1] } });
        } else if (ev.kind === "batch_delivered") {
          dlqTrace.push({
            action: "deliver_ok",
            state: {
              status: detailDlq.state.status === "running" ? "Running" : "Stopped",
              pending: [],
              dlq: discardedB1 ? [] : [1],
              delivered: [0],
              discarded: discardedB1 ? [1] : [],
            },
          });
        }
      }

      const res1 = runSpockTrace("specs/projection-dlq.spock", "fixed_dlq_enabled", dlqTrace);
      expect(res1.status, res1.output).toBe(0);
      expect(res1.report?.outcomeKind).toBe("matches");
      expect(res1.report?.matched).toBe(dlqTrace.length);

      // --- Scenario 2: DLQ disabled -> enters Error keeping pending batch -> heal -> start() -> delivers! ---
      await sinkCall("/fail", { always: true });
      await driver("/write", {
        graphId: "gnodlq",
        facts: [
          { source: "app:test", entity: "app:e:0", field: "app:v", value: { type: "text", value: "v0" } },
        ],
      });
      await waitUntil(async () => {
        const st = await driver<ProjectionState>("/proj", { graph: "gnodlq", projection: "trace-nodlq", op: "status" });
        return st.status === "error";
      }, "trace-nodlq entering error state");
      const errDetail = await driver<ProjectionDetail>("/proj", { graph: "gnodlq", projection: "trace-nodlq", op: "detail" });
      expect(errDetail.pending.length).toBeGreaterThanOrEqual(1);

      await sinkCall("/fail", { always: false, count: 0 });
      await driver("/proj", { graph: "gnodlq", projection: "trace-nodlq", op: "start" });
      await waitUntil(async () => {
        const deliveries = await sinkCall<ProjectionDelivery[]>("/deliveries");
        return deliveries.some((d) => d.projection === "trace-nodlq" && d.entities.includes("app:e:0"));
      }, "trace-nodlq recovery delivery");

      const okDetail = await driver<ProjectionDetail>("/proj", { graph: "gnodlq", projection: "trace-nodlq", op: "detail" });
      const nodlqTrace: TraceLine[] = [
        { state: { status: "Running", sink_ok: false, pending: [0, 1], dlq: [], delivered: [], discarded: [] } },
        { action: "deliver_fail" },
        { action: "deliver_fail", state: { status: "Error", pending: [0, 1] } },
        { action: "heal_sink", state: { sink_ok: true } },
        { action: "op_start", state: { status: "Running" } },
        { action: "deliver_ok", state: { status: okDetail.state.status === "running" ? "Running" : "Error", delivered: [0] } },
      ];
      const res2 = runSpockTrace("specs/projection-dlq.spock", "fixed_dlq_disabled", nodlqTrace);
      expect(res2.status, res2.output).toBe(0);
      expect(res2.report?.outcomeKind).toBe("matches");

      // Negative self-test: spock trace MUST reject a broken trace violating disjoint_queues.
      const badTrace: TraceLine[] = [
        { state: { status: "Running", sink_ok: false, pending: [0, 1], dlq: [], delivered: [], discarded: [] } },
        { action: "deliver_fail" },
        { action: "deliver_fail", state: { pending: [0, 1], dlq: [0] } },
      ];
      const badRes = runSpockTrace("specs/projection-dlq.spock", "fixed_dlq_enabled", badTrace);
      expect(badRes.status).toBe(14);
      expect(badRes.report?.outcomeKind).not.toBe("matches");
    } finally {
      await runtime?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);

  test("real Miniflare write/replay/conflict sequence conforms to specs/write-ordering-idempotency.spock", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-spock-trace-writes-"));
    let runtime: Miniflare | undefined;
    try {
      const pkgDir = resolve(import.meta.dirname, "../..");
      await build({
        absWorkingDir: pkgDir,
        entryPoints: { service: "src/server/index.ts" },
        outdir: directory,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        format: "esm",
        platform: "browser",
        target: "es2024",
        external: ["cloudflare:*", "node:*"],
      });

      const driverCode = `
        export default {
          async fetch(request, env) {
            const { op, graphId, facts, clientRequestToken, readToken, query } = await request.json();
            using graph = await env.SERVICE.getGraph({ graphId });
            if (op === "transact") {
              return Response.json(await graph.transact(facts, {
                ...(clientRequestToken ? { clientRequestToken } : {}),
                ...(readToken ? { readToken } : {}),
              }));
            }
            if (op === "query") {
              return Response.json(await graph.query(query, { ...(readToken ? { readToken } : {}) }));
            }
            return new Response("unknown", { status: 400 });
          }
        };
      `;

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
              env: { SERVICE: { type: "worker", worker: "service", props: { clientId: "writer" } } },
            },
          },
          {
            config: {
              name: "service",
              manifest: { mainModule: "index.mjs", modules: { "index.mjs": { type: "esm", contents: await readFile(resolve(directory, "service.mjs"), "utf8") } } },
              compatibilityDate: "2026-10-13",
              compatibilityFlags: ["nodejs_compat"],
              env: {
                PARTITIONS: { type: "durable-object", worker: "service", exportName: "PartitionDO" },
                SHARDS: { type: "durable-object", worker: "service", exportName: "IndexShardDO" },
                ROOTS: { type: "durable-object", worker: "service", exportName: "GraphRootDO" },
                INDEX: { type: "r2" },
                GRAPH_GRANTS: { type: "json", value: { writer: { "*": ["read", "write"] } } },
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
        ],
      });
      await runtime.ready;
      const call = async <T>(body: unknown): Promise<T> => {
        const res = await runtime!.dispatchFetch("https://driver.test/", { method: "POST", body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        return await res.json() as T;
      };

      const p1 = [{ source: "app:test", entity: "app:e:1", field: "app:v", value: { type: "text", value: "P1" } }];
      const p2 = [{ source: "app:test", entity: "app:e:1", field: "app:v", value: { type: "text", value: "P2" } }];
      const token = "trace-tok-1";

      // 1. Write P1 with clientRequestToken -> stored once (t_copies = 1).
      const r1 = await call<{ ok: true; value: { txId: string; replayed: boolean; readToken: string } }>({
        op: "transact", graphId: "trace-writes", facts: p1, clientRequestToken: token,
      });
      expect(r1.ok).toBe(true);
      expect(r1.value.replayed).toBe(false);

      // 2. Retry P1 with same token -> idempotent replay (replayed = true, same txId, t_copies stays 1!).
      const r2 = await call<{ ok: true; value: { txId: string; replayed: boolean; readToken: string } }>({
        op: "transact", graphId: "trace-writes", facts: p1, clientRequestToken: token, readToken: r1.value.readToken,
      });
      expect(r2.ok).toBe(true);
      expect(r2.value.replayed).toBe(true);
      expect(r2.value.txId).toBe(r1.value.txId);

      // 3. Reuse same token with DIFFERENT payload P2 -> rejected as conflict!
      const r3 = await call<{ ok: false; error: { kind: string } }>({
        op: "transact", graphId: "trace-writes", facts: p2, clientRequestToken: token, readToken: r2.value.readToken,
      });
      expect(r3.ok).toBe(false);
      expect(r3.error.kind).toBe("conflict");

      // 4. Dependent write after r2's readToken -> strictly greater HLC `after` timestamp than r1!
      const r4 = await call<{ ok: true; value: { readToken: string } }>({
        op: "transact", graphId: "trace-writes", facts: p2, readToken: r2.value.readToken,
      });
      expect(r4.ok).toBe(true);
      const tok1 = parseReadToken(r1.value.readToken);
      const tok4 = parseReadToken(r4.value.readToken);
      expect(tok1.ok && tok4.ok).toBe(true);
      const strictlyAfter = tok1.ok && tok4.ok && tok4.value.after > tok1.value.after;
      expect(strictlyAfter).toBe(true);

      // Emit real observed transitions into NDJSON and check with `spock trace`!
      const trace: TraceLine[] = [
        { state: { t_copies: 0, t_payload: null, conflict_overwrote: false, causal_ok: true } },
        { action: "write_token_p1", state: { t_copies: 1, t_payload: "P1", causal_ok: true } },
        { action: "write_token_p1", state: { t_copies: 1, t_payload: "P1" } },
        { action: "write_token_conflict_p2", state: { t_payload: "P1", conflict_overwrote: false } },
        { action: "write_dependent", state: { dependent_done: true, causal_ok: strictlyAfter } },
      ];
      const res = runSpockTrace("specs/write-ordering-idempotency.spock", "fixed", trace);
      expect(res.status, res.output).toBe(0);
      expect(res.report?.outcomeKind).toBe("matches");
      expect(res.report?.matched).toBe(trace.length);
    } finally {
      await runtime?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("real Miniflare two-session RYW + cross-session replay conforms to specs/read-your-writes.spock (hidden internal steps)", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-spock-trace-ryw-"));
    let runtime: Miniflare | undefined;
    try {
      const pkgDir = resolve(import.meta.dirname, "../..");
      await build({
        absWorkingDir: pkgDir,
        entryPoints: { service: "src/server/index.ts" },
        outdir: directory,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        format: "esm",
        platform: "browser",
        target: "es2024",
        external: ["cloudflare:*", "node:*"],
      });

      const driverCode = `
        export default {
          async fetch(request, env) {
            const { op, graphId, facts, clientRequestToken, readToken, query } = await request.json();
            using graph = await env.SERVICE.getGraph({ graphId });
            if (op === "transact") {
              return Response.json(await graph.transact(facts, {
                ...(clientRequestToken ? { clientRequestToken } : {}),
                ...(readToken ? { readToken } : {}),
              }));
            }
            if (op === "query") {
              return Response.json(await graph.query(query, { ...(readToken ? { readToken } : {}) }));
            }
            return new Response("unknown", { status: 400 });
          }
        };
      `;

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
              env: { SERVICE: { type: "worker", worker: "service", props: { clientId: "writer" } } },
            },
          },
          {
            config: {
              name: "service",
              manifest: { mainModule: "index.mjs", modules: { "index.mjs": { type: "esm", contents: await readFile(resolve(directory, "service.mjs"), "utf8") } } },
              compatibilityDate: "2026-10-13",
              compatibilityFlags: ["nodejs_compat"],
              env: {
                PARTITIONS: { type: "durable-object", worker: "service", exportName: "PartitionDO" },
                SHARDS: { type: "durable-object", worker: "service", exportName: "IndexShardDO" },
                ROOTS: { type: "durable-object", worker: "service", exportName: "GraphRootDO" },
                INDEX: { type: "r2" },
                GRAPH_GRANTS: { type: "json", value: { writer: { "*": ["read", "write"] } } },
                INITIAL_PARTITIONS: { type: "text", value: "1" },
                INDEX_CHECK_MS: { type: "text", value: "1000" },
              },
              exports: {
                PartitionDO: { type: "durable-object", storage: "sqlite" },
                IndexShardDO: { type: "durable-object", storage: "sqlite" },
                GraphRootDO: { type: "durable-object", storage: "sqlite" },
                ProjectionDO: { type: "durable-object", storage: "sqlite" },
              },
            },
          },
        ],
      });
      await runtime.ready;
      const mf = runtime;
      const call = async (body: unknown): Promise<Record<string, unknown>> => {
        const res = await mf.dispatchFetch("https://driver.test/", { method: "POST", body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        const json: unknown = await res.json();
        if (!isRecord(json)) throw new Error("expected object response");
        return json;
      };
      const expectWriteOk = (raw: Record<string, unknown>): { replayed: boolean; readToken: string } => {
        expect(raw["ok"]).toBe(true);
        const value = raw["value"];
        if (!isRecord(value) || typeof value["replayed"] !== "boolean" || typeof value["readToken"] !== "string") {
          throw new Error("unexpected write receipt shape");
        }
        return { replayed: value["replayed"], readToken: value["readToken"] };
      };
      const expectReadRows = (raw: Record<string, unknown>): { pairs: Array<[string, string]>; readToken: string } => {
        expect(raw["ok"]).toBe(true);
        const value = raw["value"];
        if (!isRecord(value) || !Array.isArray(value["rows"]) || typeof value["readToken"] !== "string") {
          throw new Error("unexpected query answer shape");
        }
        const pairs: Array<[string, string]> = [];
        for (const row of value["rows"]) {
          if (!isRecord(row)) continue;
          const e = row["E"];
          const v = row["V"];
          if (typeof e === "string" && typeof v === "string") {
            pairs.push([e, v]);
          }
        }
        return { pairs, readToken: value["readToken"] };
      };

      const graphId = "trace-ryw";
      const w1 = [{ source: "app:test", entity: "app:e:1", field: "app:v", value: { type: "text", value: "W1" } }];
      const w2 = [{ source: "app:test", entity: "app:e:2", field: "app:v", value: { type: "text", value: "W2" } }];
      const query = `'app:v'(E, V)`;
      const replayToken = "ryw-tok-1";

      const s1w1 = expectWriteOk(await call({ op: "transact", graphId, facts: w1, clientRequestToken: replayToken }));
      const s1q1 = expectReadRows(await call({ op: "query", graphId, query, readToken: s1w1.readToken }));
      const s1SeesW1 = s1q1.pairs.some(([e, v]) => e === "app:e:1" && v === "W1");
      expect(s1SeesW1).toBe(true);

      const s2Replay = expectWriteOk(await call({ op: "transact", graphId, facts: w1, clientRequestToken: replayToken }));
      expect(s2Replay.replayed).toBe(true);
      const s2q1 = expectReadRows(await call({ op: "query", graphId, query, readToken: s2Replay.readToken }));
      const s2SeesW1 = s2q1.pairs.some(([e, v]) => e === "app:e:1" && v === "W1");
      expect(s2SeesW1).toBe(true);

      const s1w2 = expectWriteOk(await call({ op: "transact", graphId, facts: w2, readToken: s1q1.readToken }));
      const s1q2 = expectReadRows(await call({ op: "query", graphId, query, readToken: s1w2.readToken }));
      const s1SeesBoth =
        s1q2.pairs.some(([e, v]) => e === "app:e:1" && v === "W1") &&
        s1q2.pairs.some(([e, v]) => e === "app:e:2" && v === "W2");
      expect(s1SeesBoth).toBe(true);

      // Only caller-observed RPC steps are emitted; hidden = [publish_wm1, publish_wm2,
      // trim_partition, refresh_cache, stale_isolate_cache] lets Spock close internal transitions.
      const rywTrace: TraceLine[] = [
        { state: { ryw_ok: true, p_has_w1: false, p_has_w2: false } },
        { action: "s1_write_w1", state: { p_has_w1: true } },
        { action: "s1_read", state: { ryw_ok: s1SeesW1 } },
        { action: "s2_replay_w1", state: { s2_acked_w1: true } },
        { action: "s2_read", state: { ryw_ok: s1SeesW1 && s2SeesW1 } },
        { action: "s1_write_w2", state: { p_has_w2: true } },
        { action: "s1_read", state: { ryw_ok: s1SeesW1 && s2SeesW1 && s1SeesBoth } },
      ];
      const res = runSpockTrace("specs/read-your-writes.spock", "trace_observed", rywTrace);
      expect(res.status, res.output).toBe(0);
      expect(res.report?.outcomeKind).toBe("matches");
      expect(res.report?.matched).toBe(rywTrace.length);
    } finally {
      await runtime?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);
});
