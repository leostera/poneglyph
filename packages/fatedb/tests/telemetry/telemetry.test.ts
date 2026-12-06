import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  COARSE_RETENTION_MS, emptyLatencyHist, FINE_RETENTION_MS, observeLatency,
} from "../../src/telemetry/model.js";
import { telemetryStub } from "../../src/storage/environment.js";
import type { TelemetryDO } from "../../src/server/telemetry-do.js";
import { getTestEnv, sqlOf } from "../storage/support/graphs.js";

const testEnv = getTestEnv();

function stubOf(name: string) {
  if (testEnv.TELEMETRY === undefined) throw new Error("TELEMETRY binding missing in test env");
  return testEnv.TELEMETRY.get(testEnv.TELEMETRY.idFromName(name));
}

describe("TelemetryDO", () => {
  it("ingests dual-tier traffic and query stats, merges histograms, and enforces graph grant isolation", async () => {
    const stub = stubOf(`tel-grants-${Date.now()}`);
    const now = Date.now();
    const h1 = emptyLatencyHist();
    observeLatency(h1, 14);
    observeLatency(h1, 22);
    const h2 = emptyLatencyHist();
    observeLatency(h2, 180);

    await stub.ingest({
      traffic: [
        { at: now - 5_000, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 2, facts: 0, hist: h1 },
        { at: now - 5_000, graph: "secret", client: "admin", operation: "transact", outcome: "ok", count: 3, facts: 12, hist: h2 },
      ],
      queries: [
        { at: now - 5_000, id: "qa", graph: "tasks", datalog: "app:title(E, ?)", example: 'app:title(E, "a")', clients: ["app"], calls: 2, errors: 0, totalMs: 36, rows: 4, tuples: 10, hist: h1 },
        { at: now - 5_000, id: "qb", graph: "secret", datalog: "sec:k(E, V)", example: "sec:k(E, V)", clients: ["admin"], calls: 1, errors: 0, totalMs: 180, rows: 1, tuples: 1, hist: h2 },
      ],
    });
    // Second ingest into the same bucket merges counts and histograms cleanly.
    await stub.ingest({
      traffic: [
        { at: now - 5_000, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 1, facts: 0, hist: h2 },
      ],
      queries: [
        { at: now - 5_000, id: "qa", graph: "tasks", datalog: "app:title(E, ?)", example: 'app:title(E, "b")', clients: ["console"], calls: 1, errors: 1, totalMs: 180, rows: 0, tuples: 2, hist: h2 },
      ],
    });

    // Wildcard sees both graphs across both fine (15m) and coarse (24h) tiers.
    const allFine = await stub.queryTraffic({ range: "15m", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(allFine.total.requests).toBe(6);
    expect(allFine.total.facts).toBe(12);
    expect(allFine.dimensions.graph).toEqual(["secret", "tasks"]);

    const allCoarse = await stub.queryTraffic({ range: "24h", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(allCoarse.total.requests).toBe(6);

    // Restricted client NEVER sees `secret` in totals, groups, dimensions, or query stats!
    const restrictedTraffic = await stub.queryTraffic({ range: "15m", by: "graph", filters: {}, allowedGraphs: ["tasks"], now });
    expect(restrictedTraffic.total.requests).toBe(3);
    expect(restrictedTraffic.total.facts).toBe(0);
    expect(restrictedTraffic.groups.map((g) => g.key)).toEqual(["tasks"]);
    expect(restrictedTraffic.dimensions.graph).toEqual(["tasks"]);

    const restrictedQueries = await stub.queryQueries({ range: "15m", filters: {}, allowedGraphs: ["tasks"], now });
    expect(restrictedQueries.queries).toHaveLength(1);
    expect(restrictedQueries.queries[0]).toMatchObject({
      graph: "tasks",
      datalog: "app:title(E, ?)",
      clients: ["app", "console"],
      calls: 3,
      errors: 1,
      rows: 1,
      tuples: 4,
    });
    expect(telemetryStub(testEnv)).not.toBeNull();
  });

  it("caps query shape cardinality per graph bucket and prunes expired tiers on alarm", async () => {
    const stub = stubOf(`tel-cap-${Date.now()}`);
    const now = Date.now();
    const h = emptyLatencyHist();
    observeLatency(h, 5);

    // 205 distinct query shapes in one bucket -> 200 distinct + 5 rolled into __other__.
    const queries = Array.from({ length: 205 }, (_, i) => ({
      at: now,
      id: `q${String(i).padStart(4, "0")}`,
      graph: "tasks",
      datalog: `app:f${i}(E, V)`,
      example: `app:f${i}(E, V)`,
      clients: ["app"],
      calls: 1,
      errors: 0,
      totalMs: 5,
      rows: 1,
      tuples: 1,
      hist: h,
    }));
    await stub.ingest({ traffic: [], queries });

    const stats = await stub.queryQueries({ range: "15m", filters: {}, allowedGraphs: "*", now });
    expect(stats.queries).toHaveLength(201);
    const overflow = stats.queries.find((q) => q.datalog === "<other queries>");
    expect(overflow?.calls).toBe(5);

    // Ingest expired rows (older than 7d + 1h) alongside a fresh row, then run alarm().
    const oldAt = now - COARSE_RETENTION_MS - 60_000;
    const midAt = now - FINE_RETENTION_MS - 60_000;
    await stub.ingest({
      traffic: [
        { at: oldAt, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 1, facts: 0, hist: h },
        { at: midAt, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 1, facts: 0, hist: h },
        { at: now, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 1, facts: 0, hist: h },
      ],
      queries: [],
    });

    await runInDurableObject(stub, (t: TelemetryDO) => t.alarm());

    // Coarse tier still holds midAt + now (2 calls), while oldAt was pruned.
    const coarse = await stub.queryTraffic({ range: "7d", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(coarse.total.requests).toBe(2);
    // Fine tier only holds `now` (midAt was > 2h old and pruned).
    const fine = await stub.queryTraffic({ range: "1h", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(fine.total.requests).toBe(1);
  });

  it("coalesces ingest batches in memory before alarm persistence and drops duplicate secondary indexes", async () => {
    const stub = stubOf(`tel-coalesce-${Date.now()}`);
    const now = Date.now();
    const h = emptyLatencyHist();
    observeLatency(h, 4);

    // Three ingests into the same bucket stage in memory with zero SQLite row writes until alarm().
    for (let i = 0; i < 3; i++) {
      await stub.ingest({
        traffic: [{ at: now, graph: "tasks", client: "app", operation: "query", outcome: "ok", count: 2, facts: 0, hist: h }],
        queries: [],
      });
    }

    const beforeAlarm = await runInDurableObject(stub, (t: TelemetryDO) => {
      const sql = sqlOf(t);
      const rows = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM traffic_cells").one().n;
      const indexes = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('traffic_cells_tier_bucket', 'query_cells_tier_bucket')").toArray();
      return { rows, indexes };
    });
    expect(beforeAlarm.rows).toBe(0);
    expect(beforeAlarm.indexes).toHaveLength(0);

    // Live queries still reflect staged in-memory deltas immediately.
    const live = await stub.queryTraffic({ range: "15m", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(live.total.requests).toBe(6);

    // Alarm commits all 3 ingests as 2 coalesced rows (fine + coarse).
    await runInDurableObject(stub, (t: TelemetryDO) => t.alarm());
    const afterAlarm = await runInDurableObject(stub, (t: TelemetryDO) =>
      sqlOf(t).exec<{ n: number }>("SELECT COUNT(*) AS n FROM traffic_cells").one().n);
    expect(afterAlarm).toBe(2);

    const persisted = await stub.queryTraffic({ range: "15m", by: "graph", filters: {}, allowedGraphs: "*", now });
    expect(persisted.total.requests).toBe(6);
  });
});
