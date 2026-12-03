// Property-based tests (Round 5B): stateful randomized ProjectionDO + built-in R2 exporter
// histories on real Miniflare Workers & Durable Objects, verified against an independent LWW model.
// Exercises interleaved assertions, retractions (active & inactive), stop/start, current-state
// backfill, and full log replay — verifying every exported entity document and tombstone matches.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import fc from "fast-check";
import { Log, LogLevel, Miniflare } from "miniflare";
import { describe, expect, test } from "vitest";
import {
  projectionEntityKey, type ProjectionEntityDocument, type ProjectionState,
} from "../../../src/domain/projection.js";
import { toJsonValue } from "../../../src/cloudflare.js";
import { parseProjectionsConfig } from "../../../src/projection-config.js";
import type { FactInput } from "../../../src/index.js";

const ITEM_SLOTS = [0, 1, 2, 3] as const;
const FIELDS = ["app:name", "app:count", "app:flag"] as const;
const VALUES: readonly FactInput["value"][] = [
  { type: "text", value: "v0" },
  { type: "text", value: "v1" },
  { type: "number", value: "7" },
  { type: "decimal", value: "1.5" },
  { type: "boolean", value: true },
];

type Op =
  | Readonly<{ kind: "write"; slot: number; field: string; valIdx: number; retraction: boolean }>
  | Readonly<{ kind: "stop_start" }>
  | Readonly<{ kind: "backfill_current" }>
  | Readonly<{ kind: "replay_from_beginning" }>;

const arbOp: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    kind: fc.constant("write" as const),
    slot: fc.constantFrom(...ITEM_SLOTS),
    field: fc.constantFrom(...FIELDS),
    valIdx: fc.integer({ min: 0, max: VALUES.length - 1 }),
    retraction: fc.boolean(),
  }) },
  { weight: 1, arbitrary: fc.constant({ kind: "stop_start" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "backfill_current" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "replay_from_beginning" as const }) },
);

function factKey(entity: string, field: string, value: FactInput["value"]): string {
  return JSON.stringify([entity, field, value]);
}

describe("PBT Round 5B: stateful ProjectionDO R2 export convergence", () => {
  test("random sequences of writes, retractions, stop/start, backfill & full replay converge to exact R2 docs and tombstones", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "poneglyph-pbt-proj-"));
    let runtime: Miniflare | undefined;
    try {
      const pkgDir = resolve(import.meta.dirname, "../../..");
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

      const parsed = parseProjectionsConfig({
        "pbt-r2": {
          graph: "*",
          sink: { kind: "r2", bucket: "pbt-export", prefix: "entities/" },
          batch: { maxEntities: 2 },
          retry: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 500 },
        },
      });

      const driverCode = `
        export default {
          async fetch(request, env) {
            const { op, graphId, facts, arg, key } = await request.json();
            if (op === "transact") {
              using graph = await env.SERVICE.getGraph({ graphId });
              return Response.json(await graph.transact(facts));
            }
            if (op === "rootStatus") {
              const root = env.ROOTS.get(env.ROOTS.idFromName(graphId + "/root"));
              return Response.json(await root.status());
            }
            if (op === "proj") {
              const stub = env.PROJECTIONS.get(env.PROJECTIONS.idFromName(graphId + "/projection/pbt-r2"));
              return Response.json((await stub[arg.method]({ graph: graphId, projection: "pbt-r2", ...(arg.input ?? {}) })) ?? { ok: true });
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
              env: {
                SERVICE: { type: "worker", worker: "service", props: { clientId: "writer" } },
                ROOTS: { type: "durable-object", worker: "service", exportName: "GraphRootDO" },
                PROJECTIONS: { type: "durable-object", worker: "service", exportName: "ProjectionDO" },
              },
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
                PROJECTIONS: { type: "durable-object", worker: "service", exportName: "ProjectionDO" },
                INDEX: { type: "r2" },
                PROJECTION_R2_0: { type: "r2" },
                GRAPH_GRANTS: { type: "json", value: { writer: { "*": ["read", "write"] } } },
                PROJECTIONS_CONFIG: { type: "json", value: toJsonValue(parsed.configs) },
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
      const mf = runtime;
      const exportR2 = await mf.getR2Bucket("PROJECTION_R2_0", "service");

      const call = async <T>(body: unknown): Promise<T> => {
        const res = await mf.dispatchFetch("https://driver.test/", { method: "POST", body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        return JSON.parse(await res.text());
      };
      const waitUntil = async (fn: () => Promise<boolean>, label: string, timeoutMs = 20_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return;
          await new Promise((r) => setTimeout(r, 120));
        }
        throw new Error(`timed out waiting for ${label}`);
      };

      let runIndex = 0;
      await fc.assert(
        fc.asyncProperty(fc.array(arbOp, { minLength: 4, maxLength: 14 }), async (ops) => {
          const graphId = `pbt-proj-${++runIndex}`;
          // Independent LWW model per entity: set of active fact keys
          const active = new Map<string, Map<string, { field: string; value: FactInput["value"] }>>();
          const touched = new Set<string>();
          let wroteAny = false;

          for (const op of ops) {
            if (op.kind === "write") {
              const entity = `${graphId}:item:${op.slot}`;
              const value = VALUES[op.valIdx];
              if (value === undefined) throw new Error("value index out of bounds");
              const fact: FactInput = {
                source: "app:pbt",
                entity,
                field: op.field,
                value,
                retraction: op.retraction,
              };
              const res = await call<{ ok: boolean }>({ op: "transact", graphId, facts: [fact] });
              expect(res.ok).toBe(true);
              wroteAny = true;
              touched.add(entity);
              let entMap = active.get(entity);
              if (!entMap) {
                entMap = new Map();
                active.set(entity, entMap);
              }
              const fk = factKey(entity, op.field, value);
              if (op.retraction) entMap.delete(fk);
              else entMap.set(fk, { field: op.field, value });
            } else if (op.kind === "stop_start") {
              await call({ op: "proj", graphId, arg: { method: "stop" } });
              await call({ op: "proj", graphId, arg: { method: "start" } });
            } else if (op.kind === "backfill_current") {
              await call({ op: "proj", graphId, arg: { method: "backfill", input: { since: "current" } } });
            } else if (op.kind === "replay_from_beginning") {
              const listed = await exportR2.list({ prefix: `entities/${graphId}/` });
              for (const o of listed.objects) await exportR2.delete(o.key);
              await call({ op: "proj", graphId, arg: { method: "backfill", input: { since: 0 } } });
            }
          }

          if (!wroteAny) return;
          // Ensure projection is running and wait for graph watermark & projection convergence
          await call({ op: "proj", graphId, arg: { method: "start" } });
          await waitUntil(async () => {
            const rs = await call<{ watermark: number }>({ op: "rootStatus", graphId });
            if (rs.watermark === 0) return false;
            const ps = await call<ProjectionState>({ op: "proj", graphId, arg: { method: "status" } });
            return ps.status === "running"
              && ps.cursorWatermark >= rs.watermark
              && ps.counters.pendingBatches === 0
              && ps.backfill.status !== "running";
          }, `convergence for ${graphId}`);

          // Every touched entity MUST match the independent LWW model in R2!
          for (const entity of touched) {
            const key = projectionEntityKey("entities/", graphId, entity);
            const obj = await exportR2.get(key);
            const doc: ProjectionEntityDocument | null = obj === null ? null : JSON.parse(await obj.text());
            const expectedFacts = [...(active.get(entity)?.values() ?? [])]
              .map((f) => JSON.stringify([f.field, f.value]))
              .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

            // Active entities MUST exist with exact facts; fully retracted entities must exist as `{ facts: [] }` tombstone (or absent if never asserted before replay cleared R2).
            if (expectedFacts.length > 0) {
              expect(doc, `missing R2 doc for active entity ${entity} in ${graphId}`).not.toBeNull();
              if (doc === null) throw new Error(`missing R2 doc for active entity ${entity}`);
              const actualFacts = doc.facts.map((f) => JSON.stringify([f.field, f.value])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
              expect(actualFacts).toEqual(expectedFacts);
            } else if (doc !== null) {
              expect(doc.facts).toEqual([]);
            }
          }
        }),
        { numRuns: 10 },
      );
    } finally {
      await runtime?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
