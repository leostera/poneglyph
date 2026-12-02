import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  projectionEntityKey, type ProjectionDetail, type ProjectionEntityDocument, type ProjectionState,
} from "../../src/domain/projection.js";
import { SCHEMA } from "../../src/domain/vocabulary.js";
import { handleConsoleApi } from "../../src/server/console.js";
import type { AdminEnv } from "../../src/server/admin.js";
import { partitionStub, projectionStub, shardStub, type StorageEnv } from "../../src/storage/environment.js";
import { epochEndMs, epochOf } from "../../src/storage/keys.js";
import { createGraph, forgetLayouts, status, transact } from "../../src/storage/operations.js";
import type { PartitionDO } from "../../src/storage/partition.js";
import type { ProjectionDO } from "../../src/storage/projection.js";
import type { IndexShardDO } from "../../src/storage/shard.js";
import { callInternal, getTestEnv } from "./support/graphs.js";
import { refuseOnce, type Refusal } from "./support/refuse.js";

type TestEnv = StorageEnv & Readonly<{ PROJECTION_R2_0: R2Bucket }>;
function isProjectionTestEnv(value: unknown): value is TestEnv {
  return typeof value === "object" && value !== null && "PROJECTION_R2_0" in value;
}
function getProjectionTestEnv(): TestEnv {
  const base = getTestEnv();
  if (!isProjectionTestEnv(base)) throw new Error("missing PROJECTION_R2_0 binding");
  return base;
}
const testEnv = getProjectionTestEnv();

const textFact = (entity: string, field: string, value: string, retraction = false) => ({
  source: "app:test", entity, field, value: { type: "text" as const, value }, retraction,
});

const refFact = (entity: string, field: string, value: string, retraction = false) => ({
  source: "app:test", entity, field, value: { type: "reference" as const, value }, retraction,
});

async function waitForWatermark(graph: string, target: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = await status(testEnv, graph);
    if (s.root.watermark >= target) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`watermark of ${graph} did not reach ${target}`);
}

async function waitForProjection(
  graph: string,
  projection: string,
  check: (state: ProjectionState) => boolean,
  timeoutMs = 20_000,
): Promise<ProjectionState> {
  const stub = projectionStub(testEnv, graph, projection);
  const deadline = Date.now() + timeoutMs;
  let last: ProjectionState | undefined;
  while (Date.now() < deadline) {
    await runDurableObjectAlarm(stub);
    last = await stub.status({ graph, projection });
    if (check(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`projection ${graph}/${projection} did not converge; last=${JSON.stringify(last)}`);
}

async function readR2Doc(prefix: string, graph: string, entity: string): Promise<ProjectionEntityDocument | null> {
  const obj = await testEnv.PROJECTION_R2_0.get(projectionEntityKey(prefix, graph, entity));
  if (obj === null) return null;
  return await obj.json<ProjectionEntityDocument>();
}

describe("projections (storage & built-in R2 exporter)", () => {
  it("exports entity JSON to R2 and keeps an empty-facts tombstone when all facts are retracted", async () => {
    forgetLayouts();
    const graph = "proj-r2";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    const w1 = await transact(testEnv, graph, {
      facts: [
        textFact("onepiece:luffy", "onepiece:name", "Monkey D. Luffy"),
        textFact("onepiece:luffy", "onepiece:role", "Captain"),
      ],
    });
    await waitForWatermark(graph, epochOf(w1.key.ts));

    const st1 = await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect(st1.counters.deliveredEntities).toBeGreaterThanOrEqual(1);

    const doc1 = await readR2Doc("entities/", graph, "onepiece:luffy");
    expect(doc1).not.toBeNull();
    if (doc1 === null) throw new Error("expected doc1");
    expect(doc1.id).toBe("onepiece:luffy");
    expect(doc1.graph).toBe(graph);
    expect(doc1.watermark).toBeGreaterThanOrEqual(epochOf(w1.key.ts));
    expect(doc1.facts).toEqual([
      { field: "onepiece:name", value: { type: "text", value: "Monkey D. Luffy" }, source: "app:test" },
      { field: "onepiece:role", value: { type: "text", value: "Captain" }, source: "app:test" },
    ]);

    // Retract ALL facts on onepiece:luffy -> R2 object must remain with id + facts: [] tombstone.
    const w2 = await transact(testEnv, graph, {
      facts: [
        textFact("onepiece:luffy", "onepiece:name", "Monkey D. Luffy", true),
        textFact("onepiece:luffy", "onepiece:role", "Captain", true),
      ],
    });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);

    const doc2 = await readR2Doc("entities/", graph, "onepiece:luffy");
    expect(doc2).not.toBeNull();
    if (doc2 === null) throw new Error("expected doc2");
    expect(doc2.id).toBe("onepiece:luffy");
    expect(doc2.facts).toEqual([]);
  });

  it("selects by entityKind on create, subsequent attribute update, and type retraction", async () => {
    forgetLayouts();
    const graph = "proj-kind";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    // Create a crew entity and a non-crew entity.
    const w1 = await transact(testEnv, graph, {
      facts: [
        refFact("onepiece:zoro", SCHEMA.type, "onepiece:class:crew"),
        textFact("onepiece:zoro", "onepiece:name", "Roronoa Zoro"),
        refFact("onepiece:sunny", SCHEMA.type, "onepiece:class:ship"),
        textFact("onepiece:sunny", "onepiece:name", "Thousand Sunny"),
      ],
    });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-kind", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);

    expect((await readR2Doc("crew/", graph, "onepiece:zoro"))?.facts.length).toBe(2);
    expect(await readR2Doc("crew/", graph, "onepiece:sunny")).toBeNull();

    // Update an unrelated attribute on zoro (no type fact in this tx) -> must still match entityKind!
    const w2 = await transact(testEnv, graph, {
      facts: [textFact("onepiece:zoro", "onepiece:bounty", "1111000000")],
    });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await waitForProjection(graph, "r2-kind", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);

    const zoro2 = await readR2Doc("crew/", graph, "onepiece:zoro");
    expect(zoro2?.facts.some((f) => f.field === "onepiece:bounty")).toBe(true);

    // Retract zoro's type fact -> must STILL fire so the R2 doc updates to reflect removal!
    const w3 = await transact(testEnv, graph, {
      facts: [refFact("onepiece:zoro", SCHEMA.type, "onepiece:class:crew", true)],
    });
    await waitForWatermark(graph, epochOf(w3.key.ts));
    await waitForProjection(graph, "r2-kind", (s) => s.cursorWatermark >= epochOf(w3.key.ts) && s.counters.pendingBatches === 0);

    const zoro3 = await readR2Doc("crew/", graph, "onepiece:zoro");
    expect(zoro3?.facts.some((f) => f.field === SCHEMA.type)).toBe(false);
  });

  it("intersects entityKind and fields selectors", async () => {
    forgetLayouts();
    const graph = "proj-fields";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    // Crew entity created without bounty -> should NOT match { entityKind: crew, fields: [bounty] }.
    const w1 = await transact(testEnv, graph, {
      facts: [
        refFact("onepiece:nami", SCHEMA.type, "onepiece:class:crew"),
        textFact("onepiece:nami", "onepiece:name", "Nami"),
      ],
    });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-fields", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect(await readR2Doc("bounties/", graph, "onepiece:nami")).toBeNull();

    // Update bounty on nami -> matches both entityKind AND fields!
    const w2 = await transact(testEnv, graph, {
      facts: [textFact("onepiece:nami", "onepiece:bounty", "366000000")],
    });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await waitForProjection(graph, "r2-fields", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("bounties/", graph, "onepiece:nami"))?.facts.some((f) => f.field === "onepiece:bounty")).toBe(true);
  });

  it("selects by Datalog where clause and fires when a watched fact is retracted", async () => {
    forgetLayouts();
    const graph = "proj-where";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    const w1 = await transact(testEnv, graph, {
      facts: [
        textFact("app:job:1", "app:status", "active"),
        textFact("app:job:2", "app:status", "paused"),
      ],
    });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-where", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);

    expect((await readR2Doc("active/", graph, "app:job:1"))?.facts.length).toBe(1);
    expect(await readR2Doc("active/", graph, "app:job:2")).toBeNull();

    // Retract active status on job:1 -> must notify so R2 updates to tombstone!
    const w2 = await transact(testEnv, graph, {
      facts: [textFact("app:job:1", "app:status", "active", true)],
    });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await waitForProjection(graph, "r2-where", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("active/", graph, "app:job:1"))?.facts).toEqual([]);
  });

  it("observes retractions from the durable log even when paused across full shard compaction", async () => {
    forgetLayouts();
    const graph = "proj-compact";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    const w1 = await transact(testEnv, graph, { facts: [textFact("app:e:1", "app:tag", "v1")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-compact", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("compact/", graph, "app:e:1"))?.facts.length).toBe(1);

    // Stop projection durably (and evict its DO to verify stop survives restart).
    const stub = projectionStub(testEnv, graph, "r2-compact");
    await stub.stop({ graph, projection: "r2-compact" });
    await evictDurableObject(stub);
    expect((await stub.status({ graph, projection: "r2-compact" })).status).toBe("stopped");

    // Retract the fact and run full shard compaction so the segment drops the retraction completely!
    const w2 = await transact(testEnv, graph, { facts: [textFact("app:e:1", "app:tag", "v1", true)] });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await runInDurableObject(shardStub(testEnv, graph, 0), async (sh: IndexShardDO) => {
      await callInternal<Promise<void>>(sh, "compactOnce");
    });

    // Resume projection: must read the retraction from the durable log and write the empty-facts tombstone.
    await stub.start({ graph, projection: "r2-compact" });
    await waitForProjection(graph, "r2-compact", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("compact/", graph, "app:e:1"))?.facts).toEqual([]);
  });

  it("does not skip rows when PartitionDO archives rows [1..2] into an R2 chunk mid-consumption", async () => {
    forgetLayouts();
    const graph = "proj-archive";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    // Write row 1 and let projection consume it while still in SQLite.
    const w1 = await transact(testEnv, graph, { facts: [textFact("app:a:1", "app:v", "one")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-archive", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("arch/", graph, "app:a:1"))?.facts.length).toBe(1);

    // Pause projection, write row 2, wait for watermark, then force PartitionDO to archive [1..2] into chunk 000000000001.json!
    const stub = projectionStub(testEnv, graph, "r2-archive");
    await stub.stop({ graph, projection: "r2-archive" });

    const w2 = await transact(testEnv, graph, { facts: [textFact("app:a:2", "app:v", "two")] });
    await waitForWatermark(graph, epochOf(w2.key.ts));

    await runInDurableObject(partitionStub(testEnv, graph, 0), async (p: PartitionDO) => {
      await p.watermark({ watermark: epochOf(w2.key.ts) });
      // Archive & trim rows as if token window has elapsed.
      await callInternal<Promise<void>>(p, "archiveAndTrim", Date.now() + 60_000);
    });

    // Resume projection: must find chunk 000000000001.json via last_chunk_key="" and deliver app:a:2!
    await stub.start({ graph, projection: "r2-archive" });
    await waitForProjection(graph, "r2-archive", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("arch/", graph, "app:a:2"))?.facts.length).toBe(1);
  });

  it("runs paginated online backfill while capturing concurrent live writes without missing entities", async () => {
    forgetLayouts();
    const graph = "proj-backfill";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    // autoStart: false -> seed 3 crew entities before starting backfill (batch.maxEntities = 2 -> 2 pages).
    const w1 = await transact(testEnv, graph, {
      facts: [
        refFact("onepiece:c1", SCHEMA.type, "onepiece:class:crew"),
        textFact("onepiece:c1", "onepiece:name", "Luffy"),
        refFact("onepiece:c2", SCHEMA.type, "onepiece:class:crew"),
        textFact("onepiece:c2", "onepiece:name", "Zoro"),
        refFact("onepiece:c3", SCHEMA.type, "onepiece:class:crew"),
        textFact("onepiece:c3", "onepiece:name", "Sanji"),
      ],
    });
    await waitForWatermark(graph, epochOf(w1.key.ts));

    const stub = projectionStub(testEnv, graph, "r2-backfill");
    const before = await stub.status({ graph, projection: "r2-backfill" });
    expect(before.status).toBe("stopped");
    expect(before.cursorWatermark).toBe(0);
    expect(before.graphWatermark).toBeGreaterThan(0);
    expect(before.lagMs).toBeNull();
    expect(await readR2Doc("bf/", graph, "onepiece:c1")).toBeNull();

    // Start backfill, then immediately write a 4th entity AND update c1 concurrently!
    await stub.backfill({ graph, projection: "r2-backfill" });
    const w2 = await transact(testEnv, graph, {
      facts: [
        textFact("onepiece:c1", "onepiece:title", "Pirate King"),
        refFact("onepiece:c4", SCHEMA.type, "onepiece:class:crew"),
        textFact("onepiece:c4", "onepiece:name", "Usopp"),
      ],
    });
    await waitForWatermark(graph, epochOf(w2.key.ts));

    const done = await waitForProjection(
      graph,
      "r2-backfill",
      (s) => s.backfill.status === "completed" && s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0,
    );
    expect(done.backfill.processed).toBeGreaterThanOrEqual(3);

    // Every entity must be present in R2 with its latest state (c1 has title, c4 exists).
    const c1 = await readR2Doc("bf/", graph, "onepiece:c1");
    expect(c1?.facts.some((f) => f.field === "onepiece:title")).toBe(true);
    expect((await readR2Doc("bf/", graph, "onepiece:c2"))?.facts.length).toBe(2);
    expect((await readR2Doc("bf/", graph, "onepiece:c3"))?.facts.length).toBe(2);
    expect((await readR2Doc("bf/", graph, "onepiece:c4"))?.facts.length).toBe(2);
  });

  it("exposes Console API routes with read/write grant enforcement", async () => {
    forgetLayouts();
    const graph = "proj-console";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
    const w1 = await transact(testEnv, graph, { facts: [textFact("app:k:1", "app:v", "ok")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));

    const adminEnv: AdminEnv = {
      ...testEnv,
      GRAPH_GRANTS: {
        reader: { [graph]: ["read"] },
        writer: { [graph]: ["read", "write"] },
      },
    };
    const cfg = (clientId: string) => ({
      hostname: "db.test", teamDomain: "team.cloudflareaccess.com", aud: "0".repeat(64), clientId, name: "test", bucket: "test-index",
    });
    const viewer = { kind: "person" as const, email: "ops@example.com" };

    // Read-only client can list projections (graph-scoped and instance-wide) and dead letters, but cannot stop/start/backfill/replay.
    const listRes = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections`), adminEnv, cfg("reader"), viewer);
    expect(listRes.status).toBe(200);
    const list = await listRes.json<ProjectionState[]>();
    expect(list.map((p) => p.name)).toEqual(["r2-console"]);

    const allRes = await handleConsoleApi(new Request("https://db.test/api/projections"), adminEnv, cfg("reader"), viewer);
    expect(allRes.status).toBe(200);
    const all = await allRes.json<ProjectionState[]>();
    expect(all.map((p) => `${p.graph}/${p.name}`)).toEqual([`${graph}/r2-console`]);

    const deniedStop = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console/stop`, { method: "POST" }), adminEnv, cfg("reader"), viewer);
    expect(deniedStop.status).toBe(403);

    // Writer client can stop, start, backfill, and replay.
    const stopped = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console/stop`, { method: "POST" }), adminEnv, cfg("writer"), viewer);
    expect(stopped.status).toBe(200);
    expect((await stopped.json<ProjectionState>()).status).toBe("stopped");

    const started = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console/start`, { method: "POST" }), adminEnv, cfg("writer"), viewer);
    expect(started.status).toBe(200);
    expect((await started.json<ProjectionState>()).status).toBe("running");

    const replayed = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console/replay`, {
      method: "POST",
      body: JSON.stringify({ mode: "from-start" }),
    }), adminEnv, cfg("writer"), viewer);
    expect(replayed.status).toBe(200);

    // Projection detail endpoint returns live events, partitions, pending, and config.
    const detailRes = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console`), adminEnv, cfg("reader"), viewer);
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json<ProjectionDetail>();
    expect(detail.state.name).toBe("r2-console");
    expect(detail.config.batch.maxEntities).toBeGreaterThan(0);
    const kinds = detail.events.map((e) => e.kind);
    expect(kinds).toContain("stopped");
    expect(kinds).toContain("started");
    expect(kinds).toContain("backfill_started");

    // Time-based backfill accepts { since: <epochMs> } and rejects invalid since values.
    const badSince = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console/backfill`, {
      method: "POST",
      body: JSON.stringify({ since: -5 }),
    }), adminEnv, cfg("writer"), viewer);
    expect(badSince.status).toBe(400);

    const sinceBackfill = await handleConsoleApi(new Request(`https://db.test/api/graphs/${graph}/projections/r2-console/backfill`, {
      method: "POST",
      body: JSON.stringify({ since: Date.now() - 60_000 }),
    }), adminEnv, cfg("writer"), viewer);
    expect(sinceBackfill.status).toBe(200);
  });

  it("supports time-bounded backfill({ since }) in Unix epoch ms that skips earlier epochs and replays later ones", async () => {
    forgetLayouts();
    const graph = "proj-r2";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
    const w1 = await transact(testEnv, graph, { facts: [textFact("onepiece:character:old", "onepiece:name", "Old")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);

    // Wait past w1's 50ms epoch boundary so cutoff falls in a strictly newer wall-clock epoch.
    await new Promise((r) => setTimeout(r, 70));
    const cutoffMs = Date.now();
    const w2 = await transact(testEnv, graph, { facts: [textFact("onepiece:character:new", "onepiece:name", "New")] });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);

    // Clear both exported objects, then backfill since `cutoffMs` -> only the newer entity is re-exported!
    await testEnv.PROJECTION_R2_0.delete(projectionEntityKey("entities/", graph, "onepiece:character:old"));
    await testEnv.PROJECTION_R2_0.delete(projectionEntityKey("entities/", graph, "onepiece:character:new"));

    const stub = projectionStub(testEnv, graph, "r2-all");
    await stub.backfill({ graph, projection: "r2-all", since: cutoffMs });
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);

    expect(await readR2Doc("entities/", graph, "onepiece:character:old")).toBeNull();
    expect((await readR2Doc("entities/", graph, "onepiece:character:new"))?.facts.length).toBe(1);

    const detail = await stub.detail({ graph, projection: "r2-all" });
    expect(detail.events.some((e) => e.kind === "batch_delivered")).toBe(true);
    expect(detail.events.some((e) => e.kind === "backfill_started" && e.detail === `since ${new Date(cutoffMs).toISOString()}`)).toBe(true);
  });

  it("re-delivers a write that shares a 50ms epoch with `since` (specs/projection-time-backfill.spock)", async () => {
    forgetLayouts();
    const graph = "proj-r2";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
    // Single write whose ts lies inside epoch E; backfill since a wall-clock ms inside the same 50ms epoch E must NOT skip it!
    const w1 = await transact(testEnv, graph, { facts: [textFact("onepiece:character:same-epoch", "onepiece:name", "SameEpoch")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);

    await testEnv.PROJECTION_R2_0.delete(projectionEntityKey("entities/", graph, "onepiece:character:same-epoch"));
    expect(await readR2Doc("entities/", graph, "onepiece:character:same-epoch")).toBeNull();

    const sameEpochMs = epochEndMs(epochOf(w1.key.ts)) - 1;
    const stub = projectionStub(testEnv, graph, "r2-all");
    await stub.backfill({ graph, projection: "r2-all", since: sameEpochMs });
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);

    expect((await readR2Doc("entities/", graph, "onepiece:character:same-epoch"))?.facts.length).toBe(1);
  });

  it("re-delivers every entity on replayFromStart after R2 export is cleared, and preserves concurrent stop()", async () => {
    forgetLayouts();
    const graph = "proj-r2";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
    const w1 = await transact(testEnv, graph, { facts: [textFact("onepiece:brook", "onepiece:name", "Brook")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("entities/", graph, "onepiece:brook"))?.facts.length).toBe(1);

    // Delete the exported object, then replayFromStart -> must re-export onepiece:brook!
    await testEnv.PROJECTION_R2_0.delete(projectionEntityKey("entities/", graph, "onepiece:brook"));
    expect(await readR2Doc("entities/", graph, "onepiece:brook")).toBeNull();

    const stub = projectionStub(testEnv, graph, "r2-all");
    await stub.replayFromStart({ graph, projection: "r2-all" });
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("entities/", graph, "onepiece:brook"))?.facts.length).toBe(1);

    // Concurrent stop() while alarm() is running must remain stopped after alarm finishes!
    await runInDurableObject(stub, async (proj: ProjectionDO) => {
      const alarmPromise = proj.alarm();
      await proj.stop({ graph, projection: "r2-all" });
      await alarmPromise;
      const st = await proj.status({ graph, projection: "r2-all" });
      expect(st.status).toBe("stopped");
    });
  });

  it("rolls back cursor commit on SQLite refusal without losing entities, and re-arms on concurrent wake() (specs/projection-delivery.spock, specs/projection-alarm.spock)", async () => {
    forgetLayouts();
    const graph = "proj-r2";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
    const stub = projectionStub(testEnv, graph, "r2-all");
    await stub.start({ graph, projection: "r2-all" });

    // 1. Refuse the SQLite pending_batches INSERT once -> cursor + batch must roll back atomically and retry cleanly!
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(stub, (proj: ProjectionDO) => {
      refusal = refuseOnce(proj, (q) => q.startsWith("INSERT INTO pending_batches"));
    });

    const w1 = await transact(testEnv, graph, { facts: [textFact("onepiece:character:atomic", "onepiece:name", "Atomic")] });
    await waitForWatermark(graph, epochOf(w1.key.ts));
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w1.key.ts) && s.counters.pendingBatches === 0);
    expect(refusal.refused).toBe(1);
    expect((await readR2Doc("entities/", graph, "onepiece:character:atomic"))?.facts.length).toBe(1);

    // 2. Concurrent wake() during a running alarm() must mark runningAlarm.woken so the follow-up alarm fires.
    const w2 = await transact(testEnv, graph, { facts: [textFact("onepiece:character:woken", "onepiece:name", "Woken")] });
    await waitForWatermark(graph, epochOf(w2.key.ts));
    await runInDurableObject(stub, async (proj: ProjectionDO, state) => {
      const alarmRun = proj.alarm();
      await proj.wake({ graph, projection: "r2-all", watermark: epochOf(w2.key.ts) + 1, partitions: 1 });
      await alarmRun;
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
    });
    await waitForProjection(graph, "r2-all", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);
    expect((await readR2Doc("entities/", graph, "onepiece:character:woken"))?.facts.length).toBe(1);
  });

  it("backfills time-bounded `since` across archived R2 log chunks and cancels any running active-index backfill (specs/projection-time-backfill.spock)", async () => {
    forgetLayouts();
    const graph = "proj-archive";
    await createGraph(testEnv, graph, { partitions: 1, shards: 1 });

    const w1 = await transact(testEnv, graph, { facts: [textFact("app:a:before", "app:v", "1")] });
    await new Promise((r) => setTimeout(r, 70));
    const cutoffMs = Date.now();
    const w2 = await transact(testEnv, graph, { facts: [textFact("app:a:after", "app:v", "2")] });
    await waitForWatermark(graph, epochOf(w2.key.ts));

    const stub = projectionStub(testEnv, graph, "r2-archive");
    await waitForProjection(graph, "r2-archive", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);

    // Archive both rows into R2 chunks and trim them out of PartitionDO SQLite!
    const p0 = partitionStub(testEnv, graph, 0);
    await p0.watermark({ watermark: epochOf(w2.key.ts) });
    await runInDurableObject(p0, async (p: PartitionDO) => {
      await callInternal<Promise<void>>(p, "archiveAndTrim", Date.now() + 60_000);
    });

    // Clear both exported objects, then backfill since `cutoffMs` across archived R2 chunks!
    await testEnv.PROJECTION_R2_0.delete(projectionEntityKey("arch/", graph, "app:a:before"));
    await testEnv.PROJECTION_R2_0.delete(projectionEntityKey("arch/", graph, "app:a:after"));

    await stub.backfill({ graph, projection: "r2-archive", since: cutoffMs });
    await waitForProjection(graph, "r2-archive", (s) => s.cursorWatermark >= epochOf(w2.key.ts) && s.counters.pendingBatches === 0);

    const st = await stub.status({ graph, projection: "r2-archive" });
    const docAfter = await readR2Doc("arch/", graph, "app:a:after");
    expect(st.backfill.status).toBe("idle");
    expect(await readR2Doc("arch/", graph, "app:a:before")).toBeNull();
    expect(docAfter?.facts.length).toBe(1);
  });
});
