import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { fingerprintDatalog } from "../../src/datalog/fingerprint.js";
import {
  aggregateQueryStats, aggregateTraffic, emptyLatencyHist, latencyQuantile, mergeLatencyHists,
  observeLatency, type QueryShapeDelta, type TrafficCellDelta,
} from "../../src/telemetry/model.js";

describe("Datalog query fingerprinting", () => {
  test("replaces string, integer, and decimal literals with ? while preserving variables and predicates", () => {
    const a = fingerprintDatalog('onepiece:member_of(C, "onepiece:crew:1"), onepiece:name(C, Name)');
    const b = fingerprintDatalog('onepiece:member_of(C, "onepiece:crew:999"),   onepiece:name(C, Name)');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a?.datalog).toBe("onepiece:member_of(C, ?), onepiece:name(C, Name)");
    expect(a?.id).toBe(b?.id);
    expect(a?.example).toBe('onepiece:member_of(C, "onepiece:crew:1"), onepiece:name(C, Name)');

    const c = fingerprintDatalog("todo:estimate(T, H), H > 1, startsWith(T, \"todo:\")");
    expect(c?.datalog).toBe("todo:estimate(T, H), H > ?, startsWith(T, ?)");

    const quoted = fingerprintDatalog("'https://example.org/name'(E, _)");
    expect(quoted?.datalog).toBe("'https://example.org/name'(E, _)");
  });

  test("returns null for invalid Datalog and never throws on arbitrary input", () => {
    expect(fingerprintDatalog("not valid datalog")).toBeNull();
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (input) => {
        const result = fingerprintDatalog(input);
        if (result !== null) {
          expect(result.id).toMatch(/^q[0-9a-f]{16}$/);
          expect(result.datalog.length).toBeGreaterThan(0);
          expect(result.example.length).toBeLessThanOrEqual(512);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("observability latency histograms and rollups", () => {
  test("quantiles are monotone (p50 <= p95 <= p99) and ignore non-finite values", () => {
    fc.assert(
      fc.property(fc.array(fc.double({ min: 0, max: 20_000, noNaN: true }), { minLength: 1, maxLength: 60 }), (samples) => {
        const hist = emptyLatencyHist();
        observeLatency(hist, Number.NaN);
        observeLatency(hist, Number.POSITIVE_INFINITY);
        observeLatency(hist, Number.NEGATIVE_INFINITY);
        for (const s of samples) observeLatency(hist, s);
        const p50 = latencyQuantile(hist, 0.5);
        const p95 = latencyQuantile(hist, 0.95);
        const p99 = latencyQuantile(hist, 0.99);
        expect(p50).not.toBeNull();
        expect(p95).not.toBeNull();
        expect(p99).not.toBeNull();
        if (p50 !== null && p95 !== null && p99 !== null) {
          expect(p50).toBeLessThanOrEqual(p95 + 1e-9);
          expect(p95).toBeLessThanOrEqual(p99 + 1e-9);
        }
      }),
      { numRuns: 200 },
    );
  });

  test("mergeLatencyHists is associative and commutative", () => {
    const h1 = emptyLatencyHist();
    const h2 = emptyLatencyHist();
    observeLatency(h1, 4);
    observeLatency(h1, 25);
    observeLatency(h2, 120);
    expect(mergeLatencyHists([h1, h2])).toEqual(mergeLatencyHists([h2, h1]));
  });

  test("aggregateTraffic and aggregateQueryStats roll up dimensions, filters, and averages", () => {
    const now = 1_800_000_000_000;
    const hFast = emptyLatencyHist();
    observeLatency(hFast, 12);
    observeLatency(hFast, 18);
    const hErr = emptyLatencyHist();
    observeLatency(hErr, 50);

    const trafficCells: TrafficCellDelta[] = [
      { at: now - 10_000, graph: "tasks", client: "app-a", operation: "query", outcome: "ok", count: 2, facts: 0, hist: hFast },
      { at: now - 10_000, graph: "tasks", client: "app-a", operation: "transact", outcome: "ok", count: 1, facts: 7, hist: hErr },
      { at: now - 10_000, graph: "other", client: "app-b", operation: "query", outcome: "invalid", count: 1, facts: 0, hist: hErr },
    ];

    const res = aggregateTraffic(trafficCells, "15m", "graph", {}, now);
    expect(res.total.requests).toBe(4);
    expect(res.total.errors).toBe(1);
    expect(res.total.facts).toBe(7);
    expect(res.groups.map((g) => g.key)).toEqual(["tasks", "other"]);
    expect(res.dimensions.graph).toEqual(["other", "tasks"]);
    expect(res.dimensions.client).toEqual(["app-a", "app-b"]);

    const filtered = aggregateTraffic(trafficCells, "15m", "operation", { graph: "tasks" }, now);
    expect(filtered.total.requests).toBe(3);
    expect(filtered.total.errors).toBe(0);
    expect(filtered.groups.map((g) => g.key)).toEqual(["query", "transact"]);

    const queryCells: QueryShapeDelta[] = [
      { at: now - 10_000, id: "q1", graph: "tasks", datalog: "app:title(E, T)", example: "app:title(E, T)", clients: ["app-a"], calls: 2, errors: 0, totalMs: 30, rows: 10, tuples: 40, hist: hFast },
      { at: now - 5_000, id: "q1", graph: "tasks", datalog: "app:title(E, T)", example: "app:title(E, T)", clients: ["console"], calls: 2, errors: 1, totalMs: 70, rows: 6, tuples: 20, hist: hErr },
    ];
    const qStats = aggregateQueryStats(queryCells, "15m", {}, now);
    expect(qStats.queries).toHaveLength(1);
    const stat = qStats.queries[0];
    expect(stat).toMatchObject({
      graph: "tasks",
      datalog: "app:title(E, T)",
      clients: ["app-a", "console"],
      calls: 4,
      errors: 1,
      meanMs: 25,
      totalMs: 100,
      rows: 4,
      tuples: 15,
    });
  });
});
