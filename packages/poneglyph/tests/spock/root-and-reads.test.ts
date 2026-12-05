// Closed-loop vitest-spock conformance tests for GraphRootDO & read-your-writes protocols:
//   12. specs/layout-evolution.spock
//   13. specs/manifest-alarm.spock
//   14. specs/manifest-monotonicity.spock
//   15. specs/read-your-writes.spock

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import type { StorageEnv } from "../../src/storage/environment.js";
import { epochOf } from "../../src/storage/keys.js";
import { partitionLayout, withEra, type Layout } from "../../src/storage/layout.js";
import { forgetManifest, primeManifest, readManifest } from "../../src/storage/manifest.js";
import { query, status, transact } from "../../src/storage/operations.js";
import type { GraphRootDO } from "../../src/storage/root.js";
import { callInternal, readInternal } from "../storage/support/graphs.js";
import { refuseOnce, type Refusal } from "../storage/support/refuse.js";
import {
  eventsNamed, flushAndPublish, lastEvent, numField, partitionStub, rootStub, shardStub,
  startTracedGraph, testEnv, textFact, useVirtualClock,
} from "./harness.js";

describe("spock conformance: root & reads", () => {
  it("layout-evolution.spock: pending growth survives root restart, idempotent p0.install preserves era_since, then shard split succeeds", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("levol", 1, 1);
      const root = rootStub(testEnv, graph);
      const p0 = partitionStub(testEnv, graph, 0);

      // Flush once so shard 0 has reported (prerequisite for root.split).
      await transact(testEnv, graph, { facts: [textFact("app:le:1", "v1")] });
      await flushAndPublish(graph, clock, [0]);

      const trace = createTrace({
        root_version: 1, root_partitions: 1, root_shards: 1,
        pending_mem: false, pending_sql: false,
        p0_version: 1, p0_since: 0, root_since: 0, split_applied: false, restarted: false, clock: 1,
      });

      // Stage pending growth on root (persisted in SQLite).
      const pending = await runInDurableObject(root, (r: GraphRootDO) => {
        const cur = callInternal<Layout>(r, "requireLayout");
        const next = withEra(cur, 2, clock.now());
        callInternal(r, "store", { pending: next });
        return next;
      });
      trace.step("start_growth", { pending_mem: true, pending_sql: true });

      // Partition 0 installs v2 and picks era_since at clock = 1.
      const installed = await p0.install({ graph, partition: 0, layout: partitionLayout(pending) });
      trace.step("p0_install", { p0_version: 2, p0_since: 1 });

      // Clock advances before root recovers.
      clock.advance(500);
      trace.step("tick_clock", { clock: 2 });

      // Root restarts: reloads pending from SQLite!
      await evictDurableObject(root);
      trace.step("root_restart", { pending_mem: true, restarted: true });

      // Root finishes publishGrowth: idempotent p0.install MUST return the exact same `since`!
      const grown = await runInDurableObject(root, (r: GraphRootDO) => callInternal<Promise<Layout>>(r, "publishGrowth"));
      expect(grown.version).toBe(2);
      const publishedEra = grown.eras[grown.eras.length - 1];
      expect(publishedEra?.since).toBe(installed.since);
      trace.step("publish_growth", { root_version: 2, root_partitions: 2, pending_mem: false, pending_sql: false, root_since: 1 });

      // Now split shard 0 -> 2 shards (v3).
      const split = await root.split({ graph, prefix: 0 });
      expect(split.shards.length).toBe(2);
      expect(split.version).toBe(3);
      trace.step("split_shard", { root_version: 3, root_shards: 2, split_applied: true });

      const events = await session.lines();
      expect(eventsNamed(events, "partition.install").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "root.grow").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "root.split").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/layout-evolution.spock", {
        model: "fixed",
        requireActions: ["start_growth", "p0_install", "tick_clock", "root_restart", "publish_growth", "split_shard"],
      });

      const broken = createTrace({
        root_version: 1, root_partitions: 1, root_shards: 1,
        pending_mem: false, pending_sql: false,
        p0_version: 1, p0_since: 0, root_since: 0, split_applied: false, restarted: false, clock: 1,
      })
        .step("start_growth", { pending_mem: true, pending_sql: true })
        .step("p0_install", { p0_version: 2, p0_since: 1 })
        .step("tick_clock", { clock: 2 })
        .step("publish_growth", { root_version: 2, root_partitions: 2, root_since: 2 });
      await expect(broken).not.toConformTo("specs/layout-evolution.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("manifest-alarm.spock: root alarm writes reported manifests, retries on R2 failure, and publishes every report", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("malarm", 1, 1);
      const root = rootStub(testEnv, graph);
      const shard = shardStub(testEnv, graph, 0);

      const trace = createTrace({
        alarm: "Unset", running: false, due_now: false, meanwhile: false, scheduled: false,
        last_ago: 2, shard: 0, reported: 0, published: 0,
      });

      // Shard advances to wm1 and reports to root -> alarm scheduled immediately (At(0)).
      const w1 = await transact(testEnv, graph, { facts: [textFact("app:ma:1", "v1")] });
      clock.advance(200);
      await root.ensureIndexing({ graph, immediate: true, force: true });
      await runDurableObjectAlarm(shard);
      const sh1 = await shard.status(true);
      expect(sh1.watermark).toBeGreaterThanOrEqual(epochOf(w1.key.ts));
      trace.step("advance", { shard: 1 });
      trace.step("report", { reported: 1, scheduled: true, alarm: { At: 0 } });

      // Alarm fires and writes manifest 1 to R2.
      await runDurableObjectAlarm(root);
      const st1 = await status(testEnv, graph);
      expect(st1.root.watermark).toBe(sh1.watermark);
      trace.step("fire", { running: true, scheduled: false, alarm: "Running" });
      trace.step("written", { published: 1, running: false, last_ago: 0, alarm: "Unset" });

      // Gap passes (2 ticks).
      clock.advance(1_100);
      trace.step("tick", { last_ago: 1 });
      trace.step("tick", { last_ago: 2 });

      // Shard advances to wm2 and reports.
      const w2 = await transact(testEnv, graph, { facts: [textFact("app:ma:2", "v2")] });
      clock.advance(200);
      await root.ensureIndexing({ graph, immediate: true, force: true });
      await runDurableObjectAlarm(shard);
      const sh2 = await shard.status(true);
      expect(sh2.watermark).toBeGreaterThanOrEqual(epochOf(w2.key.ts));
      trace.step("advance", { shard: 2 });
      trace.step("report", { reported: 2, scheduled: true, alarm: { At: 0 } });

      // First manifest write fails in R2 -> root catches error and re-schedules alarm!
      await runInDurableObject(root, async (r: GraphRootDO) => {
        const origPut = readInternal<unknown>(r, "putManifest");
        Reflect.set(r, "putManifest", () => Promise.reject(new Error("r2 put transient")));
        await r.alarm();
        Reflect.set(r, "putManifest", origPut);
      });
      const stAfterFail = await status(testEnv, graph);
      expect(stAfterFail.root.watermark).toBe(sh1.watermark);
      trace.step("fire", { running: true, scheduled: false, alarm: "Running" });
      trace.step("write_fails", { running: false, scheduled: true, alarm: { At: 2 } });

      // Retry alarm succeeds and publishes wm2!
      clock.advance(1_100);
      trace.step("tick", { alarm: { At: 1 } });
      trace.step("tick", { alarm: { At: 0 } });
      await runDurableObjectAlarm(root);
      const st2 = await status(testEnv, graph);
      expect(st2.root.watermark).toBe(sh2.watermark);
      trace.step("fire", { running: true, scheduled: false, alarm: "Running" });
      trace.step("written", { published: 2, running: false, alarm: "Unset" });

      const events = await session.lines();
      expect(eventsNamed(events, "root.report").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "root.manifest").length).toBeGreaterThanOrEqual(2);

      await expect(trace).toConformTo("specs/manifest-alarm.spock", {
        model: "fixed",
        requireActions: ["advance", "report", "fire", "written", "write_fails", "tick"],
      });

      const broken = createTrace({
        alarm: "Unset", running: false, due_now: false, meanwhile: false, scheduled: false,
        last_ago: 2, shard: 0, reported: 0, published: 0,
      })
        .step("advance", { shard: 1 })
        .step("report", { reported: 1, scheduled: true, alarm: "Unset" });
      await expect(broken).not.toConformTo("specs/manifest-alarm.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("manifest-monotonicity.spock: R2 watermark never regresses after SQL update failure, root restart, and shard split", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("mmono", 1, 1);
      const root = rootStub(testEnv, graph);

      // Flush once so shard 0 is registered at watermark wm1.
      await transact(testEnv, graph, { facts: [textFact("app:mm:1", "v1")] });
      const wm1 = await flushAndPublish(graph, clock, [0]);
      expect(wm1).toBeGreaterThan(0);

      const trace = createTrace({
        s0_wm: 0, split: false, s1_reported: false,
        db_published: 0, mem_published: 0, r2_synced: true, r2_wm: 0, max_observed_wm: 0,
      });

      // Shard 0 advances to higher watermark targetWm.
      const targetWm = wm1 + 50;
      const layoutBefore = await root.layout({ graph });
      const leaf0 = layoutBefore.shards[0];
      if (leaf0 === undefined) throw new Error("expected shard 0");
      await root.report({ graph, leaf: leaf0, watermark: targetWm, facts: 2, buckets: {} });
      trace.step("s0_advance", { s0_wm: 1 });

      // Alarm writes manifest(targetWm) to R2, then UPDATE root SET published fails!
      clock.advance(1_100);
      let refusal: Refusal = { refused: 0 };
      await runInDurableObject(root, async (r: GraphRootDO) => {
        refusal = refuseOnce(r, (q) => q.startsWith("UPDATE root SET published"));
        await r.alarm();
      });
      expect(refusal.refused).toBe(1);
      const mAfterFail = await readManifest(testEnv, graph, true);
      expect(mAfterFail?.watermark).toBe(targetWm);
      trace.step("alarm_sql_fail", { r2_wm: 1, max_observed_wm: 1, db_published: 0, r2_synced: false });

      // Root restarts: reloads stale db_published (= wm1 < targetWm) from SQLite.
      await evictDurableObject(root);
      trace.step("root_restart", { mem_published: 0, r2_synced: false });

      // Split shard 0 -> (1, 0) and (1, 1) before shard 1 has reported!
      await root.split({ graph, prefix: 0 });
      trace.step("start_split", { split: true });

      // Alarm runs: syncPublishedFromR2() learns targetWm from R2 so R2 watermark MUST NOT regress!
      clock.advance(1_100);
      await runInDurableObject(root, (r: GraphRootDO) => r.alarm());
      const mAfterSplitAlarm = await readManifest(testEnv, graph, true);
      expect(mAfterSplitAlarm?.watermark).toBe(targetWm);
      trace.step("alarm_ok", { db_published: 1, mem_published: 1, r2_synced: true, r2_wm: 1, max_observed_wm: 1 });

      // Shard 1 reports at targetWm and alarm succeeds cleanly.
      await root.report({ graph, leaf: { depth: 1, prefix: 1 }, watermark: targetWm, facts: 0, buckets: {} });
      trace.step("s1_report", { s1_reported: true });

      const events = await session.lines();
      expect(eventsNamed(events, "root.split").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "root.manifest").length).toBeGreaterThanOrEqual(2);
      expect(numField(lastEvent(events, "root.manifest"), "watermark")).toBe(targetWm);

      await expect(trace).toConformTo("specs/manifest-monotonicity.spock", {
        model: "fixed",
        requireActions: ["s0_advance", "alarm_sql_fail", "root_restart", "start_split", "alarm_ok", "s1_report"],
      });

      const broken = createTrace({
        s0_wm: 0, split: false, s1_reported: false,
        db_published: 0, mem_published: 0, r2_synced: true, r2_wm: 0, max_observed_wm: 0,
      })
        .step("s0_advance", { s0_wm: 1 })
        .step("alarm_sql_fail", { r2_wm: 1, max_observed_wm: 1, db_published: 0 })
        .step("root_restart", { mem_published: 0, r2_synced: false })
        .step("start_split", { split: true })
        .step("alarm_ok", { r2_wm: 0, max_observed_wm: 1 });
      await expect(broken).not.toConformTo("specs/manifest-monotonicity.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("read-your-writes.spock: RYW holds across tail reads, stale isolate cache, partition trim, and cross-session replay", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("ryw", 1, 1);
      const p0 = partitionStub(testEnv, graph, 0);
      const tok = "ryw-cross-tok";

      const fullTrace = createTrace({
        r2_wm: 0, cache_wm: 0, p_has_w1: false, p_has_w2: false, p_floor: 0,
        s1_after: 0, s1_token_wm: 0, s1_parts_has_p: false, s2_acked_w1: false, s2_token_wm: 0, ryw_ok: true,
      });
      const obsTrace = createTrace({ ryw_ok: true });

      // 1. Session s1 writes w1 and reads immediately via session tail before indexing!
      const w1 = await transact(testEnv, graph, { facts: [textFact("app:r:1", "w1")], clientRequestToken: tok });
      fullTrace.step("s1_write_w1", { p_has_w1: true, s1_after: 1, s1_parts_has_p: true });
      obsTrace.step("s1_write_w1", { ryw_ok: true });

      const q1 = await query(testEnv, graph, { query: "'app:v'(\"app:r:1\", V)", readToken: w1.readToken });
      expect(q1.rows.length).toBe(1);
      fullTrace.step("s1_read", { ryw_ok: true });
      obsTrace.step("s1_read", { ryw_ok: true });

      // 2. Publish wm1 -> s1 reads (advances token.watermark & prunes partitions).
      const wm1 = await flushAndPublish(graph, clock, [0]);
      expect(wm1).toBeGreaterThanOrEqual(epochOf(w1.key.ts));
      fullTrace.step("publish_wm1", { r2_wm: 1 });
      forgetManifest(graph);
      const m1 = await readManifest(testEnv, graph, true);
      expect(m1?.watermark).toBe(wm1);
      fullTrace.step("refresh_cache", { cache_wm: 1 });

      const q2 = await query(testEnv, graph, { query: "'app:v'(\"app:r:1\", V)", readToken: q1.readToken });
      expect(q2.rows.length).toBe(1);
      fullTrace.step("s1_read", { s1_token_wm: 1, s1_parts_has_p: false, ryw_ok: true });
      obsTrace.step("s1_read", { ryw_ok: true });

      // 3. Poison isolate manifest cache with stale watermark 0 -> s1 MUST bypass stale cache and still see w1!
      primeManifest(graph, { graph, partitions: 1, shards: 1, watermark: 0, buckets: {}, updatedAt: clock.now() });
      fullTrace.step("stale_isolate_cache", { cache_wm: 0 });
      const q3 = await query(testEnv, graph, { query: "'app:v'(\"app:r:1\", V)", readToken: q2.readToken });
      expect(q3.rows.length).toBe(1);
      fullTrace.step("s1_read", { ryw_ok: true });
      obsTrace.step("s1_read", { ryw_ok: true });

      // 4. Second session s2 replays w1's clientRequestToken within the token window (no s1 readToken) and reads -> MUST see w1!
      const s2Replay = await transact(testEnv, graph, { facts: [textFact("app:r:1", "w1")], clientRequestToken: tok });
      expect(s2Replay.replayed).toBe(true);
      expect(s2Replay.txId).toBe(w1.txId);
      fullTrace.step("s2_replay_w1", { s2_acked_w1: true, s2_token_wm: 1 });
      obsTrace.step("s2_replay_w1", { ryw_ok: true });

      const qS2 = await query(testEnv, graph, { query: "'app:v'(\"app:r:1\", V)", readToken: s2Replay.readToken });
      expect(qS2.rows.length).toBe(1);
      fullTrace.step("s2_read", { ryw_ok: true });
      obsTrace.step("s2_read", { ryw_ok: true });

      // 5. Session s1 writes w2, publish wm2, trim partition, read -> still sees both w1 & w2!
      const w2 = await transact(testEnv, graph, { facts: [textFact("app:r:2", "w2")], readToken: q3.readToken });
      fullTrace.step("s1_write_w2", { p_has_w2: true, s1_after: 2, s1_parts_has_p: true });
      obsTrace.step("s1_write_w2", { ryw_ok: true });

      const wm2 = await flushAndPublish(graph, clock, [0]);
      expect(wm2).toBeGreaterThanOrEqual(epochOf(w2.key.ts));
      fullTrace.step("publish_wm2", { r2_wm: 2 });

      await p0.watermark({ watermark: wm2 });
      clock.advance(15_000);
      await runDurableObjectAlarm(p0);
      expect((await p0.stats()).rows).toBe(0);
      fullTrace.step("trim_partition", { p_floor: 2 });

      const q4 = await query(testEnv, graph, { query: "'app:v'(S, V)", readToken: w2.readToken });
      expect(q4.rows.length).toBe(2);
      fullTrace.step("s1_read", { s1_token_wm: 2, s1_parts_has_p: false, ryw_ok: true });
      obsTrace.step("s1_read", { ryw_ok: true });

      const events = await session.lines();
      expect(eventsNamed(events, "partition.commit").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "root.manifest").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "partition.trim").length).toBeGreaterThanOrEqual(1);

      await expect(fullTrace).toConformTo("specs/read-your-writes.spock", {
        model: "fixed",
        requireActions: ["s1_write_w1", "publish_wm1", "stale_isolate_cache", "s1_write_w2", "publish_wm2", "trim_partition", "s1_read", "s2_replay_w1", "s2_read"],
      });
      await expect(obsTrace).toConformTo("specs/read-your-writes.spock", {
        model: "trace_observed",
        requireActions: ["s1_write_w1", "s1_write_w2", "s1_read", "s2_replay_w1", "s2_read"],
      });

      const broken = createTrace({ ryw_ok: true })
        .step("s1_write_w1", { ryw_ok: true })
        .step("s1_read", { ryw_ok: false });
      await expect(broken).not.toConformTo("specs/read-your-writes.spock", { model: "trace_observed" });
    } finally {
      clock.restore();
    }
  });

  it("manifest-swr.spock: colo cache SWR serves bounded stale manifest while strict 1s and readToken readers stay fresh/monotonic", async () => {
    const clock = useVirtualClock();
    try {
      const { graph } = await startTracedGraph("mswr", 1, 1);
      const cacheOrigin = "https://poneglyph-swr.test";
      const swrEnv: StorageEnv = { ...testEnv, CACHE_ORIGIN: cacheOrigin };

      const w1 = await transact(swrEnv, graph, { facts: [textFact("app:e:1", "v1")] });
      await flushAndPublish(graph, clock);

      const trace = createTrace({
        r2_wm: 1, cache_wm: 0, cache_age: 2, swr_in_flight: false,
        last_served_wm: 0, last_served_age: 0, last_mode: 0,
      });

      // Strict read misses empty colo cache, reads R2 v1, populates colo cache fresh (age 0).
      forgetManifest(graph);
      const m1 = await readManifest(swrEnv, graph, false);
      expect(m1).not.toBeNull();
      const wm1 = m1?.watermark ?? 0;
      expect(wm1).toBeGreaterThanOrEqual(epochOf(w1.key.ts));
      trace.step("read_strict", { cache_wm: 1, cache_age: 0, swr_in_flight: false, last_served_wm: 1, last_served_age: 0, last_mode: 1 });

      // Write and publish v2 to R2.
      const w2 = await transact(swrEnv, graph, { facts: [textFact("app:e:2", "v2")] });
      await flushAndPublish(graph, clock);
      const wm2 = epochOf(w2.key.ts);
      expect(wm2).toBeGreaterThan(wm1);
      trace.step("publish_v2", { r2_wm: 2 });

      // Advance clock 10 s (> 1 s strict TTL, <= 60 s maxStalenessMs) and clear isolate cache.
      clock.advance(10_000);
      forgetManifest(graph);
      trace.step("age_cache", { cache_age: 1 });

      // Opt-in SWR read (`maxStalenessMs: 60_000`) serves cached v1 immediately and schedules SWR refresh!
      const mSwr = await readManifest(swrEnv, graph, false, 60_000);
      expect(mSwr?.watermark).toBe(wm1);
      trace.step("read_swr", { swr_in_flight: true, last_served_wm: 1, last_served_age: 1, last_mode: 2 });

      // A `readToken` reader requiring w2 MUST bypass stale cached v1 even when maxStalenessMs is set!
      forgetManifest(graph);
      const ans = await query(swrEnv, graph, {
        query: "app:v(E, V)",
        readToken: w2.readToken,
        maxStalenessMs: 60_000,
      });
      expect(ans.rows).toHaveLength(2);
      trace.step("read_with_token_v2", { cache_wm: 2, cache_age: 0, swr_in_flight: false, last_served_wm: 2, last_served_age: 0, last_mode: 3 });

      await expect(trace).toConformTo("specs/manifest-swr.spock", {
        model: "fixed",
        requireActions: ["read_strict", "publish_v2", "age_cache", "read_swr", "read_with_token_v2"],
      });

      const broken = createTrace({
        r2_wm: 1, cache_wm: 0, cache_age: 2, swr_in_flight: false,
        last_served_wm: 0, last_served_age: 0, last_mode: 0,
      })
        .step("read_strict", { cache_wm: 1, cache_age: 0, last_served_wm: 1, last_served_age: 0, last_mode: 1 })
        .step("publish_v2", { r2_wm: 2 })
        .step("age_cache", { cache_age: 1 })
        .step("read_with_token_v2", { swr_in_flight: true, last_served_wm: 1, last_served_age: 1, last_mode: 3 });
      await expect(broken).not.toConformTo("specs/manifest-swr.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });
});
