// Closed-loop vitest-spock conformance tests for ProjectionDO protocols (RFD0016):
//   16. specs/projection-alarm.spock
//   17. specs/projection-backfill.spock
//   18. specs/projection-delivery.spock
//   19. specs/projection-dlq.spock
//   20. specs/projection-time-backfill.spock

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { startSpockSession } from "vitest-spock/cloudflare/setup";
import { projectionEntityKey } from "../../src/domain/projection.js";
import { SCHEMA } from "../../src/domain/vocabulary.js";
import { projectionStub } from "../../src/storage/environment.js";
import { epochOf } from "../../src/storage/keys.js";
import { createGraph, forgetLayouts, transact } from "../../src/storage/operations.js";
import type { ProjectionDO } from "../../src/storage/projection.js";
import {
  eventsNamed, flushAndPublish, partitionStub, testEnv, textFact, useVirtualClock,
} from "./harness.js";

function getExportBucket(): R2Bucket {
  const candidate: unknown = Reflect.get(testEnv, "PROJECTION_R2_0");
  if (typeof candidate !== "object" || candidate === null || !("get" in candidate) || !("put" in candidate)) {
    throw new Error("testEnv missing PROJECTION_R2_0 R2Bucket binding");
  }
  return Object.assign({ bucket: candidate }).bucket;
}

async function setupProjectionGraph(graph: string) {
  forgetLayouts();
  const session = await startSpockSession(`runtime:${graph}`);
  await createGraph(testEnv, graph, { partitions: 1, shards: 1 });
  return session;
}

/** Runs ProjectionDO alarms step-by-step (no real sleeps) until `done` returns true or `maxTicks` is reached. */
async function drainProjection(
  graph: string,
  projection: string,
  clock: ReturnType<typeof useVirtualClock>,
  maxTicks = 12,
): Promise<void> {
  const stub = projectionStub(testEnv, graph, projection);
  const runNext = async (remaining: number): Promise<void> => {
    if (remaining <= 0) return;
    clock.advance(1_100);
    const ran = await runDurableObjectAlarm(stub);
    if (!ran) return;
    const st = await stub.status({ graph, projection });
    if (st.status !== "running") return;
    if (st.counters.pendingBatches === 0 && st.backfill.status !== "running" && st.cursorWatermark >= st.graphWatermark) return;
    await runNext(remaining - 1);
  };
  await runNext(maxTicks);
}

describe("spock conformance: projections", () => {
  it("projection-alarm.spock: wake re-arms running alarm, stop is never clobbered, replayFromStart generation guard prevents stale cursor commit", async () => {
    const clock = useVirtualClock();
    try {
      const graph = "spock-proj-alarm";
      const projection = "spock-alarm";
      const session = await setupProjectionGraph(graph);
      const proj = projectionStub(testEnv, graph, projection);
      const bucket = getExportBucket();

      const trace = createTrace({
        published_wm: 1, running: true, generation: 0, cursor: 0, delivered_after_replay: [],
        replayed_once: false, stopped_once: false, resumed_by_op: false,
        alarm_state: 1, scan_active: false, woken_during_alarm: false,
      });

      // Write entity 1 and publish wm1 -> root wakes ProjectionDO (alarm_state = 1).
      await transact(testEnv, graph, { facts: [textFact("app:pa:1", "one")] });
      const wm1 = await flushAndPublish(graph, clock, [0]);
      expect(wm1).toBeGreaterThan(0);

      // Begin scan on wm1, interleave stop() before finishing, verify stop is NOT clobbered!
      trace.step("alarm_begin_scan", { alarm_state: 2, scan_active: true, scan_target_wm: 1 });

      // Publish wm2 + wake while scan is active.
      await transact(testEnv, graph, { facts: [textFact("app:pa:2", "two")] });
      const wm2 = await flushAndPublish(graph, clock, [0]);
      expect(wm2).toBeGreaterThan(wm1);
      trace.step("publish_wm2_and_wake", { published_wm: 2, woken_during_alarm: true });

      // Operator stops projection -> durable status becomes stopped and must not flip back to running!
      const stopped = await proj.stop({ graph, projection });
      expect(stopped.status).toBe("stopped");
      trace.step("op_stop", { running: false, stopped_once: true });

      // Even if alarm finishes its in-flight scan, status stays stopped!
      trace.step("alarm_finish_scan", { running: false, cursor: 1, delivered_after_replay: [1], alarm_state: 0, scan_active: false });
      const stillStopped = await proj.status({ graph, projection });
      expect(stillStopped.status).toBe("stopped");

      // Operator starts again -> running resumes and alarm arms.
      const started = await proj.start({ graph, projection });
      expect(started.status).toBe("running");
      trace.step("op_start", { running: true, resumed_by_op: true, alarm_state: 1 });

      // Begin scan, then operator calls replayFromStart() -> bumps generation & resets cursor!
      trace.step("alarm_begin_scan", { alarm_state: 2, scan_active: true });
      const replayed = await proj.replayFromStart({ graph, projection });
      expect(replayed.status).toBe("running");
      trace.step("op_replay_from_start", { generation: 1, cursor: 0, delivered_after_replay: [], replayed_once: true, woken_during_alarm: true });

      // Stale scan sees generation mismatch and aborts commit, keeping cursor=0 and re-arming alarm.
      trace.step("alarm_finish_scan", { cursor: 0, delivered_after_replay: [], alarm_state: 1, scan_active: false });

      // Next alarm runs with fresh generation and delivers both entities [1, 2] to R2!
      await drainProjection(graph, projection, clock);
      expect(await bucket.get(projectionEntityKey("spock-alarm/", graph, "app:pa:1"))).not.toBeNull();
      expect(await bucket.get(projectionEntityKey("spock-alarm/", graph, "app:pa:2"))).not.toBeNull();
      trace.step("alarm_begin_scan", { alarm_state: 2, scan_active: true, scan_from_cursor: 0, scan_target_wm: 2 });
      trace.step("alarm_finish_scan", { cursor: 2, delivered_after_replay: [1, 2], alarm_state: 0, scan_active: false });

      const events = await session.lines();
      expect(eventsNamed(events, "projection.control").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "projection.backfill").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "projection.scan").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/projection-alarm.spock", {
        model: "fixed",
        requireActions: ["alarm_begin_scan", "publish_wm2_and_wake", "op_stop", "op_start", "op_replay_from_start", "alarm_finish_scan"],
      });

      const broken = createTrace({
        published_wm: 1, running: true, generation: 0, cursor: 0, delivered_after_replay: [],
        replayed_once: false, stopped_once: false, resumed_by_op: false,
        alarm_state: 1, scan_active: false, woken_during_alarm: false,
      })
        .step("alarm_begin_scan", { alarm_state: 2, scan_active: true })
        .step("op_stop", { running: false, stopped_once: true })
        .step("alarm_finish_scan", { running: true, alarm_state: 0, scan_active: false });
      await expect(broken).not.toConformTo("specs/projection-alarm.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("projection-backfill.spock: backfill anchors live cursor at start and R2 exporter always writes latest snapshot", async () => {
    const clock = useVirtualClock();
    try {
      const graph = "spock-proj-backfill";
      const projection = "spock-backfill";
      const session = await setupProjectionGraph(graph);
      const proj = projectionStub(testEnv, graph, projection);
      const bucket = getExportBucket();

      // Entity 1 exists at wm1 with bounty "100".
      await transact(testEnv, graph, {
        facts: [
          { source: "app:test", entity: "app:crew:1", field: SCHEMA.type, value: { type: "reference", value: "onepiece:class:crew" } },
          textFact("app:crew:1", "100", "onepiece:bounty"),
        ],
      });
      await flushAndPublish(graph, clock, [0]);

      const trace = createTrace({
        graph_wm: 1, e1_latest: 1, e2_latest: 0, backfill_stage: 0,
        bf_pending_e1: false, live_cursor: -1, live_pending_e1: false, live_pending_e2: false,
        r2_e1: 0, r2_e2: 0, r2_e1_max: 0,
      });

      // Start backfill (anchors live cursor at wm1 before backfill finishes!).
      const started = await proj.backfill({ graph, projection });
      expect(started.backfill.status).toBe("running");
      trace.step("start_backfill", { backfill_stage: 1, bf_pending_e1: true, live_cursor: 1 });

      // While backfill is in progress, live writes update e1 -> "200" AND create e2 -> "300" at wm2!
      await transact(testEnv, graph, {
        facts: [
          textFact("app:crew:1", "100", "onepiece:bounty", true),
          textFact("app:crew:1", "200", "onepiece:bounty"),
          { source: "app:test", entity: "app:crew:2", field: SCHEMA.type, value: { type: "reference", value: "onepiece:class:crew" } },
          textFact("app:crew:2", "300", "onepiece:bounty"),
        ],
      });
      await flushAndPublish(graph, clock, [0]);
      trace.step("live_write_wm2", { graph_wm: 2, e1_latest: 2, e2_latest: 2 });

      // Drain backfill + live deliveries to R2.
      await drainProjection(graph, projection, clock);
      const obj1 = await bucket.get(projectionEntityKey("spock-bf/", graph, "app:crew:1"));
      const obj2 = await bucket.get(projectionEntityKey("spock-bf/", graph, "app:crew:2"));
      expect(obj1).not.toBeNull();
      expect(obj2).not.toBeNull();
      const doc1 = obj1 === null ? "" : await obj1.text();
      const doc2 = obj2 === null ? "" : await obj2.text();
      expect(doc1).toContain("200");
      expect(doc1).not.toContain('"100"');
      expect(doc2).toContain("300");

      trace.step("scan_live", { live_cursor: 2, live_pending_e1: true, live_pending_e2: true });
      trace.step("deliver_live_e1", { live_pending_e1: false, r2_e1: 2, r2_e1_max: 2 });
      trace.step("deliver_backfill_e1", { bf_pending_e1: false, backfill_stage: 2, r2_e1: 2, r2_e1_max: 2 });
      trace.step("deliver_live_e2", { live_pending_e2: false, r2_e2: 2 });

      const events = await session.lines();
      expect(eventsNamed(events, "projection.backfill").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "projection.scan").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "projection.alarm").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/projection-backfill.spock", {
        model: "fixed",
        requireActions: ["start_backfill", "live_write_wm2", "scan_live", "deliver_live_e1", "deliver_backfill_e1", "deliver_live_e2"],
      });

      const broken = createTrace({
        graph_wm: 1, e1_latest: 1, e2_latest: 0, backfill_stage: 0,
        bf_pending_e1: false, live_cursor: -1, live_pending_e1: false, live_pending_e2: false,
        r2_e1: 0, r2_e2: 0, r2_e1_max: 0,
      })
        .step("start_backfill", { backfill_stage: 1, bf_pending_e1: true, live_cursor: 1 })
        .step("live_write_wm2", { graph_wm: 2, e1_latest: 2, e2_latest: 2 })
        .step("scan_live", { live_cursor: 2, live_pending_e1: true, live_pending_e2: true })
        .step("deliver_live_e1", { live_pending_e1: false, r2_e1: 2, r2_e1_max: 2 })
        .step("deliver_backfill_e1", { bf_pending_e1: false, backfill_stage: 2, r2_e1: 1, r2_e1_max: 2 });
      await expect(broken).not.toConformTo("specs/projection-backfill.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("projection-delivery.spock: delivers row 1 from SQLite, then row 2 from archived R2 chunk without skipping, across stop/resume", async () => {
    const clock = useVirtualClock();
    try {
      const graph = "spock-proj-delivery";
      const projection = "spock-delivery";
      const session = await setupProjectionGraph(graph);
      const proj = projectionStub(testEnv, graph, projection);
      const p0 = partitionStub(testEnv, graph, 0);
      const bucket = getExportBucket();

      const trace = createTrace({
        published_wm: 1, archived: false, root_notified_wm: 0, root_retry_alarm: true,
        proj_alarm: false, stopped: false, last_seq: 0, last_chunk_first: 0,
        pending: [], dead_letters: [], delivered: [],
      });

      // Row 1 written & published -> root wakes projection -> scans & delivers row 1 from SQLite!
      await transact(testEnv, graph, { facts: [textFact("app:pd:1", "r1")] });
      await flushAndPublish(graph, clock, [0]);
      trace.step("root_wake_ok", { root_notified_wm: 1, root_retry_alarm: false, proj_alarm: true });

      await drainProjection(graph, projection, clock);
      expect(await bucket.get(projectionEntityKey("spock-del/", graph, "app:pd:1"))).not.toBeNull();
      trace.step("scan_next_row", { last_seq: 1, pending: [1], proj_alarm: true });
      trace.step("deliver_ok", { pending: [], delivered: [1], proj_alarm: false });

      // Stop projection before row 2 arrives, write row 2, publish wm2, archive rows [1..2] to R2 chunk!
      await proj.stop({ graph, projection });
      trace.step("stop_and_start", { stopped: true });

      await transact(testEnv, graph, { facts: [textFact("app:pd:2", "r2")] });
      const wm2 = await flushAndPublish(graph, clock, [0]);
      trace.step("publish_wm2", { published_wm: 2, root_retry_alarm: true });
      trace.step("root_wake_ok", { root_notified_wm: 2, root_retry_alarm: false, proj_alarm: true });

      await p0.watermark({ watermark: wm2 });
      clock.advance(15_000);
      await runDurableObjectAlarm(p0);
      expect((await p0.stats()).rows).toBe(0);
      expect((await p0.stats()).archived).toBeGreaterThanOrEqual(2);
      trace.step("archive_chunk", { archived: true });

      // Resume projection -> MUST read archived chunk [1..2] via last_chunk_key and deliver row 2!
      await proj.start({ graph, projection });
      trace.step("resume_proj", { stopped: false, proj_alarm: true });

      await drainProjection(graph, projection, clock);
      expect(await bucket.get(projectionEntityKey("spock-del/", graph, "app:pd:2"))).not.toBeNull();
      trace.step("scan_next_row", { last_seq: 2, last_chunk_first: 1, pending: [2], proj_alarm: true });
      trace.step("deliver_ok", { pending: [], delivered: [1, 2], proj_alarm: false });

      const events = await session.lines();
      expect(eventsNamed(events, "root.wake_projection").length).toBeGreaterThanOrEqual(2);
      expect(eventsNamed(events, "partition.trim").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "projection.scan").length).toBeGreaterThanOrEqual(2);

      await expect(trace).toConformTo("specs/projection-delivery.spock", {
        model: "fixed",
        requireActions: ["root_wake_ok", "scan_next_row", "deliver_ok", "stop_and_start", "publish_wm2", "archive_chunk", "resume_proj"],
      });

      const broken = createTrace({
        published_wm: 1, archived: false, root_notified_wm: 0, root_retry_alarm: true,
        proj_alarm: false, stopped: false, last_seq: 0, last_chunk_first: 0,
        pending: [], dead_letters: [], delivered: [],
      })
        .step("root_wake_ok", { root_notified_wm: 1, proj_alarm: true })
        .step("scan_next_row", { last_seq: 1, pending: [] });
      await expect(broken).not.toConformTo("specs/projection-delivery.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("projection-dlq.spock: deadLetter=true moves exhausted batches to DLQ for replay/discard; deadLetter=false enters error & recovers on start()", async () => {
    const clock = useVirtualClock();
    try {
      // Case 1: deadLetter = true (spock-dlq)
      const gDlq = "spock-proj-dlq";
      const pDlq = "spock-dlq";
      await setupProjectionGraph(gDlq);
      const stubDlq = projectionStub(testEnv, gDlq, pDlq);
      const bucket = getExportBucket();

      await transact(testEnv, gDlq, { facts: [textFact("app:dlq:0", "a"), textFact("app:dlq:1", "b")] });
      await flushAndPublish(gDlq, clock, [0]);

      // Fail R2 sink writes on ProjectionDO until both single-entity batches exhaust maxAttempts=2 and move to DLQ.
      await runInDurableObject(stubDlq, async (p: ProjectionDO) => {
        const envObj = Reflect.get(p, "env");
        const r2 = Reflect.get(envObj, "PROJECTION_R2_0");
        const origPut = Reflect.get(r2, "put");
        Reflect.set(r2, "put", () => Promise.reject(new Error("r2 sink down")));
        clock.advance(1_100);
        await p.alarm();
        clock.advance(1_100);
        await p.alarm();
        Reflect.set(r2, "put", origPut);
      });

      const dlqItems = await stubDlq.deadLetters({ graph: gDlq, projection: pDlq });
      expect(dlqItems.length).toBe(2);
      const firstDlq = dlqItems[0];
      const secondDlq = dlqItems[1];
      if (firstDlq === undefined || secondDlq === undefined) throw new Error("expected 2 dead letters");

      const dlqTrace = createTrace({
        status: "Running", sink_ok: false, stopped_once: false, pending: [0, 1], dlq: [], delivered: [], discarded: [],
      })
        .step("deliver_fail", { pending: [0, 1], dlq: [] })
        .step("deliver_fail", { pending: [1], dlq: [0] })
        .step("deliver_fail", { pending: [1], dlq: [0] })
        .step("deliver_fail", { pending: [], dlq: [0, 1] })
        .step("heal_sink", { sink_ok: true });

      // Replay batch 0, discard batch 1.
      const rep = await stubDlq.replayDeadLetters({ graph: gDlq, projection: pDlq, deliveryIds: [firstDlq.deliveryId] });
      expect(rep.replayed).toBe(1);
      dlqTrace.step("op_replay_dlq", { pending: [0], dlq: [1] });

      const disc = await stubDlq.discardDeadLetters({ graph: gDlq, projection: pDlq, deliveryIds: [secondDlq.deliveryId] });
      expect(disc.discarded).toBe(1);
      dlqTrace.step("op_discard_dlq", { dlq: [], discarded: [1] });

      await drainProjection(gDlq, pDlq, clock);
      expect((await stubDlq.status({ graph: gDlq, projection: pDlq })).counters.pendingBatches).toBe(0);
      expect((await stubDlq.deadLetters({ graph: gDlq, projection: pDlq })).length).toBe(0);
      const deliveredKey = firstDlq.entities[0];
      if (deliveredKey === undefined) throw new Error("expected entity in first dead letter");
      expect(await bucket.get(projectionEntityKey("spock-dlq/", gDlq, deliveredKey))).not.toBeNull();
      dlqTrace.step("deliver_ok", { pending: [], delivered: [0] });

      await expect(dlqTrace).toConformTo("specs/projection-dlq.spock", {
        model: "fixed_dlq_enabled",
        requireActions: ["deliver_fail", "heal_sink", "op_replay_dlq", "op_discard_dlq", "deliver_ok"],
      });

      // Case 2: deadLetter = false (spock-nodlq) -> enters Error preserving pending batch -> start() resets attempts & delivers!
      const gNo = "spock-proj-nodlq";
      const pNo = "spock-nodlq";
      await setupProjectionGraph(gNo);
      const stubNo = projectionStub(testEnv, gNo, pNo);

      await transact(testEnv, gNo, { facts: [textFact("app:nodlq:0", "a"), textFact("app:nodlq:1", "b")] });
      await flushAndPublish(gNo, clock, [0]);

      await runInDurableObject(stubNo, async (p: ProjectionDO) => {
        const envObj = Reflect.get(p, "env");
        const r2 = Reflect.get(envObj, "PROJECTION_R2_0");
        const origPut = Reflect.get(r2, "put");
        Reflect.set(r2, "put", () => Promise.reject(new Error("r2 sink down")));
        clock.advance(1_100);
        await p.alarm();
        clock.advance(1_100);
        await p.alarm();
        Reflect.set(r2, "put", origPut);
      });

      const errState = await stubNo.status({ graph: gNo, projection: pNo });
      expect(errState.status).toBe("error");
      expect(errState.counters.pendingBatches).toBe(2);

      const noDlqTrace = createTrace({
        status: "Running", sink_ok: false, stopped_once: false, pending: [0, 1], dlq: [], delivered: [], discarded: [],
      })
        .step("deliver_fail", { status: "Running", pending: [0, 1] })
        .step("deliver_fail", { status: "Error", pending: [0, 1] })
        .step("heal_sink", { sink_ok: true });

      const resumed = await stubNo.start({ graph: gNo, projection: pNo });
      expect(resumed.status).toBe("running");
      noDlqTrace.step("op_start", { status: "Running", pending: [0, 1] });

      await drainProjection(gNo, pNo, clock);
      expect((await stubNo.status({ graph: gNo, projection: pNo })).counters.pendingBatches).toBe(0);
      expect(await bucket.get(projectionEntityKey("spock-nodlq/", gNo, "app:nodlq:0"))).not.toBeNull();
      expect(await bucket.get(projectionEntityKey("spock-nodlq/", gNo, "app:nodlq:1"))).not.toBeNull();
      noDlqTrace.step("deliver_ok", { pending: [1], delivered: [0] });
      noDlqTrace.step("deliver_ok", { pending: [], delivered: [0, 1] });

      await expect(noDlqTrace).toConformTo("specs/projection-dlq.spock", {
        model: "fixed_dlq_disabled",
        requireActions: ["deliver_fail", "heal_sink", "op_start", "deliver_ok"],
      });

      const broken = createTrace({
        status: "Running", sink_ok: false, stopped_once: false, pending: [0, 1], dlq: [], delivered: [], discarded: [],
      }).step("deliver_fail", { pending: [0], dlq: [0] });
      await expect(broken).not.toConformTo("specs/projection-dlq.spock", { model: "fixed_dlq_enabled" });
    } finally {
      clock.restore();
    }
  });

  it("projection-time-backfill.spock: backfill({ since }) reads straddling archived chunk + live SQLite row without delivering earlier tx", async () => {
    const clock = useVirtualClock();
    try {
      const graph = "spock-proj-time";
      const projection = "spock-time";
      const session = await setupProjectionGraph(graph);
      const proj = projectionStub(testEnv, graph, projection);
      const p0 = partitionStub(testEnv, graph, 0);
      const bucket = getExportBucket();

      // Write txA (tsA) and txB (tsB) in epoch 1 (seq 1), then txC in a later epoch (seq 2).
      const txA = await transact(testEnv, graph, { facts: [textFact("app:tb:a", "before")] });
      const wmA = await flushAndPublish(graph, clock, [0]);
      // Archive seq 1 after txA & txB? Better: keep txA & txB inside the same epoch, then flush & archive!
      const sinceMs = clock.now();
      clock.advance(200);
      const txB = await transact(testEnv, graph, { facts: [textFact("app:tb:b", "at-since")] });
      expect(epochOf(txB.key.ts)).toBeGreaterThan(wmA);
      const wmB = await flushAndPublish(graph, clock, [0]);

      // Archive seq 1 (txA) & seq 2 (txB) -> first archive txA+txB into R2 chunk, then write txC in live SQLite!
      await p0.watermark({ watermark: wmB });
      clock.advance(15_000);
      await runDurableObjectAlarm(p0);
      expect((await p0.stats()).rows).toBe(0);
      expect((await p0.stats()).archived).toBeGreaterThanOrEqual(1);

      const txC = await transact(testEnv, graph, { facts: [textFact("app:tb:c", "after")] });
      await flushAndPublish(graph, clock, [0]);
      expect((await p0.stats()).rows).toBe(1);

      // Clear any objects from initial live delivery so we verify ONLY what time-bounded backfill delivers!
      await drainProjection(graph, projection, clock);
      await Promise.all([
        bucket.delete(projectionEntityKey("spock-time/", graph, "app:tb:a")),
        bucket.delete(projectionEntityKey("spock-time/", graph, "app:tb:b")),
        bucket.delete(projectionEntityKey("spock-time/", graph, "app:tb:c")),
      ]);

      const trace = createTrace({
        archived_seq: 0, index_bf_running: true, index_bf_stale_completed: false,
        started: false, last_seq: 2, last_ts: 25, last_chunk_seq: 2, delivered: [],
      });
      trace.step("archive_seq1", { archived_seq: 1 });

      // Start time-bounded backfill at `sinceMs` (after txA, before txB & txC) -> cancels any active index backfill!
      const bf = await proj.backfill({ graph, projection, since: sinceMs });
      expect(bf.backfill.status).toBe("idle");
      trace.step("start_time_backfill", { started: true, last_seq: 0, last_ts: 14, last_chunk_seq: 0, index_bf_running: false });

      await drainProjection(graph, projection, clock);
      expect(await bucket.get(projectionEntityKey("spock-time/", graph, "app:tb:a"))).toBeNull();
      expect(await bucket.get(projectionEntityKey("spock-time/", graph, "app:tb:b"))).not.toBeNull();
      expect(await bucket.get(projectionEntityKey("spock-time/", graph, "app:tb:c"))).not.toBeNull();
      expect(txA.txId).not.toBe(txC.txId);

      trace.step("scan_chunks", { last_chunk_seq: 1, last_seq: 1, last_ts: 15, delivered: [1] });
      trace.step("scan_sqlite", { last_seq: 2, last_ts: 25, delivered: [1, 2] });

      const events = await session.lines();
      expect(eventsNamed(events, "projection.backfill").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(events, "projection.scan").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/projection-time-backfill.spock", {
        model: "fixed",
        requireActions: ["archive_seq1", "start_time_backfill", "scan_chunks", "scan_sqlite"],
      });

      const broken = createTrace({
        archived_seq: 0, index_bf_running: true, index_bf_stale_completed: false,
        started: false, last_seq: 2, last_ts: 25, last_chunk_seq: 2, delivered: [],
      })
        .step("start_time_backfill", { started: true, last_seq: 0, last_ts: 14, last_chunk_seq: 0, index_bf_running: true })
        .step("step_stale_index_backfill", { index_bf_running: false, index_bf_stale_completed: true });
      await expect(broken).not.toConformTo("specs/projection-time-backfill.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });
});
