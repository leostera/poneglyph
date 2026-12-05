// Discriminating regressions for six storage invariants uncovered by spock and chaos testing:
//   1. GraphRootDO.report persists shard_reports before taking them in memory.
//   2. GraphRootDO.alarm never overwrites R2's manifest with a lower watermark after a failed SQL update.
//   3. IndexShardDO.deleteRetired waits for a manifest past compaction before starting RETIRE_AFTER_MS.
//   4. GraphRootDO.manifestBuckets never resurrects a compacted-empty bucket from a pre-split shard.
//   5. PartitionDO.flush commits multi-row batches atomically in SQLite and memory.
//   6. Segment AVE lookup stays sorted and finds text values containing NUL (\u0000).

import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parseFactDrafts } from "../../src/domain/fact.js";
import { stringValue } from "../../src/datalog/value.js";
import { manifestKey, partitionStub, rootStub, shardStub, type StorageEnv } from "../../src/storage/environment.js";
import { BUCKETS, bucketOf, type IndexedFact } from "../../src/storage/facts.js";
import { epochOf } from "../../src/storage/keys.js";
import { partitionLayout, type Layout } from "../../src/storage/layout.js";
import type { Manifest } from "../../src/storage/manifest.js";
import { createGraph, forgetLayouts, query, schema, status, transact } from "../../src/storage/operations.js";
import type { PartitionDO } from "../../src/storage/partition.js";
import type { GraphRootDO } from "../../src/storage/root.js";
import { avePrefix, blocksFor, encodeSegment, entriesUnder, type SegmentRef } from "../../src/storage/segment.js";
import type { IndexShardDO } from "../../src/storage/shard.js";
import { callInternal, getTestEnv, readInternal, sqlOf, writeInternal } from "./support/graphs.js";
import { refuseOnce, type Refusal } from "./support/refuse.js";

const testEnv = getTestEnv();
let nextGraph = 0;

async function freshGraph(partitions = 1, shards = 1): Promise<string> {
  forgetLayouts();
  const graph = `inv-${nextGraph++}-${Date.now()}`;
  await createGraph(testEnv, graph, { partitions, shards });
  return graph;
}

const fact = (entity: string, value: string, field = "app:task:status", retraction = false) => ({
  source: "app:api", entity, field, value: { type: "text" as const, value }, retraction,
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

describe("storage invariants", () => {
  it("persists shard reports before taking them in root memory", async () => {
    const graph = await freshGraph(1, 1);
    const first = await transact(testEnv, graph, { facts: [fact("app:task:1", "open")] });
    await waitForWatermark(graph, epochOf(first.key.ts));
    const root = rootStub(testEnv, graph);
    const before = await status(testEnv, graph);
    const priorWm = before.root.shardWatermarks["0"];
    const layout = before.root.layout;
    const shard0 = layout?.shards[0];
    if (priorWm === undefined || shard0 === undefined) throw new Error("expected shard 0 state");
    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(root, async (r: GraphRootDO) => {
      refusal = refuseOnce(r, (q) => q.startsWith("INSERT INTO shard_reports"));
      await expect(r.report({
        graph, leaf: shard0, watermark: priorWm + 100, facts: 99, buckets: {},
      })).rejects.toThrow("storage refused");
    });
    expect(refusal.refused).toBe(1);
    const after = await status(testEnv, graph);
    expect(after.root.shardWatermarks["0"]).toBe(priorWm);
  });

  it("never overwrites R2's manifest with a lower watermark after UPDATE root fails and a split starts", async () => {
    const graph = await freshGraph(1, 1);
    const first = await transact(testEnv, graph, { facts: [fact("app:task:1", "open")] });
    await waitForWatermark(graph, epochOf(first.key.ts));
    const root = rootStub(testEnv, graph);
    const second = await transact(testEnv, graph, { facts: [fact("app:task:2", "open")] });
    const targetWm = epochOf(second.key.ts) + 10;

    let refusal: Refusal = { refused: 0 };
    await runInDurableObject(root, async (r: GraphRootDO) => {
      const shard0 = (await r.status()).layout?.shards[0];
      if (shard0 === undefined) throw new Error("expected shard 0");
      await r.report({ graph, leaf: shard0, watermark: targetWm, facts: 2, buckets: {} });
      refusal = refuseOnce(r, (q) => q.startsWith("UPDATE root SET published"));
      // Alarm writes targetWm to R2, then fails UPDATE root SET published!
      await r.alarm();
      // Now split shard 0 before shard 1 reports, and run alarm again.
      await r.split({ graph, prefix: 0 });
      await r.alarm();
    });
    expect(refusal.refused).toBe(1);
    const obj = await testEnv.INDEX.get(manifestKey(graph));
    expect(obj).not.toBeNull();
    if (obj === null) throw new Error("expected manifest object");
    const manifest: Manifest = JSON.parse(await obj.text());
    expect(manifest.watermark).toBeGreaterThanOrEqual(targetWm);
  });

  it("never deletes retired compacted segments from R2 before the manifest stops naming them", async () => {
    const graph = await freshGraph(1, 1);
    const field = "app:task:status";
    const bucket = bucketOf(field, BUCKETS);
    const ref1: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/00000000000001-0-1-flush.seg`, facts: 1, bytes: 100, headerBytes: 50, minEpoch: 1, maxEpoch: 1 };
    const ref2: SegmentRef = { name: `graphs/${graph}/segments/${bucket}/00000000000002-0-2-flush.seg`, facts: 1, bytes: 100, headerBytes: 50, minEpoch: 2, maxEpoch: 2 };
    const seg1 = encodeSegment([{ ts: 65536, partition: 0, offset: 0, index: 0, source: "app:a", entity: "app:e:1", field, value: { type: "text", value: "a" }, retraction: false }], 1);
    const seg2 = encodeSegment([{ ts: 131072, partition: 0, offset: 1, index: 0, source: "app:a", entity: "app:e:2", field, value: { type: "text", value: "b" }, retraction: false }], 2);
    await testEnv.INDEX.put(ref1.name, seg1.bytes);
    await testEnv.INDEX.put(ref2.name, seg2.bytes);
    const r1: SegmentRef = { name: ref1.name, ...seg1.ref };
    const r2: SegmentRef = { name: ref2.name, ...seg2.ref };

    const layout = await rootStub(testEnv, graph).layout({ graph });
    const shard = shardStub(testEnv, graph, 0);
    await runInDurableObject(shard, async (s: IndexShardDO) => {
      await s.start({ graph, leaf: { depth: 0, prefix: 0 }, layout });
      const meta = readInternal<{ watermark: number; seq: number; facts: number }>(s, "meta");
      const buckets = readInternal<Map<number, SegmentRef[]>>(s, "buckets");
      const positions = readInternal<Map<string, number>>(s, "positions");
      const sql = sqlOf(s);
      const sh = {
        meta,
        buckets,
        positions,
        sql,
        compactOnce: () => callInternal<Promise<void>>(s, "compactOnce"),
        deleteRetired: () => callInternal<Promise<void>>(s, "deleteRetired"),
        report: () => callInternal<Promise<void>>(s, "report"),
      };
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

      // Stub report so it fails during compaction (manifest still names r1, r2!).
      const origReport = readInternal<() => Promise<void>>(s, "report").bind(s);
      writeInternal(s, "report", () => Promise.reject(new Error("root unreachable (test)")));
      await expect(sh.compactOnce()).rejects.toThrow("root unreachable");

      // Simulate > 60 s elapsed while the manifest has STILL not moved past compaction!
      sh.sql.exec("UPDATE segments SET retired_at = retired_at - 120000 WHERE retired_at IS NOT NULL");
      await sh.deleteRetired();
      // Both segments MUST still exist in R2!
      expect(await testEnv.INDEX.head(r1.name), "retired segment 1 deleted before manifest dropped it").not.toBeNull();
      expect(await testEnv.INDEX.head(r2.name), "retired segment 2 deleted before manifest dropped it").not.toBeNull();

      // Now let report succeed, root publish manifest, and shard report again to learn manifest confirmed.
      writeInternal(s, "report", origReport);
      await sh.report();
      await runInDurableObject(rootStub(testEnv, graph), (root: GraphRootDO) => root.alarm());
      await sh.report();
      // Now backdate retired_at past grace period and deleteRetired: segments MUST be reclaimed!
      sh.sql.exec("UPDATE segments SET retired_at = retired_at - 120000 WHERE retired_at IS NOT NULL");
      await sh.deleteRetired();
      expect(await testEnv.INDEX.head(r1.name), "retired segment 1 not reclaimed after manifest + grace").toBeNull();
      expect(await testEnv.INDEX.head(r2.name), "retired segment 2 not reclaimed after manifest + grace").toBeNull();
    });
  });

  it("never resurrects a compacted-empty bucket from a pre-split shard report", async () => {
    const graph = await freshGraph(1, 1);
    const root = rootStub(testEnv, graph);
    const layout = await root.layout({ graph });
    // Pick a bucket owned by shard 1 after splitting shard 0 (any odd bucket, e.g. bucket 1).
    const staleRef: SegmentRef = { name: `graphs/${graph}/segments/1/stale.seg`, facts: 1, bytes: 100, headerBytes: 50, minEpoch: 1, maxEpoch: 1 };
    await runInDurableObject(root, async (r: GraphRootDO) => {
      // Shard 0 reports depth 0 with bucket 1 = [staleRef].
      await r.report({ graph, leaf: { depth: 0, prefix: 0 }, watermark: 10, facts: 1, buckets: { "1": [staleRef] } });
      // Split shard 0 into (1, 0) and (1, 1).
      const splitLayout: Layout = await r.split({ graph, prefix: 0 });
      // Shard 1 adopts, then compacts bucket 1 to empty and restarts, so its report omits bucket "1"!
      // Shard 0's post-split report has NOT arrived yet (still holds stale bucket "1" in root.shards).
      await r.report({ graph, leaf: { depth: 1, prefix: 1 }, watermark: 12, facts: 0, buckets: {} });
      const mb = callInternal<Record<string, readonly SegmentRef[]>>(r, "manifestBuckets", splitLayout);
      expect(mb["1"], "manifestBuckets resurrected stale segment from pre-split shard 0").toBeUndefined();
    });
  });

  it("commits multi-row partition group commits atomically when SQL fails on the second row", async () => {
    const graph = await freshGraph(1, 1);
    const layout = partitionLayout(await rootStub(testEnv, graph).layout({ graph }));
    const stub = partitionStub(testEnv, graph, 0);
    const bigText = "x".repeat(900_000);
    const makeDraft = (e: string) => {
      const parsed = parseFactDrafts([fact(e, bigText)]);
      expect(parsed.ok).toBe(true);
      return parsed.ok ? parsed.value : [];
    };
    const f1 = makeDraft("app:big:1");
    const f2 = makeDraft("app:big:2");

    await runInDurableObject(stub, async (p: PartitionDO) => {
      // Refuse the 3rd INSERT INTO log: insert 1 is a tiny warmup batch (holds flushing=true so f1
      // and f2 queue into ONE 2-row group commit batch); insert 2 is row 1 (f1); insert 3 is row 2 (f2).
      let inserts = 0;
      const sql = sqlOf(p);
      const origExec = sql.exec.bind(sql);
      const wrappedExec: SqlStorage["exec"] = (q, ...args) => {
        if (q.startsWith("INSERT INTO log") && ++inserts === 3) throw new Error("storage refused row 2 (test)");
        return origExec(q, ...args);
      };
      writeInternal(sql, "exec", wrappedExec);

      const warmup = makeDraft("app:warm:0");
      const [w, r1, r2] = await Promise.allSettled([
        p.append({ graph, partition: 0, layout, facts: warmup, tokenHash: "tok0", payloadHash: "p0", session: "sess1234", after: 0, bytes: 100 }),
        p.append({ graph, partition: 0, layout, facts: f1, tokenHash: "tok1", payloadHash: "p1", session: "sess1234", after: 0, bytes: 900_100 }),
        p.append({ graph, partition: 0, layout, facts: f2, tokenHash: "tok2", payloadHash: "p2", session: "sess1234", after: 0, bytes: 900_100 }),
      ]);
      expect(inserts).toBe(3);
      expect(w.status).toBe("fulfilled");
      expect(r1.status).toBe("rejected");
      expect(r2.status).toBe("rejected");
      const dbCount = origExec<{ n: number }>("SELECT COUNT(*) AS n FROM log").one().n;
      const st = await p.stats();
      expect(dbCount, "row 1 stayed committed in SQLite after row 2 failed").toBe(1);
      expect(st.rows, "row 1 stayed in memory rows after batch failed").toBe(1);
      expect(st.tokens, "tok1 stayed in memory tokens after batch failed").toBe(1);
    });
  });

  it("finds text values containing NUL (\\u0000) in segment AVE binary search", () => {
    const field = "app:text";
    const mk = (entity: string, value: string, offset: number): IndexedFact => ({
      ts: 65536, partition: 0, offset, index: 0, source: "app:s", entity, field, value: { type: "text", value }, retraction: false,
    });
    const facts = [
      mk("app:e:1", "a", 0),
      mk("app:e:2", "a\u0000a", 1),
      mk("app:e:3", "a\u0000f", 2),
      mk("app:e:4", "a\u0001b", 3),
    ];
    const { bytes, ref } = encodeSegment(facts, 1);
    const header: { ave: { lo: string; hi: string; offset: number; length: number; entries: number }[] } = JSON.parse(new TextDecoder().decode(bytes.subarray(10, 10 + ref.headerBytes)));
    const bodyStart = 10 + ref.headerBytes;
    const lookup = (v: string) => {
      const prefix = avePrefix(field, stringValue(v));
      const matched: unknown[] = [];
      for (const b of blocksFor(header.ave, prefix)) {
        const entries: unknown[] = JSON.parse(new TextDecoder().decode(bytes.subarray(bodyStart + b.offset, bodyStart + b.offset + b.length)));
        matched.push(...entriesUnder("ave", entries, prefix));
      }
      return matched;
    };
    expect(lookup("a\u0000a")).toHaveLength(1);
    expect(lookup("a\u0000f")).toHaveLength(1);
    expect(lookup("a\u0001b")).toHaveLength(1);
    expect(lookup("a")).toHaveLength(1);
  });

  it("rejects PartitionDO.alarm when rescheduling its own check alarm is refused", async () => {
    const graph = await freshGraph(1, 1);
    await transact(testEnv, graph, { facts: [fact("app:task:1", "open")] });
    const stub = partitionStub(testEnv, graph, 0);
    await runInDurableObject(stub, async (p: PartitionDO, state) => {
      const origSetAlarm = state.storage.setAlarm.bind(state.storage);
      let refused = 0;
      writeInternal(state.storage, "setAlarm", () => {
        refused++;
        return Promise.reject(new Error("setAlarm refused (test)"));
      });
      try {
        await expect(p.alarm(), "PartitionDO.alarm resolved despite refused setAlarm").rejects.toThrow("setAlarm refused");
        expect(refused).toBe(1);
      } finally {
        state.storage.setAlarm = origSetAlarm;
      }
    });
  });

  it("archives and trims an indexed row after a partition restarts even when the root already notified it", async () => {
    const graph = await freshGraph(1, 1);
    const first = await transact(testEnv, graph, { facts: [fact("app:task:1", "open")] });
    await waitForWatermark(graph, epochOf(first.key.ts));
    const stub = partitionStub(testEnv, graph, 0);
    // Evict PartitionDO: in-memory `indexed` resets to 0 while root has already published & notified.
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (p: PartitionDO) => {
      const rows = readInternal<{ createdAt: number }[]>(p, "rows");
      const sql = sqlOf(p);
      // Age the row past the token window so trim is eligible once `indexed` is known.
      if (rows[0] !== undefined) rows[0].createdAt -= 10 * 60_000;
      sql.exec("UPDATE log SET created_at = created_at - 600000");
      await p.alarm();
      expect((await p.stats()).rows, "evicted partition never learned root's watermark and left expired row untrimmed").toBe(0);
    });
  });

  it("performs zero SQLite mutations when PartitionDO cold-boots for read-only calls", async () => {
    const graph = await freshGraph(1, 1);
    await transact(testEnv, graph, { facts: [fact("app:task:1", "open")] });
    const stub = partitionStub(testEnv, graph, 0);
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (p: PartitionDO) => {
      const sql = sqlOf(p);
      const writes: string[] = [];
      const origExec = sql.exec.bind(sql);
      const spyExec: SqlStorage["exec"] = (q, ...args) => {
        if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(q)) writes.push(q);
        return origExec(q, ...args);
      };
      writeInternal(sql, "exec", spyExec);
      try {
        // Reload from SQLite and issue read-only calls; neither load() nor reads may write SQLite.
        callInternal(p, "load");
        await p.stats();
        await p.sessionTail({ session: "nobody", watermark: 0 });
      } finally {
        writeInternal(sql, "exec", origExec);
      }
      expect(writes).toEqual([]);
    });
  });

  it("aborts PartitionDO when ctx.storage.sync rejects after adopting a flushed batch into memory", async () => {
    const graph = await freshGraph(1, 1);
    const layout = partitionLayout(await rootStub(testEnv, graph).layout({ graph }));
    const stub = partitionStub(testEnv, graph, 0);
    const parsed = parseFactDrafts([fact("app:sync:1", "v")]);
    expect(parsed.ok).toBe(true);
    const facts = parsed.ok ? parsed.value : [];

    await runInDurableObject(stub, async (p: PartitionDO, state) => {
      const origSync = state.storage.sync.bind(state.storage);
      const origAbort = state.abort.bind(state);
      let aborted: string | undefined;
      writeInternal(state.storage, "sync", () => Promise.reject(new Error("quorum lost")));
      writeInternal(state, "abort", (reason?: string) => {
        aborted = reason ?? "";
      });
      try {
        await expect(
          p.append({ graph, partition: 0, layout, facts, tokenHash: null, payloadHash: "", session: "s", after: 0, bytes: 128 }),
        ).rejects.toThrow("quorum lost");
        expect(aborted).toBe("storage.sync failed");
      } finally {
        state.storage.sync = origSync;
        state.abort = origAbort;
      }
    });
  });

  it("packs small multi-bucket flushes into a single L0 R2 segment, preserves schema, and keeps it alive until all buckets retire it", async () => {
    const graph = await freshGraph(1, 1);
    const fields = ["app:f1", "app:f2", "app:f3", "app:f4", "app:f5", "app:f6"];
    const wrote = await transact(testEnv, graph, {
      facts: fields.map((field, i) => ({
        source: "test:pack",
        entity: `app:e:${i}`,
        field,
        value: { type: "text", value: `v${i}` },
        retraction: false,
      })),
    });
    await waitForWatermark(graph, epochOf(wrote.key.ts));

    // All 6 distinct fields flushed into ONE packed L0 R2 object (1 Class A PUT instead of 6).
    const st = await status(testEnv, graph);
    expect(st.shards[0]?.segments).toBe(1);
    expect(st.shards[0]?.liveFacts).toBe(6);

    // Every field is queryable and schema() counts each field exactly once.
    const observed = await schema(testEnv, graph, {});
    expect(observed.fields.map((f) => f.field).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(fields);
    const initialAnswers = await Promise.all(fields.map((field) => query(testEnv, graph, { query: `${field}(E, V)` })));
    for (const ans of initialAnswers) expect(ans.rows).toHaveLength(1);

    // Write a second small flush to only the first field's bucket so only that bucket compacts.
    const bucket0 = bucketOf(fields[0] ?? "app:f1", BUCKETS);
    const second = await transact(testEnv, graph, {
      facts: [{ source: "test:pack", entity: "app:e:extra", field: fields[0] ?? "app:f1", value: { type: "text", value: "v-extra" }, retraction: false }],
    });
    await waitForWatermark(graph, epochOf(second.key.ts));

    // Force compaction on bucket0 and confirm retirement past RETIRE_AFTER_MS.
    const shard = shardStub(testEnv, graph, 0);
    await runInDurableObject(shard, async (s: IndexShardDO) => {
      const sql = sqlOf(s);
      await callInternal(s, "compactOnce");
      sql.exec("UPDATE segments SET retired_at = ? WHERE bucket = ? AND (retired_seq IS NOT NULL OR retired_at IS NOT NULL)", Date.now() - 120_000, bucket0);
      await callInternal(s, "deleteRetired");
    });

    // The packed L0 segment must still exist in R2 because the other 5 buckets still reference it!
    const remainingAnswers = await Promise.all(fields.slice(1).map((field) => query(testEnv, graph, { query: `${field}(E, V)` })));
    for (const ans of remainingAnswers) expect(ans.rows).toHaveLength(1);
  });

  it("coalesces small partition log chunks under production tokenWindowMs until the coalesce age passes", async () => {
    const graph = await freshGraph(1, 1);
    const first = await transact(testEnv, graph, { facts: [fact("app:coal:1", "v1")] });
    await waitForWatermark(graph, epochOf(first.key.ts));
    const stub = partitionStub(testEnv, graph, 0);
    await runInDurableObject(stub, async (p: PartitionDO) => {
      const pEnv = readInternal<Record<string, unknown>>(p, "env");
      const origWindow = pEnv["TOKEN_WINDOW_MS"];
      pEnv["TOKEN_WINDOW_MS"] = "300000";
      try {
        // Production default tokenWindowMs = 300_000; just past tokenWindowMs (+310_000) holds small
        // chunks for coalescing instead of issuing a tiny R2 Class A PUT.
        await callInternal(p, "trim", Date.now() + 310_000);
        expect((await p.stats()).rows).toBe(1);
        // Once past tokenWindowMs + ARCHIVE_COALESCE_MS (600_000), it archives and trims cleanly.
        await callInternal(p, "trim", Date.now() + 610_000);
        expect((await p.stats()).rows).toBe(0);
      } finally {
        if (origWindow === undefined) delete pEnv["TOKEN_WINDOW_MS"];
        else pEnv["TOKEN_WINDOW_MS"] = origWindow;
      }
    });
  });
});
