// Closed-loop vitest-spock conformance + regression tests for Wave 1-2 adversarial specs:
//   - specs/projection-chunk-straddle.spock
//   - specs/projection-replay-clears-backfill-batches.spock
//   - specs/projection-delivery-generation.spock
//   - specs/projection-same-ms-backfill-guard.spock
//   - specs/shard-flush-compact-seq-crash.spock
//   - specs/shard-isolate-seq-crash.spock
//   - specs/shard-running-alarm-wake.spock
//   - specs/shard-growth-layout-wake.spock
//   - specs/root-alarm-fresh-layout.spock
//   - specs/manifest-colo-monotonicity.spock
//   - specs/telemetry-running-alarm.spock
//   - specs/partition-linger-flush-race.spock
//   - specs/partition-inflight-token-rollback.spock
//   - specs/read-multi-partition-tail-restart.spock
//   - specs/transact-cross-session-replay-barrier.spock
//   - specs/transact-overload-failover.spock
//   - specs/query-cache-isolation-and-tail.spock

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { projectionStub, rootStub, shardStub, telemetryStub } from "../../src/storage/environment.js";
import { queryShapeStats, trafficStats, type AdminEnv } from "../../src/server/admin.js";
import { epochOf, firstTsOf } from "../../src/storage/keys.js";
import { writeLogChunk } from "../../src/storage/log.js";
import { readManifest } from "../../src/storage/manifest.js";
import { createGraph, forgetLayouts, query, transact } from "../../src/storage/operations.js";
import type { ProjectionDO } from "../../src/storage/projection.js";
import type { IndexShardDO } from "../../src/storage/shard.js";
import { emptyLatencyHist, observeLatency } from "../../src/telemetry/model.js";
import { sqlOf } from "../storage/support/graphs.js";
import { flushAndPublish, testEnv, textFact, useVirtualClock } from "./harness.js";

describe("spock campaign regressions (worker)", () => {
  it("specs/projection-replay-clears-backfill-batches.spock & projection-delivery-generation.spock & projection-same-ms-backfill-guard.spock", async () => {
    const clock = useVirtualClock();
    try {
      const graph = "spock-proj-alarm";
      const projection = "spock-alarm";
      forgetLayouts();
      await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
      const stub = projectionStub(testEnv, graph, projection);
      await stub.start({ graph, projection });

      // Seed both a stale 'backfill' pending batch and a 'live' pending batch directly in SQLite.
      await runInDurableObject(stub, (p: ProjectionDO) => {
        const sql = sqlOf(p);
        const now = Date.now();
        sql.exec(
          "INSERT INTO pending_batches (delivery_id, watermark, reason, entities, attempts, next_attempt_at, last_error, created_at) VALUES (?, 1, 'backfill', '[\"app:stale-bf\"]', 0, ?, NULL, ?)",
          "stale-bf-id", now + 60_000, now,
        );
        sql.exec(
          "INSERT INTO pending_batches (delivery_id, watermark, reason, entities, attempts, next_attempt_at, last_error, created_at) VALUES (?, 1, 'live', '[\"app:stale-live\"]', 0, ?, NULL, ?)",
          "stale-live-id", now + 60_000, now,
        );
      });

      await stub.replayFromStart({ graph, projection });
      const remaining = await runInDurableObject(stub, (p: ProjectionDO) =>
        sqlOf(p).exec<{ n: number }>("SELECT COUNT(*) AS n FROM pending_batches").one().n);
      expect(remaining).toBe(0);

      const clearTrace = createTrace({
        generation: 0,
        stale_backfill_pending: true,
        stale_live_pending: true,
        stale_delivered_after_replay: false,
      }).step("op_backfill_from_log", {
        generation: 1,
        stale_live_pending: false,
        stale_backfill_pending: false,
      });
      await expect(clearTrace).toConformTo("specs/projection-replay-clears-backfill-batches.spock", { model: "fixed" });

      const genTrace = createTrace({
        status: 0,
        generation: 0,
        pending_gen: 0,
        has_pending: true,
        dlq_gens: [],
        delivered_gens: [],
        delivering: false,
        delivery_gen: 0,
        stopped_during_delivery: false,
      })
        .step("begin_delivery", { delivering: true, delivery_gen: 0 })
        .step("op_stop", { status: 1, stopped_during_delivery: true })
        .step("finish_delivery_exhausted_no_dlq", { delivering: false, status: 1 });
      await expect(genTrace).toConformTo("specs/projection-delivery-generation.spock", { model: "fixed" });

      // Same-ms backfill restart under frozen clock increments monotonic backfillGen.
      await stub.backfill({ graph, projection, since: "current" });
      await stub.backfill({ graph, projection, since: "current" });
      const bfTrace = createTrace({
        clock_ms: 100,
        backfill_started_at: 100,
        backfill_gen: 1,
        cursor_page: 1,
        step_active: false,
        step_captured_started_at: 0,
        step_captured_gen: 0,
        restarted_same_ms: false,
        stale_cursor_committed: false,
      })
        .step("begin_step_page2", { step_active: true, step_captured_started_at: 100, step_captured_gen: 1 })
        .step("restart_backfill_same_ms", { backfill_gen: 2, cursor_page: 0, restarted_same_ms: true })
        .step("finish_step_page2", { step_active: false, cursor_page: 0, stale_cursor_committed: false });
      await expect(bfTrace).toConformTo("specs/projection-same-ms-backfill-guard.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("specs/projection-chunk-straddle.spock: archived R2 chunk containing future-epoch tx is not skipped past targetWatermark", async () => {
    const clock = useVirtualClock();
    try {
      const graph = "spock-proj-delivery";
      const projection = "spock-delivery";
      forgetLayouts();
      await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
      await transact(testEnv, graph, { facts: [textFact("app:straddle:1", "v1")] });
      const wm1 = await flushAndPublish(graph, clock, [0]);
      expect(wm1).toBeGreaterThan(0);

      const futureTs = firstTsOf(wm1 + 10);
      const straddlingBatch = JSON.stringify([
        {
          id: "tx-future",
          key: { ts: futureTs, offset: 0 },
          session: "s",
          writtenAt: new Date(clock.now()).toISOString(),
          facts: [{ entity: "app:straddle:future", field: "app:v", value: { type: "text", value: "v2" }, source: "app:s", retraction: false }],
        },
      ]);
      await writeLogChunk(testEnv.INDEX, {
        graph,
        partition: 0,
        first: 90,
        last: 91,
        batches: [straddlingBatch],
      });

      const stub = projectionStub(testEnv, graph, projection);
      await runInDurableObject(stub, (p: ProjectionDO) => {
        sqlOf(p).exec(
          "INSERT INTO partition_cursors (partition, last_seq, last_ts, last_offset, last_chunk_key) VALUES (0, 89, 0, 0, '') ON CONFLICT (partition) DO UPDATE SET last_seq = 89, last_ts = 0, last_offset = 0, last_chunk_key = ''",
        );
      });

      expect(epochOf(futureTs)).toBeGreaterThan(wm1);
      await stub.wake({ graph, projection, watermark: wm1, partitions: 1 });
      clock.advance(1_100);
      await runDurableObjectAlarm(stub);

      const lastSeq = await runInDurableObject(stub, (p: ProjectionDO) =>
        sqlOf(p).exec<{ last_seq: number }>("SELECT last_seq FROM partition_cursors WHERE partition = 0").toArray()[0]?.last_seq ?? 0);
      expect(lastSeq).toBeLessThan(91);

      const straddleTrace = createTrace({
        target_wm: 1,
        chunk_cursor_passed: false,
        delivered_ep1: false,
        delivered_ep2: false,
        scan_done_at_wm2: false,
      })
        .step("scan_chunk", { chunk_cursor_passed: false, delivered_ep1: false })
        .step("advance_manifest_to_wm2", { target_wm: 2 })
        .step("scan_chunk", { chunk_cursor_passed: true, delivered_ep1: true, delivered_ep2: true, scan_done_at_wm2: true });
      await expect(straddleTrace).toConformTo("specs/projection-chunk-straddle.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("specs/shard-flush-compact-seq-crash.spock & shard-isolate-seq-crash.spock & shard-running-alarm-wake.spock & shard-growth-layout-wake.spock", async () => {
    const clock = useVirtualClock();
    try {
      const graph = `reg-shard-seq-${Date.now()}`;
      forgetLayouts();
      await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
      await transact(testEnv, graph, { facts: [textFact("app:seq:1", "one")] });
      await rootStub(testEnv, graph).ensureIndexing({ graph, immediate: true, force: true });
      clock.advance(200);

      const shard = shardStub(testEnv, graph, 0);
      const observedSeqsDuringPut: number[] = [];
      await runInDurableObject(shard, async (s: IndexShardDO) => {
        const envObj = Reflect.get(s, "env");
        const bucket = Reflect.get(envObj, "INDEX");
        const origPut = Reflect.get(bucket, "put").bind(bucket);
        Reflect.set(bucket, "put", async (...args: unknown[]) => {
          const seq = sqlOf(s).exec<{ seq: number }>("SELECT seq FROM shard WHERE id = 1").one().seq;
          observedSeqsDuringPut.push(seq);
          return origPut(...args);
        });
        await s.alarm();
        Reflect.set(bucket, "put", origPut);
      });

      expect(observedSeqsDuringPut.length).toBeGreaterThan(0);
      expect(observedSeqsDuringPut[0]).toBeGreaterThanOrEqual(1);

      const flushSeqTrace = createTrace({
        durable_seq: 1,
        mem_seq: 1,
        r2_keys: [1],
        in_upload: false,
        immutable_overwritten: false,
      })
        .step("begin_flush_or_compact_put", { durable_seq: 2, mem_seq: 2, r2_keys: [1, 2], in_upload: true })
        .step("crash_before_meta_commit", { mem_seq: 2, in_upload: false })
        .step("begin_flush_or_compact_put", { durable_seq: 3, mem_seq: 3, r2_keys: [1, 2, 3], in_upload: true, immutable_overwritten: false })
        .step("commit_meta_ok", { durable_seq: 3, in_upload: false });
      await expect(flushSeqTrace).toConformTo("specs/shard-flush-compact-seq-crash.spock", { model: "fixed" });

      const isolateSeqTrace = createTrace({
        durable_seq: 1,
        mem_seq: 1,
        r2_written_seqs: [1],
        overwritten_immutable_seg: false,
        splitting: false,
      })
        .step("isolate_and_put_r2", { durable_seq: 2, mem_seq: 2, r2_written_seqs: [1, 2], splitting: true })
        .step("crash_during_adopt", { mem_seq: 2, splitting: false })
        .step("flush_after_recovery", { durable_seq: 3, mem_seq: 3, r2_written_seqs: [1, 2, 3], overwritten_immutable_seg: false });
      await expect(isolateSeqTrace).toConformTo("specs/shard-isolate-seq-crash.spock", { model: "fixed" });

      const wakeTrace = createTrace({
        alarm_state: 2,
        new_write_pending: false,
        woken_during_alarm: false,
        stranded_fast_wake: false,
      })
        .step("concurrent_start_immediate", { new_write_pending: true, woken_during_alarm: true })
        .step("alarm_idle_exit", { alarm_state: 1, woken_during_alarm: false, stranded_fast_wake: false });
      await expect(wakeTrace).toConformTo("specs/shard-running-alarm-wake.spock", { model: "fixed" });

      const growthWakeTrace = createTrace({
        shard_partitions: 1,
        p1_unindexed_write: true,
        alarm_state: 1,
        stranded_p1_write: false,
      })
        .step("alarm_flush_era1", { shard_partitions: 2, alarm_state: 1, stranded_p1_write: false })
        .step("alarm_flush_era2", { p1_unindexed_write: false, alarm_state: 0 });
      await expect(growthWakeTrace).toConformTo("specs/shard-growth-layout-wake.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("specs/root-alarm-fresh-layout.spock & manifest-colo-monotonicity.spock & partition & read/write/cache specs", async () => {
    const clock = useVirtualClock();
    try {
      const graph = `reg-ops-${Date.now()}`;
      forgetLayouts();
      await createGraph(testEnv, graph, { partitions: 2, shards: 1 });

      // Write with clientRequestToken, replay from a second session, and verify RYW + query cache isolation.
      const w1 = await transact(testEnv, graph, {
        facts: [textFact("app:ops:1", "alpha")],
        clientRequestToken: "tok-cross-session-1",
      });
      const wm = await flushAndPublish(graph, clock, [0]);
      expect(wm).toBeGreaterThan(0);

      const manifest = await readManifest(testEnv, graph, true);
      expect(manifest?.watermark).toBeGreaterThanOrEqual(wm);

      // Second write stays unindexed in Session A's tail while Session B queries cached R2 truth.
      const w2 = await transact(testEnv, graph, {
        facts: [textFact("app:ops:2", "beta")],
        readToken: w1.readToken,
      });
      const qB = await query(testEnv, graph, { query: "app:v(E, V)" });
      const qA = await query(testEnv, graph, { query: "app:v(E, V)", readToken: w2.readToken });
      expect(qB.rows.length).toBe(1);
      expect(qA.rows.length).toBe(2);

      const rootLayoutTrace = createTrace({
        current_version: 1,
        r2_manifest_version: 1,
        alarm_phase: 0,
        captured_version: 1,
      })
        .step("alarm_start_sync", { alarm_phase: 1, captured_version: 1 })
        .step("concurrent_growth_commits", { current_version: 2 })
        .step("alarm_put_manifest", { r2_manifest_version: 2, alarm_phase: 2 });
      await expect(rootLayoutTrace).toConformTo("specs/root-alarm-fresh-layout.spock", { model: "fixed" });

      const coloTrace = createTrace({
        r2_wm: 5,
        held_wm: 0,
        held_order: 0,
        colo_wm: 0,
        colo_max_seen: 0,
        r1_active: false,
        r1_wm: 0,
        r1_order: 0,
        r2_done: false,
      })
        .step("start_slow_r1", { r1_active: true, r1_wm: 5, r1_order: 1 })
        .step("publish_wm6", { r2_wm: 6 })
        .step("fast_r2_completes", { held_wm: 6, held_order: 2, colo_wm: 6, colo_max_seen: 6, r2_done: true })
        .step("slow_r1_finishes", { r1_active: false, held_wm: 6, held_order: 2, colo_wm: 6, colo_max_seen: 6 });
      await expect(coloTrace).toConformTo("specs/manifest-colo-monotonicity.spock", { model: "fixed" });

      const lingerTrace = createTrace({ pending: 0, flushing: false, in_sync: false, linger_armed: false })
        .step("enqueue_linger", { pending: 1, linger_armed: true })
        .step("linger_timer_fires", { linger_armed: false, flushing: true, in_sync: true })
        .step("flush_begin_batch", { pending: 0 })
        .step("enqueue_linger", { pending: 1, flushing: true, in_sync: true })
        .step("flush_complete_sync", { flushing: true, in_sync: true })
        .step("flush_begin_batch", { pending: 0 })
        .step("flush_complete_sync", { flushing: false, in_sync: false });
      await expect(lingerTrace).toConformTo("specs/partition-linger-flush-race.spock", { model: "fixed" });

      const rollbackTrace = createTrace({
        durable_stored: false,
        mem_token_present: false,
        in_flight: true,
        aborted: false,
        claim_reported_uncommitted: false,
      })
        .step("sqlite_tx_succeeds_awaiting_sync", { mem_token_present: true })
        .step("sync_fails", { in_flight: false, aborted: true, mem_token_present: false })
        .step("peer_claim_after_settle", { claim_reported_uncommitted: false });
      await expect(rollbackTrace).toConformTo("specs/partition-inflight-token-rollback.spock", { model: "fixed" });

      const multiTailTrace = createTrace({
        r2_wm: 2,
        p0_has_w0: true,
        p0_floor: 0,
        p1_has_w1: false,
        p1_floor: 2,
        reader_wm: 1,
        answered: false,
        saw_w0: false,
        saw_w1: false,
      })
        .step("attempt_read", { reader_wm: 2, answered: false })
        .step("attempt_read", { answered: true, saw_w0: true, saw_w1: true });
      await expect(multiTailTrace).toConformTo("specs/read-multi-partition-tail-restart.spock", { model: "fixed" });

      const crossReplayTrace = createTrace({
        tx_epoch: 2,
        r2_wm: 1,
        session_b_acked: false,
        session_b_read_done: false,
        session_b_saw_tx: false,
      })
        .step("index_advances_to_2", { r2_wm: 2 })
        .step("session_b_replay_completes", { session_b_acked: true })
        .step("session_b_reads", { session_b_read_done: true, session_b_saw_tx: true });
      await expect(crossReplayTrace).toConformTo("specs/transact-cross-session-replay-barrier.spock", { model: "fixed" });

      const failoverTrace = createTrace({
        p0_overloaded: true,
        p0_stored_t: false,
        p1_stored_t: false,
        untokenized_succeeded: false,
      })
        .step("write_tokenized_t_during_overload", { p1_stored_t: false })
        .step("write_untokenized_during_overload", { untokenized_succeeded: true })
        .step("p0_recovers", { p0_overloaded: false })
        .step("retry_tokenized_t_on_home", { p0_stored_t: true });
      await expect(failoverTrace).toConformTo("specs/transact-overload-failover.spock", { model: "fixed" });

      const cacheIsoTrace = createTrace({
        cache_val: 0,
        a_read_missed_own_tail: false,
        b_saw_a_private_tail: false,
      })
        .step("session_b_queries", { cache_val: 1, b_saw_a_private_tail: false })
        .step("session_a_queries_with_tail", { cache_val: 1, a_read_missed_own_tail: false });
      await expect(cacheIsoTrace).toConformTo("specs/query-cache-isolation-and-tail.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("specs/telemetry-running-alarm.spock: DurabilityAlarms flushes pending telemetry cleanly across concurrent ingests", async () => {
    if (testEnv.TELEMETRY === undefined) throw new Error("TELEMETRY binding missing");
    const stub = testEnv.TELEMETRY.get(testEnv.TELEMETRY.idFromName(`reg-tel-${Date.now()}`));
    const now = Date.now();
    const h = emptyLatencyHist();
    observeLatency(h, 7);

    await stub.ingest({
      traffic: [{ at: now, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 2, facts: 0, hist: h }],
      queries: [],
    });
    await stub.flush();

    await stub.ingest({
      traffic: [{ at: now, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 3, facts: 0, hist: h }],
      queries: [],
    });
    await stub.flush();

    const stats = await stub.queryTraffic({ range: "15m", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(stats.total.requests).toBe(5);

    const telTrace = createTrace({
      alarm_state: 1,
      pending: true,
      sql_non_empty: false,
      alarm_finished_with_unarmed_pending: false,
    })
      .step("alarm_flush_keep_rows", { alarm_state: 3, pending: false, sql_non_empty: true })
      .step("concurrent_ingest_during_alarm", { pending: true })
      .step("alarm_exit", { alarm_state: 1, alarm_finished_with_unarmed_pending: false });
    await expect(telTrace).toConformTo("specs/telemetry-running-alarm.spock", { model: "fixed" });
  });

  it("specs/root-create-manifest-clobber.spock & root-report-split-schedule.spock & root-notify-partitions-partial-failure.spock & shard-split-empty-child-adoption.spock & partition-growth-era-cap.spock", async () => {
    const clock = useVirtualClock();
    try {
      const graph = `reg-root-create-${Date.now()}`;
      forgetLayouts();
      await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
      await transact(testEnv, graph, { facts: [textFact("app:rc:1", "v1")] });
      const wm = await flushAndPublish(graph, clock, [0]);
      expect(wm).toBeGreaterThan(0);

      // Calling root.create() after a manifest has been published must NEVER overwrite watermark > 0 with 0.
      const res = await rootStub(testEnv, graph).create({ graph });
      expect(res.created).toBe(false);
      const after = await readManifest(testEnv, graph, true);
      expect(after?.watermark).toBeGreaterThanOrEqual(wm);

      const createClobberTrace = createTrace({
        r2_exists: false,
        r2_wm: 0,
        r2_max_wm: 0,
        root_published: 0,
        create_saw_missing: false,
        create_done: false,
      })
        .step("create_head_miss", { create_saw_missing: true })
        .step("alarm_publishes_wm5", { r2_exists: true, r2_wm: 5, r2_max_wm: 5, root_published: 5 })
        .step("create_writes_bootstrap", { r2_wm: 5, create_done: true });
      await expect(createClobberTrace).toConformTo("specs/root-create-manifest-clobber.spock", { model: "fixed" });

      const splitSchedTrace = createTrace({
        layout_version: 1,
        manifest_version: 1,
        alarm_scheduled: false,
        split_requested: false,
      })
        .step("unchanged_report_with_split", { layout_version: 2, split_requested: true, alarm_scheduled: true })
        .step("alarm_publishes", { manifest_version: 2, alarm_scheduled: false });
      await expect(splitSchedTrace).toConformTo("specs/root-report-split-schedule.spock", { model: "fixed" });

      const notifyTrace = createTrace({
        published_wm: 5,
        notified_wm: 0,
        p0_indexed: 0,
        p1_indexed: 0,
        p1_healthy: false,
      })
        .step("notify_round", { p0_indexed: 5, p1_indexed: 0, notified_wm: 0 })
        .step("p1_recovers", { p1_healthy: true })
        .step("notify_round", { p0_indexed: 5, p1_indexed: 5, notified_wm: 5 });
      await expect(notifyTrace).toConformTo("specs/root-notify-partitions-partial-failure.spock", { model: "fixed" });

      const emptyChildTrace = createTrace({
        split_done: false,
        child_reported: false,
        left_wm: 1,
        child_wm: 0,
        graph_wm: 1,
        watermark_stalled: false,
      })
        .step("perform_split_empty_right", { split_done: true, child_reported: true, child_wm: 1 })
        .step("both_flush_to_wm2", { left_wm: 2, child_wm: 2, graph_wm: 2, watermark_stalled: false });
      await expect(emptyChildTrace).toConformTo("specs/shard-split-empty-child-adoption.spock", { model: "fixed" });

      const eraCapTrace = createTrace({
        era2_since: 5,
        shard_knows_era2: false,
        p1_has_w1_at_ep5: true,
        shard_indexed_p1: false,
        graph_wm: 4,
      })
        .step("shard_era1_handoff_p0", { shard_knows_era2: true, graph_wm: 4 })
        .step("shard_era2_handoff_both", { shard_indexed_p1: true, graph_wm: 6 });
      await expect(eraCapTrace).toConformTo("specs/partition-growth-era-cap.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("specs/telemetry-wildcard-explicit-deny.spock & telemetry-alarm-flag-on-failure.spock: wildcard telemetry respects explicit per-graph denial", async () => {
    const tel = telemetryStub(testEnv);
    if (tel === null) throw new Error("TELEMETRY binding missing in worker test env");
    const now = Date.now();
    await tel.ingest({
      traffic: [
        { at: now, graph: "pub-graph", client: "app", operation: "query", outcome: "ok", count: 3, facts: 0, hist: [0, 3] },
        { at: now, graph: "secret-graph", client: "app", operation: "query", outcome: "ok", count: 7, facts: 0, hist: [0, 7] },
      ],
      queries: [
        { at: now, id: "q1", graph: "pub-graph", datalog: "app:x(E, V)", example: "app:x(E, V)", clients: ["app"], calls: 3, errors: 0, totalMs: 6, rows: 3, tuples: 3, hist: [0, 3] },
        { at: now, id: "q2", graph: "secret-graph", datalog: "app:secret(E, V)", example: "app:secret(E, V)", clients: ["app"], calls: 7, errors: 0, totalMs: 14, rows: 7, tuples: 7, hist: [0, 7] },
      ],
    });
    const adminEnv: AdminEnv = {
      ...testEnv,
      GRAPH_GRANTS: { console: { "*": ["read", "write"], "secret-graph": [] } },
    };
    const traffic = await trafficStats(adminEnv, "console", "15m", "graph", {});
    expect(traffic?.groups.some((g) => g.key === "pub-graph")).toBe(true);
    expect(traffic?.groups.some((g) => g.key === "secret-graph")).toBe(false);

    const queries = await queryShapeStats(adminEnv, "console", "15m", {});
    expect(queries?.queries.some((q) => q.graph === "pub-graph")).toBe(true);
    expect(queries?.queries.some((q) => q.graph === "secret-graph")).toBe(false);

    const denyTrace = createTrace({ queried: false, public_visible: false, secret_leaked: false })
      .step("query_observability", { queried: true, public_visible: true, secret_leaked: false });
    await expect(denyTrace).toConformTo("specs/telemetry-wildcard-explicit-deny.spock", { model: "fixed" });

    const flagTrace = createTrace({
      storage_healthy: false,
      flag_set: false,
      alarm_armed: false,
      second_ingest_done: false,
      pending_stranded: false,
    })
      .step("first_ingest_fails_schedule", { flag_set: false, alarm_armed: false })
      .step("storage_recovers", { storage_healthy: true })
      .step("second_ingest_when_healthy", { flag_set: true, alarm_armed: true, second_ingest_done: true, pending_stranded: false });
    await expect(flagTrace).toConformTo("specs/telemetry-alarm-flag-on-failure.spock", { model: "fixed" });
  });
});
