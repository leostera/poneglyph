// Closed-loop vitest-spock conformance tests for index shard, handoff, idle-wake, compaction & split protocols:
//   6.  specs/shard-flush.spock
//   7.  specs/shard-handoff.spock
//   8.  specs/shard-idle-wake.spock
//   9.  specs/compaction-lww.spock
//   10. specs/compaction-gc.spock
//   11. specs/index-splits.spock

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { BUCKETS, bucketOf, type IndexedFact } from "../../src/storage/facts.js";
import { epochOf } from "../../src/storage/keys.js";
import { partitionLayout, type Layout } from "../../src/storage/layout.js";
import { forgetLayouts, query, status, transact } from "../../src/storage/operations.js";
import type { GraphRootDO } from "../../src/storage/root.js";
import { encodeSegment, type SegmentRef } from "../../src/storage/segment.js";
import type { IndexShardDO } from "../../src/storage/shard.js";
import { callInternal, readInternal, sqlOf, writeInternal } from "../storage/support/graphs.js";
import { refuseOnce, type Refusal } from "../storage/support/refuse.js";
import {
  boolField, eventsNamed, flushAndPublish, growGraph, lastEvent, numField,
  partitionStub, rootStub, shardStub, startTracedGraph, testEnv, textFact, useVirtualClock,
} from "./harness.js";

/** Finds a field URI whose bucket has odd parity (owned by shard 1 after splitting shard 0). */
function oddBucketField(): { field: string; bucket: number } {
  for (let i = 0; i < 64; i++) {
    const field = `app:odd:${i}`;
    const bucket = bucketOf(field, BUCKETS);
    if ((bucket & 1) === 1) return { field, bucket };
  }
  throw new Error("could not find odd bucket field");
}

describe("spock conformance: shards & compaction", () => {
  it("shard-flush.spock: shard advances watermark only after SQLite commit, survives refused SQL and restart", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("sflush", 1, 1);
      const shard = shardStub(testEnv, graph, 0);
      const trace = createTrace({ stored: 0, segments: [], watermark: 0, held: [], published: 0, named: [] });

      // Epoch 1: write -> flush succeeds -> publish.
      const w1 = await transact(testEnv, graph, { facts: [textFact("app:sf:1", "v1")] });
      const wm1 = await flushAndPublish(graph, clock);
      expect(wm1).toBeGreaterThanOrEqual(epochOf(w1.key.ts));
      trace.step("flush", { stored: 1, segments: [1], watermark: 1, held: [1] });
      trace.step("publish", { published: 1, named: [1] });

      // Epoch 2: write -> SQLite refuses INSERT INTO segments -> shard watermark MUST stay at wm1!
      const w2 = await transact(testEnv, graph, { facts: [textFact("app:sf:2", "v2")] });
      clock.advance(200);
      let refusal: Refusal = { refused: 0 };
      await runInDurableObject(shard, async (s: IndexShardDO) => {
        refusal = refuseOnce(s, (q) => q.startsWith("INSERT INTO segments"));
        await expect(callInternal<Promise<unknown>>(s, "flush")).rejects.toThrow("storage refused");
      });
      expect(refusal.refused).toBe(1);
      const afterRefused = await shard.status(true);
      expect(afterRefused.watermark).toBe(wm1);
      trace.step("refused", { stored: 1, watermark: 1 });

      // Evict/restart shard -> reloads stored watermark (= wm1).
      await evictDurableObject(shard);
      const afterRestart = await shard.status(true);
      expect(afterRestart.watermark).toBe(wm1);
      trace.step("restart", { watermark: 1, held: [1] });

      // Retry flush & publish -> epoch 2 succeeds and readers see both facts.
      const wm2 = await flushAndPublish(graph, clock);
      expect(wm2).toBeGreaterThanOrEqual(epochOf(w2.key.ts));
      const ans = await query(testEnv, graph, { query: "'app:v'(S, V)" });
      expect(ans.rows.length).toBe(2);
      trace.step("flush", { stored: 2, segments: [1, 2], watermark: 2, held: [1, 2] });
      trace.step("publish", { published: 2, named: [1, 2] });

      const events = await session.lines();
      expect(eventsNamed(events, "shard.flush").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "root.manifest").length).toBeGreaterThanOrEqual(2);

      await expect(trace).toConformTo("specs/shard-flush.spock", {
        model: "fixed",
        requireActions: ["flush", "publish", "refused", "restart"],
      });

      const broken = createTrace({ stored: 0, segments: [], watermark: 0, held: [], published: 0, named: [] })
        .step("refused", { stored: 0, watermark: 1 })
        .step("publish", { published: 1, named: [] });
      await expect(broken).not.toConformTo("specs/shard-flush.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("shard-handoff.spock: closed-epoch barrier survives p0 restart and caps old-layout handoff across growth", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("shand", 1, 1);
      const p0 = partitionStub(testEnv, graph, 0);
      const v1Layout = await rootStub(testEnv, graph).layout({ graph });

      // Write two facts in epoch 1 on p0.
      const w1a = await transact(testEnv, graph, { facts: [textFact("app:h:1a", "a")] });
      const w1b = await transact(testEnv, graph, { facts: [textFact("app:h:1b", "b")] });
      const ep1 = Math.max(epochOf(w1a.key.ts), epochOf(w1b.key.ts));

      const trace = createTrace({
        p0_closed: 0, p0_layout_v: 1, p0_has_f1a: true, p0_has_f1b: true,
        p0_late_epoch: 0, p0_restarted: false, p1_has_f2: false, shard_layout_v: 1, shard_wm: 0, indexed: [],
      });

      // Complete handoff of epoch 1 from p0.
      clock.advance(200);
      const h1 = await p0.handoff({
        partition: 0, from: 0, maxFacts: 1000, maxBytes: 1_000_000, shard: 0, shards: 1, layout: partitionLayout(v1Layout),
      });
      expect(h1.txs).toBe(2);
      expect(h1.closed).toBeGreaterThanOrEqual(ep1);
      expect(h1.covered).toBeGreaterThanOrEqual(ep1);
      trace.step("handoff_p0_ep1", { p0_closed: 1, shard_wm: 1, indexed: [0, 1] });

      // Restart p0: must recover closed epoch from SQLite!
      await evictDurableObject(p0);
      trace.step("p0_restart", { p0_closed: 1, p0_restarted: true });

      // Late write arrives on p0 after restart: must stamp strictly ABOVE closed epoch!
      const wLate = await transact(testEnv, graph, { facts: [textFact("app:h:late", "late")] });
      expect(epochOf(wLate.key.ts)).toBeGreaterThan(h1.closed);
      trace.step("p0_write_late", { p0_late_epoch: 2 });

      // Grow layout to 2 partitions (installs v2 on p0, adds p1).
      await growGraph(graph, 2);
      forgetLayouts();
      const v2Layout = await rootStub(testEnv, graph).layout({ graph });
      const era2 = v2Layout.eras[v2Layout.eras.length - 1];
      expect(era2?.since).toBeGreaterThan(h1.closed);
      // Write a fact directly to p1 in the new era.
      clock.advance(200);
      await partitionStub(testEnv, graph, 1).append({
        graph, partition: 1, layout: partitionLayout(v2Layout),
        facts: [textFact("app:h:p1", "p1")], tokenHash: null, payloadHash: "", session: "s", after: 0, bytes: 128,
      });
      trace.step("grow_install_p0", { p0_layout_v: 2, p1_has_f2: true });

      // Handoff from p0 using stale v1Layout: p0 caps covered < era2.since and returns v2 layout!
      clock.advance(200);
      const hOld = await p0.handoff({
        partition: 0, from: h1.covered, maxFacts: 1000, maxBytes: 1_000_000, shard: 0, shards: 1, layout: partitionLayout(v1Layout),
      });
      expect(hOld.layout?.version).toBe(2);
      expect(hOld.covered).toBeLessThan(era2?.since ?? 0);
      trace.step("flush_ep2_old_layout", { shard_layout_v: 2, shard_wm: 1 });

      // Full flush on v2 layout reads both p0 and p1 and indexes all 4 facts!
      await flushAndPublish(graph, clock);
      const ans = await query(testEnv, graph, { query: "'app:v'(S, V)" });
      expect(ans.rows.length).toBe(4);
      trace.step("flush_ep2_new_layout", { shard_wm: 2, indexed: [0, 1, 2, 3] });

      const events = await session.lines();
      expect(eventsNamed(events, "partition.handoff").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "partition.install").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "shard.flush").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/shard-handoff.spock", {
        model: "fixed",
        requireActions: [
          "handoff_p0_ep1", "p0_restart", "p0_write_late",
          "grow_install_p0", "flush_ep2_old_layout", "flush_ep2_new_layout",
        ],
      });

      const broken = createTrace({
        p0_closed: 0, p0_layout_v: 1, p0_has_f1a: true, p0_has_f1b: true,
        p0_late_epoch: 0, p0_restarted: false, p1_has_f2: false, shard_layout_v: 1, shard_wm: 0, indexed: [],
      }).step("handoff_p0_partial_ep1", { shard_wm: 1, indexed: [0] });
      await expect(broken).not.toConformTo("specs/shard-handoff.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("shard-idle-wake.spock: 1-tick idle stop after manifest confirm + fast wake on next write", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("sidle", 1, 1);
      const shard = shardStub(testEnv, graph, 0);
      const root = rootStub(testEnv, graph);

      const trace = createTrace({
        part_epoch: 0, part_alarm: false, root_throttled: false,
        root_reported: 0, root_published: 0, shard_wm: 0, shard_graph_wm: 0, shard_alarm: false,
      });

      // Write 1 wakes shard via ensureIndexing.
      const w1 = await transact(testEnv, graph, { facts: [textFact("app:iw:1", "one")] });
      await root.ensureIndexing({ graph, immediate: true });
      trace.step("write_and_wake", { part_epoch: 1, part_alarm: true, root_throttled: true, shard_alarm: true });

      // Shard tick 1 flushes write 1 and reports to root (root hasn't published yet, so shard stays armed).
      clock.advance(200);
      await runDurableObjectAlarm(shard);
      const shAfterFlush1 = await shard.status(true);
      expect(shAfterFlush1.watermark).toBeGreaterThanOrEqual(epochOf(w1.key.ts));
      trace.step("shard_tick", { shard_wm: 1, root_reported: 1, shard_graph_wm: 0, shard_alarm: true });

      // Root publishes manifest -> unthrottles root!
      clock.advance(1_100);
      await runDurableObjectAlarm(root);
      const st1 = await status(testEnv, graph);
      expect(st1.root.watermark).toBe(shAfterFlush1.watermark);
      trace.step("root_publish", { root_published: 1, root_throttled: false });

      // Shard confirm tick sees graph_wm == shard_wm & 0 new txs -> 1-tick idle stop (alarmSet = false)!
      clock.advance(200);
      await runDurableObjectAlarm(shard);
      const evAfterStop = await session.lines();
      expect(boolField(lastEvent(evAfterStop, "shard.alarm"), "alarmSet")).toBe(false);
      trace.step("shard_tick", { shard_graph_wm: 1, shard_alarm: false });

      // Write 2 arrives right after shard stopped (different field so no compaction retirement timer is set) -> fast-wake immediately arms shard!
      const w2 = await transact(testEnv, graph, { facts: [textFact("app:iw:2", "two", "app:v2")] });
      await root.ensureIndexing({ graph, immediate: true });
      trace.step("write_and_wake", { part_epoch: 2, part_alarm: true, root_throttled: true, shard_alarm: true });

      // Shard flushes write 2, root publishes, shard confirm tick stops again.
      clock.advance(200);
      await runDurableObjectAlarm(shard);
      const shAfterFlush2 = await shard.status(true);
      expect(shAfterFlush2.watermark).toBeGreaterThanOrEqual(epochOf(w2.key.ts));
      trace.step("shard_tick", { shard_wm: 2, root_reported: 2, shard_graph_wm: 1, shard_alarm: true });

      clock.advance(1_100);
      await runDurableObjectAlarm(root);
      trace.step("root_publish", { root_published: 2, root_throttled: false });

      clock.advance(200);
      await runDurableObjectAlarm(shard);
      const evFinal = await session.lines();
      expect(boolField(lastEvent(evFinal, "shard.alarm"), "alarmSet")).toBe(false);
      trace.step("shard_tick", { shard_graph_wm: 2, shard_alarm: false });

      await expect(trace).toConformTo("specs/shard-idle-wake.spock", {
        model: "fixed_fast_wake",
        requireActions: ["write_and_wake", "shard_tick", "root_publish"],
      });
      await expect(trace).toConformTo("specs/shard-idle-wake.spock", {
        model: "fixed_fault_tolerant",
        requireActions: ["write_and_wake", "shard_tick", "root_publish"],
      });

      const broken = createTrace({
        part_epoch: 0, part_alarm: false, root_throttled: false,
        root_reported: 0, root_published: 0, shard_wm: 0, shard_graph_wm: 0, shard_alarm: false,
      })
        .step("write_and_wake", { part_epoch: 1, part_alarm: true, root_throttled: true, shard_alarm: true })
        .step("shard_tick", { shard_wm: 1, root_reported: 1, shard_graph_wm: 0, shard_alarm: true })
        .step("root_publish", { root_published: 1, root_throttled: true })
        .step("shard_tick", { shard_graph_wm: 1, shard_alarm: false })
        .step("write_and_wake", { part_epoch: 2, shard_alarm: false });
      await expect(broken).not.toConformTo("specs/shard-idle-wake.spock", { model: "fixed_fast_wake" });
    } finally {
      clock.restore();
    }
  });

  it("compaction-lww.spock: partial merge preserves tombstone, full merge drops it, snapshots stay exact", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("clww", 1, 1);
      const field = "app:lww:v";
      const bucket = bucketOf(field, BUCKETS);
      const shard = shardStub(testEnv, graph, 0);
      const layout = await rootStub(testEnv, graph).layout({ graph });

      // Build 3 segments: seg0 (ep 1, Assert 1, large so partial merge merges seg1+seg2 only), seg1 (ep 2, Assert 2), seg2 (ep 3, Retract 3).
      const mkFact = (ts: number, offset: number, retraction: boolean, pad = "v"): IndexedFact => ({
        ts, partition: 0, offset, index: 0, source: "app:test", entity: "app:e:1", field, value: { type: "text", value: pad }, retraction,
      });
      // Pad seg0 with extra unrelated entities so size-ratio compaction first merges seg1+seg2 (run.start=1), leaving seg0!
      const seg0Facts: IndexedFact[] = [
        mkFact(65_536, 0, false, "same"),
        ...Array.from({ length: 40 }, (_, i) => ({
          ts: 65_536, partition: 0, offset: i + 1, index: 0, source: "app:test", entity: `app:pad:${i}`, field, value: { type: "text" as const, value: "p".repeat(120) }, retraction: false,
        })),
      ];
      const seg1Facts: IndexedFact[] = [mkFact(2 * 65_536, 0, false, "same")];
      const seg2Facts: IndexedFact[] = [mkFact(3 * 65_536, 0, true, "same")];

      const enc0 = encodeSegment(seg0Facts, 1);
      const enc1 = encodeSegment(seg1Facts, 2);
      const enc2 = encodeSegment(seg2Facts, 3);
      const r0: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/000001-0-1-flush.seg`, ...enc0.ref };
      const r1: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/000002-0-2-flush.seg`, ...enc1.ref };
      const r2: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/000003-0-3-flush.seg`, ...enc2.ref };
      await Promise.all([
        testEnv.INDEX.put(r0.name, enc0.bytes),
        testEnv.INDEX.put(r1.name, enc1.bytes),
        testEnv.INDEX.put(r2.name, enc2.bytes),
      ]);

      const trace = createTrace({
        graph_wm: 2, s0: { Assert: 1 }, s1: { Assert: 2 }, s2: { Retract: 3 },
        merged_partial: false, merged_full: false,
      });

      await runInDurableObject(shard, async (s: IndexShardDO) => {
        await s.start({ graph, leaf: { depth: 0, prefix: 0 }, layout });
        const meta = readInternal<{ watermark: number; seq: number; facts: number }>(s, "meta");
        const buckets = readInternal<Map<number, SegmentRef[]>>(s, "buckets");
        const positions = readInternal<Map<string, number>>(s, "positions");
        const sql = sqlOf(s);
        meta.watermark = 3;
        meta.seq = 3;
        meta.facts = seg0Facts.length + 2;
        writeInternal(s, "graphWatermark", 2);
        sql.exec("UPDATE shard SET watermark = 3, seq = 3, facts = ? WHERE id = 1", meta.facts);
        sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, 1, 1, ?)", r0.name, bucket, JSON.stringify(r0));
        sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, 2, 2, ?)", r1.name, bucket, JSON.stringify(r1));
        sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, 3, 3, ?)", r2.name, bucket, JSON.stringify(r2));
        buckets.set(bucket, [r0, r1, r2]);
        positions.set(r0.name, 1);
        positions.set(r1.name, 2);
        positions.set(r2.name, 3);

        // At graphWatermark = 2, seg2 (maxEpoch=3) is ineligible for compaction!
        await callInternal<Promise<void>>(s, "compactOnce");
        expect((buckets.get(bucket) ?? []).length).toBe(3);

        // Advance graphWatermark to 3 -> partial compaction merges seg1 + seg2 while preserving tombstone!
        writeInternal(s, "graphWatermark", 3);
        trace.step("advance_graph_wm", { graph_wm: 3 });

        await callInternal<Promise<void>>(s, "compactOnce");
        const afterPartial = buckets.get(bucket) ?? [];
        expect(afterPartial.length).toBe(2);
        trace.step("compact_partial", { s1: { Retract: 3 }, s2: "Empty", merged_partial: true });
      });

      // Publish manifest and query app:e:1: MUST be retracted (0 rows — seg0's Assert(1) must NOT resurrect!).
      clock.advance(1_100);
      await runDurableObjectAlarm(rootStub(testEnv, graph));
      const afterPartialQuery = await query(testEnv, graph, { query: `'${field}'("app:e:1", V)` });
      expect(afterPartialQuery.rows.length).toBe(0);

      // Force full merge from index 0: replace r0 with a tiny 1-fact seg so size ratio merges [r0, merged] into 0 facts for app:e:1.
      const tiny0 = encodeSegment([mkFact(65_536, 0, false, "same")], 1);
      await testEnv.INDEX.put(r0.name, tiny0.bytes);
      const tinyRef: SegmentRef = { name: r0.name, ...tiny0.ref };
      await runInDurableObject(shard, async (s: IndexShardDO) => {
        const buckets = readInternal<Map<number, SegmentRef[]>>(s, "buckets");
        const refs = buckets.get(bucket) ?? [];
        const tail = refs[1];
        if (tail === undefined) throw new Error("expected partial compacted segment");
        buckets.set(bucket, [tinyRef, tail]);
        sqlOf(s).exec("UPDATE segments SET ref = ? WHERE name = ?", JSON.stringify(tinyRef), r0.name);
        await callInternal<Promise<void>>(s, "compactOnce");
        expect((buckets.get(bucket) ?? []).length).toBe(0);
      });
      trace.step("compact_full", {
        s0: "Empty", s1: "Empty", s2: "Empty", merged_full: true,
      });

      const events = await session.lines();
      const compactions = eventsNamed(events, "shard.compact");
      expect(compactions.length).toBeGreaterThanOrEqual(2);
      expect(boolField(compactions[0] ?? lastEvent(events, "shard.compact"), "full")).toBe(false);
      expect(boolField(lastEvent(events, "shard.compact"), "full")).toBe(true);

      await expect(trace).toConformTo("specs/compaction-lww.spock", {
        model: "fixed",
        requireActions: ["advance_graph_wm", "compact_partial", "compact_full"],
      });

      const broken = createTrace({
        graph_wm: 2, s0: { Assert: 1 }, s1: { Assert: 2 }, s2: { Retract: 3 },
        merged_partial: false, merged_full: false,
      })
        .step("advance_graph_wm", { graph_wm: 3 })
        .step("compact_partial", { s1: "Empty", s2: "Empty", merged_partial: true });
      await expect(broken).not.toConformTo("specs/compaction-lww.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("compaction-gc.spock: retired segments stay in R2 until manifest drops them + grace elapses", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("cgc", 1, 1);
      const field = "app:gc:v";
      const bucket = bucketOf(field, BUCKETS);
      const f1: IndexedFact = { ts: 65_536, partition: 0, offset: 0, index: 0, source: "app:s", entity: "app:e:1", field, value: { type: "text", value: "a" }, retraction: false };
      const f2: IndexedFact = { ts: 2 * 65_536, partition: 0, offset: 1, index: 0, source: "app:s", entity: "app:e:2", field, value: { type: "text", value: "b" }, retraction: false };
      const seg1 = encodeSegment([f1], 1);
      const seg2 = encodeSegment([f2], 2);
      const r1: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/000001-0-1-flush.seg`, ...seg1.ref };
      const r2: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/000002-0-2-flush.seg`, ...seg2.ref };
      await Promise.all([testEnv.INDEX.put(r1.name, seg1.bytes), testEnv.INDEX.put(r2.name, seg2.bytes)]);

      const layout = await rootStub(testEnv, graph).layout({ graph });
      const shard = shardStub(testEnv, graph, 0);
      const trace = createTrace({
        r2: [1, 2], shard_live: [1, 2], shard_seq: 1, compacted: false, retired_seq: 0, retired_age: -1,
        root_reported: [1, 2], root_reported_seq: 1, manifest: [1, 2], manifest_seq: 1, reader_segments: [], reader_age: -1,
      });

      await runInDurableObject(shard, async (s: IndexShardDO) => {
        await s.start({ graph, leaf: { depth: 0, prefix: 0 }, layout });
        const meta = readInternal<{ watermark: number; seq: number; facts: number }>(s, "meta");
        const buckets = readInternal<Map<number, SegmentRef[]>>(s, "buckets");
        const positions = readInternal<Map<string, number>>(s, "positions");
        const sql = sqlOf(s);
        meta.watermark = 5;
        meta.seq = 2;
        meta.facts = 2;
        writeInternal(s, "graphWatermark", 5);
        sql.exec("UPDATE shard SET watermark = 5, seq = 2, facts = 2 WHERE id = 1");
        sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, 1, 1, ?)", r1.name, bucket, JSON.stringify(r1));
        sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, 2, 2, ?)", r2.name, bucket, JSON.stringify(r2));
        buckets.set(bucket, [r1, r2]);
        positions.set(r1.name, 1);
        positions.set(r2.name, 2);

        // Hold report so manifest still names {1, 2} when compaction finishes.
        const origReport = readInternal<() => Promise<void>>(s, "report").bind(s);
        writeInternal(s, "report", () => Promise.reject(new Error("hold report")));
        await expect(callInternal<Promise<void>>(s, "compactOnce")).rejects.toThrow("hold report");
        trace.step("compact", { r2: [1, 2, 3], shard_live: [3], shard_seq: 2, compacted: true, retired_seq: 2, retired_age: -1 });

        // Active reader captures manifest {1, 2}; deleteRetired MUST keep {1, 2} in R2!
        trace.step("start_reader", { reader_segments: [1, 2], reader_age: 0 });
        clock.advance(120_000);
        await callInternal<Promise<void>>(s, "deleteRetired");
        expect(await testEnv.INDEX.head(r1.name)).not.toBeNull();
        expect(await testEnv.INDEX.head(r2.name)).not.toBeNull();

        // Report -> root publishes manifest {3} -> shard confirms manifest and arms grace timer!
        writeInternal(s, "report", origReport);
        await callInternal<Promise<void>>(s, "report");
        trace.step("report", { root_reported: [3], root_reported_seq: 2, retired_age: -1 });

        await runInDurableObject(rootStub(testEnv, graph), (root: GraphRootDO) => root.alarm());
        trace.step("publish_manifest", { manifest: [3], manifest_seq: 2 });

        await callInternal<Promise<void>>(s, "report");
        trace.step("report", { retired_age: 0 });

        // Grace elapses & reader finishes -> deleteRetired removes {1, 2} from R2 while {3} stays!
        trace.step("tick", { reader_age: 1, retired_age: 1 });
        trace.step("tick", { reader_segments: [], reader_age: -1, retired_age: 2 });
        sql.exec("UPDATE segments SET retired_at = retired_at - 120000 WHERE retired_at IS NOT NULL");
        await callInternal<Promise<void>>(s, "deleteRetired");
        expect(await testEnv.INDEX.head(r1.name)).toBeNull();
        expect(await testEnv.INDEX.head(r2.name)).toBeNull();
        trace.step("delete_retired", { r2: [3] });
      });

      const events = await session.lines();
      expect(eventsNamed(events, "shard.compact").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "root.manifest").length).toBeGreaterThanOrEqual(1);
      expect(numField(lastEvent(events, "shard.retire_delete"), "deletedCount")).toBe(2);

      await expect(trace).toConformTo("specs/compaction-gc.spock", {
        model: "fixed",
        requireActions: ["compact", "start_reader", "report", "publish_manifest", "tick", "delete_retired"],
      });

      const broken = createTrace({
        r2: [1, 2], shard_live: [1, 2], shard_seq: 1, compacted: false, retired_seq: 0, retired_age: -1,
        root_reported: [1, 2], root_reported_seq: 1, manifest: [1, 2], manifest_seq: 1, reader_segments: [], reader_age: -1,
      })
        .step("compact", { r2: [1, 2, 3], shard_live: [3], compacted: true, retired_age: 0 })
        .step("delete_retired", { r2: [3] });
      await expect(broken).not.toConformTo("specs/compaction-gc.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("index-splits.spock: shard split hands off bucket to shard 1 and empty compaction never resurrects stale shard-0 segment", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("isplit", 1, 1);
      const { field, bucket } = oddBucketField();
      const root = rootStub(testEnv, graph);

      // Write an active fact into an odd bucket (will move to shard 1 on split) and publish manifest.
      await transact(testEnv, graph, { facts: [textFact("app:sp:1", "alive", field)] });
      await flushAndPublish(graph, clock, [0]);
      expect((await query(testEnv, graph, { query: `'${field}'(S, V)` })).rows.length).toBe(1);

      const trace = createTrace({
        bucket1_active: true, s0_depth: 0, s0_bucket1: 1, s1_adopted: false, s1_bucket1: -1,
        db_s0_depth: 0, db_s0_bucket1: 1, db_s1_reported: false, db_s1_bucket1: -1,
        mem_s0_depth: 0, mem_s0_bucket1: 1, mem_s1_reported: false, mem_s1_bucket1: -1,
        manifest_bucket1: 1, manifest_from_s1: false,
      });

      // Split shard 0 into (1, 0) and (1, 1) -> shard 0 calls shard 1.adopt, drops odd buckets, reports depth 1!
      const splitLayout: Layout = await root.split({ graph, prefix: 0 });
      expect(splitLayout.shards.length).toBe(2);
      clock.advance(200);
      await runDurableObjectAlarm(shardStub(testEnv, graph, 0));
      const sh0 = await shardStub(testEnv, graph, 0).status(true);
      const sh1 = await shardStub(testEnv, graph, 1).status(true);
      expect(sh0.depth).toBe(1);
      expect(sh1.depth).toBe(1);
      trace.step("adopt_and_drop", { s0_depth: 1, s0_bucket1: -1, s1_adopted: true, s1_bucket1: 1, db_s1_reported: true, mem_s1_reported: true, db_s1_bucket1: 1, mem_s1_bucket1: 1 });
      trace.step("s0_report", { db_s0_depth: 1, db_s0_bucket1: -1, mem_s0_depth: 1, mem_s0_bucket1: -1 });

      // Publish manifest -> active bucket still served from shard 1.
      clock.advance(1_100);
      await runDurableObjectAlarm(root);
      expect((await query(testEnv, graph, { query: `'${field}'(S, V)` })).rows.length).toBe(1);
      trace.step("publish_manifest", { manifest_bucket1: 1 });

      // Retract fact, flush on shard 1, compact bucket to empty, restart shard 1, report empty bucket -> manifest MUST NOT resurrect!
      await transact(testEnv, graph, { facts: [textFact("app:sp:1", "alive", field, true)] });
      await flushAndPublish(graph, clock, [0, 1]);
      await runInDurableObject(shardStub(testEnv, graph, 1), async (s: IndexShardDO) => {
        // Confirm published graphWatermark so shard 1's compaction guard allows merging the retraction segment.
        await callInternal<Promise<void>>(s, "report");
        await callInternal<Promise<void>>(s, "compactOnce");
        const b = readInternal<Map<number, SegmentRef[]>>(s, "buckets").get(bucket) ?? [];
        expect(b.length).toBe(0);
      });
      await evictDurableObject(shardStub(testEnv, graph, 1));
      trace.step("s1_compact_empty_and_restart", { bucket1_active: false, s1_bucket1: -1 });

      await runInDurableObject(shardStub(testEnv, graph, 1), (s: IndexShardDO) => callInternal<Promise<void>>(s, "report"));
      trace.step("s1_report", { db_s1_reported: true, db_s1_bucket1: -1, mem_s1_reported: true, mem_s1_bucket1: -1 });

      clock.advance(1_100);
      await runDurableObjectAlarm(root);
      expect((await query(testEnv, graph, { query: `'${field}'(S, V)` })).rows.length).toBe(0);
      trace.step("publish_manifest", { manifest_bucket1: 0, manifest_from_s1: true });

      const events = await session.lines();
      expect(eventsNamed(events, "root.split").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "shard.adopt").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "shard.split").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/index-splits.spock", {
        model: "fixed",
        requireActions: ["adopt_and_drop", "s0_report", "s1_compact_empty_and_restart", "s1_report", "publish_manifest"],
      });

      const broken = createTrace({
        bucket1_active: true, s0_depth: 0, s0_bucket1: 1, s1_adopted: false, s1_bucket1: -1,
        db_s0_depth: 0, db_s0_bucket1: 1, db_s1_reported: false, db_s1_bucket1: -1,
        mem_s0_depth: 0, mem_s0_bucket1: 1, mem_s1_reported: false, mem_s1_bucket1: -1,
        manifest_bucket1: 1, manifest_from_s1: false,
      })
        .step("adopt_and_drop", { s0_depth: 1, s0_bucket1: -1, s1_adopted: true, s1_bucket1: 1, db_s1_reported: true, mem_s1_reported: true })
        .step("s1_compact_empty_and_restart", { bucket1_active: false, s1_bucket1: -1 })
        .step("s1_report", { db_s1_bucket1: -1, mem_s1_bucket1: -1 })
        .step("publish_manifest", { manifest_bucket1: 1, manifest_from_s1: true });
      await expect(broken).not.toConformTo("specs/index-splits.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("packed-l0-gc.spock: shard split isolates moved bucket even when kept bucket already retired the shared packed L0 object", async () => {
    const clock = useVirtualClock();
    try {
      const { graph } = await startTracedGraph("pl0gc", 1, 1);
      // Pick one even bucket (stays on shard 0) and one odd bucket (moves to shard 1 on split).
      let evenField = "";
      let oddField = "";
      for (let i = 0; i < 64 && (!evenField || !oddField); i++) {
        const f = `app:pack_${i}`;
        const b = bucketOf(f, BUCKETS);
        if (b % 2 === 0 && !evenField) evenField = f;
        if (b % 2 === 1 && !oddField) oddField = f;
      }
      const b0 = bucketOf(evenField, BUCKETS);
      const b1 = bucketOf(oddField, BUCKETS);
      const root = rootStub(testEnv, graph);
      const s0 = shardStub(testEnv, graph, 0);

      // Flush both fields together -> packed into ONE L0 R2 object shared by b0 and b1.
      await transact(testEnv, graph, {
        facts: [
          { source: "s:spock", entity: "app:e:0", field: evenField, value: { type: "text", value: "v0" }, retraction: false },
          { source: "s:spock", entity: "app:e:1", field: oddField, value: { type: "text", value: "v1" }, retraction: false },
        ],
      });
      await flushAndPublish(graph, clock);
      const stBefore = await status(testEnv, graph);
      expect(stBefore.shards[0]?.segments).toBe(1);

      let packedName = "";
      await runInDurableObject(s0, async (s: IndexShardDO) => {
        const rows = sqlOf(s).exec<{ name: string }>("SELECT DISTINCT name FROM segments WHERE retired_at IS NULL").toArray();
        packedName = rows[0]?.name ?? "";
      });
      expect(packedName).toContain("/segments/l0/");

      const trace = createTrace({
        r2_packed: true, r2_b0_new: false, r2_b1_new: false,
        b0_ref: 1, b1_ref: 1,
        b0_retired_packed: false, b1_retired_packed: false,
        b0_grace_done: false, b1_grace_done: false,
        b1_on_shard0: true, split_done: false, deleted_packed: false,
      });

      // Add 3 more flushes only to b0 (4 segments total -> triggers compaction on b0 only) so b0
      // compacts and retires `(packedName, b0)` while b1 still lives on `packedName`.
      await transact(testEnv, graph, {
        facts: [{ source: "s:spock", entity: "app:e:0b", field: evenField, value: { type: "text", value: "v0b" }, retraction: false }],
      });
      await flushAndPublish(graph, clock);
      await transact(testEnv, graph, {
        facts: [{ source: "s:spock", entity: "app:e:0c", field: evenField, value: { type: "text", value: "v0c" }, retraction: false }],
      });
      await flushAndPublish(graph, clock);
      await transact(testEnv, graph, {
        facts: [{ source: "s:spock", entity: "app:e:0d", field: evenField, value: { type: "text", value: "v0d" }, retraction: false }],
      });
      await flushAndPublish(graph, clock);

      await runInDurableObject(s0, async (s: IndexShardDO) => {
        const sql = sqlOf(s);
        await callInternal<Promise<void>>(s, "compactOnce");
        const b0Live = sql.exec<{ name: string }>("SELECT name FROM segments WHERE bucket = ? AND retired_at IS NULL AND retired_seq IS NULL", b0).toArray();
        expect(b0Live.every((r) => r.name !== packedName)).toBe(true);
        const b0Retired = sql.exec<{ name: string }>("SELECT name FROM segments WHERE bucket = ? AND name = ? AND (retired_at IS NOT NULL OR retired_seq IS NOT NULL)", b0, packedName).toArray();
        expect(b0Retired).toHaveLength(1);
        trace.step("compact_b0", { r2_b0_new: true, b0_ref: 2, b0_retired_packed: true });

        // Age b0's retired row past RETIRE_AFTER_MS (before split!).
        sql.exec("UPDATE segments SET retired_at = ?, retired_seq = NULL WHERE bucket = ? AND name = ?", Date.now() - 120_000, b0, packedName);
        trace.step("grace_b0", { b0_grace_done: true });
      });

      // Split shard 0 into 2 shards: shard 0 MUST isolate b1 onto a fresh R2 object because shard 0
      // still tracks the retired `(packedName, b0)` row!
      await root.split({ graph, prefix: 0 });
      await runDurableObjectAlarm(s0);
      const s1 = shardStub(testEnv, graph, 1);
      await runDurableObjectAlarm(s1);
      await runDurableObjectAlarm(root);
      forgetLayouts();

      await runInDurableObject(s1, async (s: IndexShardDO) => {
        const b1Live = sqlOf(s).exec<{ name: string }>("SELECT name FROM segments WHERE bucket = ? AND retired_at IS NULL", b1).toArray();
        expect(b1Live).toHaveLength(1);
        expect(b1Live[0]?.name).not.toBe(packedName);
        trace.step("split_shard", { r2_b1_new: true, b1_ref: 2, b1_on_shard0: false, split_done: true });
      });

      // Now shard 0 runs deleteRetired(): deletes `packedName` from R2, while sibling shard 1
      // still serves b1's live fact from its isolated R2 segment!
      await runInDurableObject(s0, async (s: IndexShardDO) => {
        await callInternal<Promise<void>>(s, "deleteRetired");
      });
      expect(await testEnv.INDEX.head(packedName)).toBeNull();
      trace.step("delete_retired_packed", { r2_packed: false, deleted_packed: true });

      const q1 = await query(testEnv, graph, { query: `${oddField}(E, V)` });
      expect(q1.rows).toHaveLength(1);

      await expect(trace).toConformTo("specs/packed-l0-gc.spock", {
        model: "fixed",
        requireActions: ["compact_b0", "grace_b0", "split_shard", "delete_retired_packed"],
      });

      // Negative control: splitting without isolating b1 while b0 holds a retired packed row, then
      // deleting `r2_packed`, violates `no_dangling_live_ref` in `fixed`.
      const broken = createTrace({
        r2_packed: true, r2_b0_new: false, r2_b1_new: false,
        b0_ref: 1, b1_ref: 1,
        b0_retired_packed: false, b1_retired_packed: false,
        b0_grace_done: false, b1_grace_done: false,
        b1_on_shard0: true, split_done: false, deleted_packed: false,
      })
        .step("compact_b0", { r2_b0_new: true, b0_ref: 2, b0_retired_packed: true })
        .step("grace_b0", { b0_grace_done: true })
        .step("split_shard", { b1_ref: 1, b1_on_shard0: false, split_done: true })
        .step("delete_retired_packed", { b1_ref: 1, r2_packed: false, deleted_packed: true });
      await expect(broken).not.toConformTo("specs/packed-l0-gc.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });
});
