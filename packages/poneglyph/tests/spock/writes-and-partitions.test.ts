// Closed-loop vitest-spock conformance tests for write & partition protocols:
//   1. specs/write-ordering-idempotency.spock
//   2. specs/partition-commit.spock
//   3. specs/partition-trim-alarm.spock
//   4. specs/token-claim-fencing.spock
//   5. specs/token-claim-growth.spock

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { parseReadToken } from "../../src/domain/read-token.js";
import { partitionLayout, withEra, type Layout } from "../../src/storage/layout.js";
import { GraphError, forgetLayouts, transact } from "../../src/storage/operations.js";
import type { PartitionDO } from "../../src/storage/partition.js";
import type { GraphRootDO } from "../../src/storage/root.js";
import { callInternal, readInternal, sqlOf, writeInternal } from "../storage/support/graphs.js";
import {
  boolField, eventsNamed, findMovedToken, firstEvent, flushAndPublish, growGraph, lastEvent, numField,
  partitionStub, rootStub, startTracedGraph, testEnv, textFact, useVirtualClock,
} from "./harness.js";

describe("spock conformance: writes & partitions", () => {
  it("write-ordering-idempotency.spock: real PartitionDO replay, 409 conflict, and causal HLC ordering", async () => {
    const { graph, session } = await startTracedGraph("woi", 1, 1);
    const p1 = [textFact("app:e:1", "P1")];
    const p2 = [textFact("app:e:1", "P2")];
    const token = "woi-tok-1";

    const trace = createTrace({ t_copies: 0, t_payload: null, conflict_overwrote: false, causal_ok: true });

    const r1 = await transact(testEnv, graph, { facts: p1, clientRequestToken: token });
    expect(r1.replayed).toBe(false);
    const st1 = await partitionStub(testEnv, graph, 0).stats();
    expect(st1.txs).toBe(1);
    trace.step("write_token_p1", { t_copies: st1.txs, t_payload: "P1", causal_ok: true });

    const r2 = await transact(testEnv, graph, { facts: p1, clientRequestToken: token, readToken: r1.readToken });
    expect(r2.replayed).toBe(true);
    expect(r2.txId).toBe(r1.txId);
    const st2 = await partitionStub(testEnv, graph, 0).stats();
    trace.step("write_token_p1", { t_copies: st2.txs, t_payload: "P1" });

    let conflicted = false;
    try {
      await transact(testEnv, graph, { facts: p2, clientRequestToken: token, readToken: r2.readToken });
    } catch (error: unknown) {
      if (error instanceof GraphError && error.status === 409) conflicted = true;
    }
    expect(conflicted).toBe(true);
    const st3 = await partitionStub(testEnv, graph, 0).stats();
    expect(st3.conflicts).toBe(1);
    trace.step("write_token_conflict_p2", { t_payload: "P1", conflict_overwrote: false });

    const r4 = await transact(testEnv, graph, { facts: p2, readToken: r2.readToken });
    const tok1 = parseReadToken(r1.readToken);
    const tok4 = parseReadToken(r4.readToken);
    const strictlyAfter = tok1.ok && tok4.ok && tok4.value.after > tok1.value.after;
    expect(strictlyAfter).toBe(true);
    trace.step("write_dependent", { dependent_done: true, causal_ok: strictlyAfter });

    const runtimeEvents = await session.lines();
    expect(eventsNamed(runtimeEvents, "partition.commit").length).toBeGreaterThanOrEqual(2);

    await expect(trace).toConformTo("specs/write-ordering-idempotency.spock", {
      model: "fixed",
      requireActions: ["write_token_p1", "write_token_conflict_p2", "write_dependent"],
    });

    const broken = createTrace({ t_copies: 0, t_payload: null, conflict_overwrote: false, causal_ok: true })
      .step("write_token_p1", { t_copies: 1, t_payload: "P1" })
      .step("write_dependent", { dependent_done: true, causal_ok: false });
    await expect(broken).not.toConformTo("specs/write-ordering-idempotency.spock", { model: "fixed" });
  });

  it("partition-commit.spock: atomic multi-row group commit, rollback on row-2 failure, and handoff", async () => {
    const clock = useVirtualClock();
    try {
      // Scenario A: happy 2-tx group commit + handoff.
      const { graph: gOk, session: sOk } = await startTracedGraph("pcom-ok", 1, 1);
      const tOk = createTrace({ db_rows: [], mem_rows: [], handed_off: [], status: 0 });
      await Promise.all([
        transact(testEnv, gOk, { facts: [textFact("app:e:1", "a")] }),
        transact(testEnv, gOk, { facts: [textFact("app:e:2", "b")] }),
      ]);
      const p0Ok = partitionStub(testEnv, gOk, 0);
      const stOk = await p0Ok.stats();
      expect(stOk.txs).toBe(2);
      tOk.step("commit_ok", { db_rows: [1, 2], mem_rows: [1, 2], status: 1 });

      const layOk = await rootStub(testEnv, gOk).layout({ graph: gOk });
      clock.advance(200);
      const hand = await p0Ok.handoff({
        partition: 0, from: 0, maxFacts: 1000, maxBytes: 1_000_000, shard: 0, shards: 1, layout: partitionLayout(layOk),
      });
      expect(hand.txs).toBe(2);
      tOk.step("handoff", { handed_off: [1, 2] });

      const evOk = await sOk.lines();
      expect(eventsNamed(evOk, "partition.commit").length).toBeGreaterThanOrEqual(1);
      expect(eventsNamed(evOk, "partition.handoff").length).toBeGreaterThanOrEqual(1);
      await expect(tOk).toConformTo("specs/partition-commit.spock", {
        model: "fixed",
        requireActions: ["commit_ok", "handoff"],
      });

      // Scenario B: 2-row group commit fails on row 2 -> atomic rollback leaves only the warmup row (0 rows from failed batch) across restart.
      const { graph: gFail } = await startTracedGraph("pcom-fail", 1, 1);
      const p0Fail = partitionStub(testEnv, gFail, 0);
      const layFail = await rootStub(testEnv, gFail).layout({ graph: gFail });
      const big = "x".repeat(900_000);
      let inserts = 0;

      const tFail = createTrace({ db_rows: [], mem_rows: [], handed_off: [], status: 0 });
      await runInDurableObject(p0Fail, async (p: PartitionDO) => {
        const sql = sqlOf(p);
        const origExec = sql.exec.bind(sql);
        const wrappedExec: SqlStorage["exec"] = (q, ...args) => {
          if (q.startsWith("INSERT INTO log") && ++inserts === 3) throw new Error("storage refused row 2");
          return origExec(q, ...args);
        };
        writeInternal(sql, "exec", wrappedExec);
        const mk = (entity: string, val: string, bytes: number, tokenHash: string) => ({
          graph: gFail, partition: 0, layout: partitionLayout(layFail),
          facts: [textFact(entity, val)], tokenHash, payloadHash: tokenHash, session: "s", after: 0, bytes,
        });
        // Warmup holds flushing=true so b1 and b2 coalesce into one 2-row group commit batch; insert 3 refuses row 2.
        const [w, r1, r2] = await Promise.allSettled([
          p.append(mk("app:w:0", "ok", 100, "w0")),
          p.append(mk("app:b:1", big, big.length + 128, "t1")),
          p.append(mk("app:b:2", big, big.length + 128, "t2")),
        ]);
        expect(inserts).toBe(3);
        expect(w.status).toBe("fulfilled");
        expect(r1.status).toBe("rejected");
        expect(r2.status).toBe("rejected");
        const dbCount = origExec<{ n: number }>("SELECT COUNT(*) AS n FROM log").one().n;
        expect(dbCount).toBe(1);
      });
      const memAfterFail = await p0Fail.stats();
      expect(memAfterFail.rows).toBe(1);
      expect(memAfterFail.tokens).toBe(1);
      tFail.step("commit_fail_row2", { db_rows: [], mem_rows: [], status: 2 });

      await evictDurableObject(p0Fail);
      const memAfterRestart = await p0Fail.stats();
      expect(memAfterRestart.rows).toBe(1);
      tFail.step("restart", { mem_rows: [], db_rows: [] });

      await expect(tFail).toConformTo("specs/partition-commit.spock", {
        model: "fixed",
        requireActions: ["commit_fail_row2", "restart"],
      });

      // Negative self-test: partial commit of row 1 only must be rejected.
      const broken = createTrace({ db_rows: [], mem_rows: [], handed_off: [], status: 0 })
        .step("commit_fail_row2", { db_rows: [1], mem_rows: [1], status: 2 });
      await expect(broken).not.toConformTo("specs/partition-commit.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("partition-trim-alarm.spock: evicted PartitionDO recovers indexed watermark via ensureIndexing and trims after token window", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("ptrim", 1, 1);
      const p0 = partitionStub(testEnv, graph, 0);

      await transact(testEnv, graph, { facts: [textFact("app:t:1", "v1")] });
      const wm = await flushAndPublish(graph, clock);
      expect(wm).toBeGreaterThan(0);
      await p0.watermark({ watermark: wm });

      const beforeEvict = await p0.stats();
      expect(beforeEvict.rows).toBe(1);
      expect(beforeEvict.indexed).toBeGreaterThanOrEqual(wm);

      const trace = createTrace({
        has_row: true, window_passed: false, root_published: 1, root_notified: 1, part_indexed: 1, alarm_set: true,
      });

      // Evict PartitionDO: loses in-memory `indexed`, keeps SQLite row and alarm.
      await evictDurableObject(p0);
      const afterEvict = await p0.stats();
      expect(afterEvict.rows).toBe(1);
      expect(afterEvict.indexed).toBe(0);
      trace.step("restart", { part_indexed: 0, has_row: true, alarm_set: true });

      // Advance past TOKEN_WINDOW_MS (10_000 ms in test env).
      clock.advance(15_000);
      trace.step("expire_window", { window_passed: true });

      // Fire PartitionDO alarm: calls root.ensureIndexing(), recovers indexed watermark, archives & trims row.
      await runDurableObjectAlarm(p0);
      const afterTrim = await p0.stats();
      expect(afterTrim.rows).toBe(0);
      expect(afterTrim.archived).toBeGreaterThanOrEqual(1);
      expect(afterTrim.indexed).toBeGreaterThanOrEqual(wm);
      trace.step("alarm_ok", { part_indexed: 1, has_row: false, alarm_set: false });

      const events = await session.lines();
      expect(numField(lastEvent(events, "partition.trim"), "remainingRows")).toBe(0);
      expect(boolField(lastEvent(events, "partition.alarm"), "hasRows")).toBe(false);

      await expect(trace).toConformTo("specs/partition-trim-alarm.spock", {
        model: "fixed",
        requireActions: ["restart", "expire_window", "alarm_ok"],
      });

      const broken = createTrace({
        has_row: true, window_passed: false, root_published: 1, root_notified: 1, part_indexed: 1, alarm_set: true,
      }).step("alarm_refused_set_alarm", { alarm_set: false });
      await expect(broken).not.toConformTo("specs/partition-trim-alarm.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("token-claim-fencing.spock: claim on p0 fences late era-1 attempt after growth to 2 partitions", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("tcf", 1, 1);
      const { token, tokenHash } = await findMovedToken(graph, "fence");
      const v1Layout = await rootStub(testEnv, graph).layout({ graph });
      expect(v1Layout.version).toBe(1);

      const trace = createTrace({
        p0_stored: false, p0_fenced: false, p1_stored: false, late_attempt_in_flight: true, grown: false, acked: false,
      });

      // Grow graph from 1 -> 2 partitions.
      await growGraph(graph, 2);
      const v2Layout = await rootStub(testEnv, graph).layout({ graph });
      expect(v2Layout.version).toBe(2);
      trace.step("grow", { grown: true });

      // Client sends token T to its new home p1: p1 claims from p0 (not found -> fences p0) and stores on p1.
      const res = await transact(testEnv, graph, { facts: [textFact("app:f:1", "once")], clientRequestToken: token });
      expect(res.replayed).toBe(false);
      expect(res.key.partition).toBe(1);
      const p0StatsAfterClaim = await partitionStub(testEnv, graph, 0).stats();
      const p1StatsAfterClaim = await partitionStub(testEnv, graph, 1).stats();
      expect(p0StatsAfterClaim.txs).toBe(0);
      expect(p1StatsAfterClaim.txs).toBe(1);
      trace.step("retry_at_p1", { p0_fenced: true, p1_stored: true, acked: true });

      // Late era-1 attempt reaches p0 with stale v1 layout: p0 MUST refuse with `moved` and never store!
      const late = await partitionStub(testEnv, graph, 0).append({
        graph, partition: 0, layout: partitionLayout(v1Layout),
        facts: [textFact("app:f:1", "once")], tokenHash, payloadHash: "late-hash", session: "stale", after: 0, bytes: 128,
      });
      expect(late.kind).toBe("moved");
      const p0StatsAfterLate = await partitionStub(testEnv, graph, 0).stats();
      expect(p0StatsAfterLate.txs).toBe(0);
      trace.step("late_attempt_reaches_p0", { late_attempt_in_flight: false, p0_stored: false });

      const events = await session.lines();
      const claim = firstEvent(events, "partition.claim");
      expect(boolField(claim, "found")).toBe(false);
      expect(boolField(claim, "fenced")).toBe(true);

      await expect(trace).toConformTo("specs/token-claim-fencing.spock", {
        model: "fixed",
        requireActions: ["grow", "retry_at_p1", "late_attempt_reaches_p0"],
      });

      const broken = createTrace({
        p0_stored: false, p0_fenced: false, p1_stored: false, late_attempt_in_flight: true, grown: false, acked: false,
      })
        .step("grow", { grown: true })
        .step("retry_at_p1", { p0_fenced: false, p1_stored: true, acked: true })
        .step("late_attempt_reaches_p0", { p0_stored: true, p1_stored: true });
      await expect(broken).not.toConformTo("specs/token-claim-fencing.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("token-claim-growth.spock: delayed publishGrowth stamps era.at at publish so p1 still claims from p0 within window", async () => {
    const clock = useVirtualClock();
    try {
      const { graph, session } = await startTracedGraph("tcg", 1, 1);
      const { token } = await findMovedToken(graph, "growth");
      const root = rootStub(testEnv, graph);

      const trace = createTrace({ clock: 0, growth: 0, era1_at: 0, p0_stored_at: -1, p1_stored: false });

      // Warm the isolate's v1 layout cache before staging pending growth (so write_p0 routes to p0 before publishGrowth).
      await transact(testEnv, graph, { facts: [textFact("app:g:warm", "w")] });

      // Stage pending growth at clock = 0 without publishing yet.
      await runInDurableObject(root, (r: GraphRootDO) => {
        const cur = callInternal<Layout>(r, "requireLayout");
        callInternal(r, "store", { pending: withEra(cur, 2, clock.now()) });
      });
      trace.step("start_growth", { growth: 1, era1_at: 0 });

      // Clock advances past half a token window before growth finishes; client writes T to p0.
      clock.advance(6_000);
      trace.step("tick", { clock: 1 });
      const first = await transact(testEnv, graph, { facts: [textFact("app:g:1", "v1")], clientRequestToken: token });
      expect(first.replayed).toBe(false);
      expect(first.key.partition).toBe(0);
      trace.step("write_p0", { p0_stored_at: 1 });

      // Clock advances again, then publishGrowth completes (stamping era.at = publish time!).
      clock.advance(6_000);
      trace.step("tick", { clock: 2 });
      const grown = await runInDurableObject(root, (r: GraphRootDO) => callInternal<Promise<Layout>>(r, "publishGrowth"));
      expect(grown.version).toBe(2);
      const era1 = grown.eras[grown.eras.length - 1];
      expect(era1?.at).toBe(clock.now());
      forgetLayouts();
      trace.step("publish_growth", { growth: 2, era1_at: 2 });

      // Advance 1s (total 13s since start_growth > 10s TOKEN_WINDOW_MS, but only 7s since write_p0 and 1s since publish!).
      clock.advance(1_000);
      trace.step("tick", { clock: 3 });

      // Client retries T: routes to p1, which MUST claim from p0 because era1.at was stamped at publish!
      // Flush first so cross-session or replay doesn't stall; same session here replays directly.
      const replay = await transact(testEnv, graph, {
        facts: [textFact("app:g:1", "v1")], clientRequestToken: token, readToken: first.readToken,
      });
      expect(replay.replayed).toBe(true);
      expect(replay.txId).toBe(first.txId);
      const p1Stats = await partitionStub(testEnv, graph, 1).stats();
      expect(p1Stats.txs).toBe(0);
      trace.step("retry_p1", { p1_stored: false });

      const events = await session.lines();
      expect(boolField(firstEvent(events, "partition.claim"), "found")).toBe(true);
      expect(eventsNamed(events, "root.grow").length).toBeGreaterThanOrEqual(1);

      await expect(trace).toConformTo("specs/token-claim-growth.spock", {
        model: "fixed",
        requireActions: ["start_growth", "write_p0", "publish_growth", "retry_p1"],
      });

      const broken = createTrace({ clock: 0, growth: 0, era1_at: 0, p0_stored_at: -1, p1_stored: false })
        .step("start_growth", { growth: 1, era1_at: 0 })
        .step("tick", { clock: 1 })
        .step("write_p0", { p0_stored_at: 1 })
        .step("tick", { clock: 2 })
        .step("publish_growth", { growth: 2, era1_at: 0 })
        .step("tick", { clock: 3 })
        .step("retry_p1", { p1_stored: true });
      await expect(broken).not.toConformTo("specs/token-claim-growth.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });

  it("partition-archive-coalesce.spock: production tokenWindowMs defers tiny archive PUTs without dropping SQLite rows, then archives and trims cleanly", async () => {
    const clock = useVirtualClock();
    try {
      const { graph } = await startTracedGraph("pcoal", 1, 1);
      const p0 = partitionStub(testEnv, graph, 0);

      const trace = createTrace({
        committed: 0, indexed: 0, r2_archived: 0, sqlite_floor: 0,
        age_stage: 0, threshold_met: false, deferred: false,
      });

      await transact(testEnv, graph, { facts: [textFact("app:e:1", "v1")] });
      trace.step("commit_row", { committed: 1 });

      await flushAndPublish(graph, clock);
      trace.step("mark_indexed", { indexed: 1 });

      await runInDurableObject(p0, async (p: PartitionDO) => {
        const pEnv = readInternal<Record<string, unknown>>(p, "env");
        const origWindow = pEnv["TOKEN_WINDOW_MS"];
        pEnv["TOKEN_WINDOW_MS"] = "300000";
        try {
          // Advance past tokenWindowMs (300 s), still inside 5-min coalesce window: trim defers
          // the tiny R2 PUT and keeps SQLite row 1 intact.
          const t1 = Date.now() + 310_000;
          trace.step("advance_age", { age_stage: 1 });
          await callInternal<Promise<void>>(p, "trim", t1);
          const mid = await p.stats();
          expect(mid.rows).toBe(1);
          expect(mid.archived).toBe(0);
          trace.step("trim_pass", { deferred: true });

          // Advance past tokenWindowMs + ARCHIVE_COALESCE_MS (600 s): archives to R2 then deletes row 1.
          const t2 = Date.now() + 610_000;
          trace.step("advance_age", { age_stage: 2 });
          await callInternal<Promise<void>>(p, "trim", t2);
          const after = await p.stats();
          expect(after.rows).toBe(0);
          expect(after.archived).toBeGreaterThanOrEqual(1);
          trace.step("trim_pass", { r2_archived: 1, sqlite_floor: 1, age_stage: 0, deferred: false });
        } finally {
          if (origWindow === undefined) delete pEnv["TOKEN_WINDOW_MS"];
          else pEnv["TOKEN_WINDOW_MS"] = origWindow;
        }
      });

      await expect(trace).toConformTo("specs/partition-archive-coalesce.spock", {
        model: "fixed",
        requireActions: ["commit_row", "mark_indexed", "advance_age", "trim_pass"],
      });

      const broken = createTrace({
        committed: 0, indexed: 0, r2_archived: 0, sqlite_floor: 0,
        age_stage: 0, threshold_met: false, deferred: false,
      })
        .step("commit_row", { committed: 1 })
        .step("mark_indexed", { indexed: 1 })
        .step("advance_age", { age_stage: 1 })
        .step("trim_pass", { sqlite_floor: 1, deferred: true });
      await expect(broken).not.toConformTo("specs/partition-archive-coalesce.spock", { model: "fixed" });
    } finally {
      clock.restore();
    }
  });
});
