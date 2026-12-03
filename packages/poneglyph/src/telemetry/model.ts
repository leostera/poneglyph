// Traffic and query-shape telemetry domain types, logarithmic latency histograms, and rollup
// aggregation. Pure and portable so it runs identically in Durable Objects, Workers, and Node tests.

import { compareCodeUnits } from "../domain/string-order.js";

export type ObservabilityRange = "15m" | "1h" | "6h" | "24h" | "7d";
export type ObservabilityDimension = "graph" | "client" | "operation" | "outcome";
export type ObservabilityOutcome = "ok" | "invalid" | "denied" | "unavailable" | "failed";

export const OBSERVABILITY_OUTCOMES: readonly ObservabilityOutcome[] = [
  "ok", "invalid", "denied", "unavailable", "failed",
];

/**
 * Time-range windows and their display step size + backing storage tier.
 * Fine tier (15 s) covers 15m and 1h; coarse tier (5 m = 300 s) covers 6h, 24h, and 7d.
 */
export const OBSERVABILITY_RANGES: Readonly<Record<ObservabilityRange, Readonly<{ ms: number; stepMs: number; tierSec: 15 | 300 }>>> = {
  "15m": { ms: 15 * 60_000, stepMs: 15_000, tierSec: 15 },
  "1h": { ms: 3_600_000, stepMs: 60_000, tierSec: 15 },
  "6h": { ms: 6 * 3_600_000, stepMs: 5 * 60_000, tierSec: 300 },
  "24h": { ms: 86_400_000, stepMs: 15 * 60_000, tierSec: 300 },
  "7d": { ms: 7 * 86_400_000, stepMs: 3_600_000, tierSec: 300 },
};

/** Retention windows for the two storage tiers in TelemetryDO. */
export const FINE_RETENTION_MS = 2 * 3_600_000;
export const COARSE_RETENTION_MS = 7 * 86_400_000 + 3_600_000;

/** Upper bounds of the 24 logarithmic latency buckets in milliseconds; the last is unbounded. */
export const LATENCY_BOUNDS: readonly number[] = [
  1, 2, 3, 5, 7, 10, 15, 20, 30, 50, 70, 100, 150, 200, 300, 500, 700, 1_000, 1_500, 2_000, 3_000, 5_000, 10_000, Infinity,
];

export type TrafficPoint = Readonly<{
  at: number;
  requests: number;
  errors: number;
  p50: number | null;
  p99: number | null;
}>;

export type TrafficGroup = Readonly<{
  key: string;
  requests: number;
  errors: number;
  facts: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  points: readonly TrafficPoint[];
}>;

export type TrafficResponse = Readonly<{
  from: number;
  to: number;
  stepMs: number;
  by: ObservabilityDimension | null;
  total: TrafficGroup;
  groups: readonly TrafficGroup[];
  dimensions: Readonly<Record<ObservabilityDimension, readonly string[]>>;
}>;

export type QueryStat = Readonly<{
  id: string;
  graph: string;
  datalog: string;
  example: string;
  clients: readonly string[];
  calls: number;
  errors: number;
  meanMs: number;
  p50: number | null;
  p99: number | null;
  totalMs: number;
  rows: number;
  tuples: number;
}>;

export type QueryStatsResponse = Readonly<{
  from: number;
  to: number;
  queries: readonly QueryStat[];
}>;

export type ObservabilityFilters = Readonly<{
  graph?: string;
  client?: string;
  operation?: string;
  outcome?: string;
}>;

/** Compact aggregated traffic cell shipped from a Worker isolate to TelemetryDO. */
export type TrafficCellDelta = Readonly<{
  at: number;
  graph: string;
  client: string;
  operation: string;
  outcome: ObservabilityOutcome;
  count: number;
  facts: number;
  hist: readonly number[];
}>;

/** Compact aggregated query-shape cell shipped from a Worker isolate to TelemetryDO. */
export type QueryShapeDelta = Readonly<{
  at: number;
  id: string;
  graph: string;
  datalog: string;
  example: string;
  clients: readonly string[];
  calls: number;
  errors: number;
  totalMs: number;
  rows: number;
  tuples: number;
  hist: readonly number[];
}>;

export type TelemetryBatch = Readonly<{
  traffic: readonly TrafficCellDelta[];
  queries: readonly QueryShapeDelta[];
}>;

export function parseObservabilityRange(value: string | null): ObservabilityRange {
  if (value === "15m" || value === "1h" || value === "6h" || value === "24h" || value === "7d") return value;
  return "1h";
}

export function parseObservabilityDimension(value: string | null): ObservabilityDimension | null {
  if (value === "none") return null;
  if (value === "graph" || value === "client" || value === "operation" || value === "outcome") return value;
  return "graph";
}

export function isObservabilityOutcome(value: string): value is ObservabilityOutcome {
  return value === "ok" || value === "invalid" || value === "denied" || value === "unavailable" || value === "failed";
}

export function emptyLatencyHist(): number[] {
  return LATENCY_BOUNDS.map(() => 0);
}

/** Records one latency sample in milliseconds into a 24-bucket histogram. Ignores non-finite values. */
export function observeLatency(hist: number[], ms: number): void {
  if (!Number.isFinite(ms)) return;
  const clamped = ms < 0 ? 0 : ms;
  for (let i = 0; i < LATENCY_BOUNDS.length; i++) {
    const bound = LATENCY_BOUNDS[i];
    if (bound !== undefined && clamped <= bound) {
      hist[i] = (hist[i] ?? 0) + 1;
      return;
    }
  }
  const last = LATENCY_BOUNDS.length - 1;
  hist[last] = (hist[last] ?? 0) + 1;
}

export function addLatencyHist(target: number[], source: readonly number[]): void {
  for (let i = 0; i < LATENCY_BOUNDS.length; i++) {
    target[i] = (target[i] ?? 0) + (source[i] ?? 0);
  }
}

export function mergeLatencyHists(hists: readonly (readonly number[])[]): number[] {
  const out = emptyLatencyHist();
  for (const hist of hists) addLatencyHist(out, hist);
  return out;
}

/** Log-interpolated q-quantile (0..1) of a 24-bucket latency histogram. */
export function latencyQuantile(hist: readonly number[], q: number): number | null {
  let total = 0;
  for (let i = 0; i < LATENCY_BOUNDS.length; i++) total += hist[i] ?? 0;
  if (total === 0) return null;
  const target = q * total;
  let seen = 0;
  for (let i = 0; i < LATENCY_BOUNDS.length; i++) {
    const n = hist[i] ?? 0;
    if (seen + n >= target && n > 0) {
      const prevBound = i === 0 ? 0.5 : (LATENCY_BOUNDS[i - 1] ?? 0.5);
      const curBound = LATENCY_BOUNDS[i] ?? Infinity;
      const low = prevBound;
      const high = curBound === Infinity ? prevBound * 2 : curBound;
      const frac = Math.min(1, Math.max(0, (target - seen) / n));
      return Math.exp(Math.log(low) + frac * (Math.log(high) - Math.log(low)));
    }
    seen += n;
  }
  return LATENCY_BOUNDS[LATENCY_BOUNDS.length - 2] ?? 10_000;
}

/** Computes [from, to) covering the range aligned to stepMs, including the current in-progress step. */
export function timeWindow(range: ObservabilityRange, now: number): Readonly<{ from: number; to: number; stepMs: number; tierSec: 15 | 300 }> {
  const spec = OBSERVABILITY_RANGES[range];
  const to = Math.floor(now / spec.stepMs) * spec.stepMs + spec.stepMs;
  const from = to - spec.ms;
  return { from, to, stepMs: spec.stepMs, tierSec: spec.tierSec };
}

export function bucketFloor(atMs: number, bucketMs: number): number {
  return Math.floor(atMs / bucketMs) * bucketMs;
}

export function parseHistogramJson(raw: string): number[] {
  const out = emptyLatencyHist();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    for (let i = 0; i < LATENCY_BOUNDS.length && i < parsed.length; i++) {
      const v: unknown = parsed[i];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[i] = v;
    }
  } catch {
    // Malformed histogram row falls back to zeroed buckets rather than failing the dashboard.
  }
  return out;
}

function matchesFilters(cell: TrafficCellDelta, filters: ObservabilityFilters): boolean {
  if (filters.graph !== undefined && cell.graph !== filters.graph) return false;
  if (filters.client !== undefined && cell.client !== filters.client) return false;
  if (filters.operation !== undefined && cell.operation !== filters.operation) return false;
  if (filters.outcome !== undefined && cell.outcome !== filters.outcome) return false;
  return true;
}

function dimensionValue(cell: TrafficCellDelta, by: ObservabilityDimension): string {
  switch (by) {
    case "graph": return cell.graph;
    case "client": return cell.client;
    case "operation": return cell.operation;
    case "outcome": return cell.outcome;
  }
}

function distinctSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareCodeUnits);
}

function buildTrafficGroup(key: string, cells: readonly TrafficCellDelta[], steps: readonly number[], stepMs: number): TrafficGroup {
  const byStep = new Map<number, TrafficCellDelta[]>();
  let totalRequests = 0;
  let totalErrors = 0;
  let totalFacts = 0;
  const groupHist = emptyLatencyHist();

  for (const cell of cells) {
    const stepAt = bucketFloor(cell.at, stepMs);
    const list = byStep.get(stepAt);
    if (list === undefined) byStep.set(stepAt, [cell]);
    else list.push(cell);
    totalRequests += cell.count;
    if (cell.outcome !== "ok") totalErrors += cell.count;
    totalFacts += cell.facts;
    addLatencyHist(groupHist, cell.hist);
  }

  const seconds = stepMs / 1_000;
  const points: TrafficPoint[] = steps.map((at) => {
    const stepCells = byStep.get(at);
    if (stepCells === undefined || stepCells.length === 0) {
      return { at, requests: 0, errors: 0, p50: null, p99: null };
    }
    let reqs = 0;
    let errs = 0;
    const stepHist = emptyLatencyHist();
    for (const c of stepCells) {
      reqs += c.count;
      if (c.outcome !== "ok") errs += c.count;
      addLatencyHist(stepHist, c.hist);
    }
    return {
      at,
      requests: reqs / seconds,
      errors: errs / seconds,
      p50: latencyQuantile(stepHist, 0.5),
      p99: latencyQuantile(stepHist, 0.99),
    };
  });

  return {
    key,
    requests: totalRequests,
    errors: totalErrors,
    facts: totalFacts,
    p50: latencyQuantile(groupHist, 0.5),
    p95: latencyQuantile(groupHist, 0.95),
    p99: latencyQuantile(groupHist, 0.99),
    points,
  };
}

/** Rolls stored traffic cells into the exact shape served by GET /api/observability/traffic. */
export function aggregateTraffic(
  cells: readonly TrafficCellDelta[],
  range: ObservabilityRange,
  by: ObservabilityDimension | null,
  filters: ObservabilityFilters,
  now: number,
): TrafficResponse {
  const { from, to, stepMs } = timeWindow(range, now);
  const inRange = cells.filter((c) => c.at >= from && c.at < to);
  const kept = inRange.filter((c) => matchesFilters(c, filters));
  const stepCount = Math.max(1, Math.round((to - from) / stepMs));
  const steps = Array.from({ length: stepCount }, (_, i) => from + i * stepMs);

  const groups: TrafficGroup[] = [];
  if (by !== null) {
    const grouped = new Map<string, TrafficCellDelta[]>();
    for (const cell of kept) {
      const k = dimensionValue(cell, by);
      const list = grouped.get(k);
      if (list === undefined) grouped.set(k, [cell]);
      else list.push(cell);
    }
    for (const [key, list] of grouped) {
      groups.push(buildTrafficGroup(key, list, steps, stepMs));
    }
    groups.sort((a, b) => b.requests - a.requests || compareCodeUnits(a.key, b.key));
  }

  return {
    from,
    to,
    stepMs,
    by,
    total: buildTrafficGroup("all", kept, steps, stepMs),
    groups,
    dimensions: {
      graph: distinctSorted(inRange.map((c) => c.graph)),
      client: distinctSorted(inRange.map((c) => c.client)),
      operation: distinctSorted(inRange.map((c) => c.operation)),
      outcome: OBSERVABILITY_OUTCOMES,
    },
  };
}

/** Rolls stored query-shape cells into the exact shape served by GET /api/observability/queries. */
export function aggregateQueryStats(
  cells: readonly QueryShapeDelta[],
  range: ObservabilityRange,
  filters: ObservabilityFilters,
  now: number,
): QueryStatsResponse {
  const { from, to } = timeWindow(range, now);
  type Acc = {
    id: string;
    graph: string;
    datalog: string;
    example: string;
    clients: Set<string>;
    calls: number;
    errors: number;
    totalMs: number;
    totalRows: number;
    totalTuples: number;
    hist: number[];
  };
  const byKey = new Map<string, Acc>();

  for (const cell of cells) {
    if (cell.at < from || cell.at >= to) continue;
    if (filters.graph !== undefined && cell.graph !== filters.graph) continue;
    if (filters.client !== undefined && !cell.clients.includes(filters.client)) continue;
    const key = `${cell.graph}\0${cell.id}`;
    let acc = byKey.get(key);
    if (acc === undefined) {
      acc = {
        id: `${cell.graph}:${cell.id}`,
        graph: cell.graph,
        datalog: cell.datalog,
        example: cell.example,
        clients: new Set<string>(),
        calls: 0,
        errors: 0,
        totalMs: 0,
        totalRows: 0,
        totalTuples: 0,
        hist: emptyLatencyHist(),
      };
      byKey.set(key, acc);
    }
    for (const c of cell.clients) acc.clients.add(c);
    acc.calls += cell.calls;
    acc.errors += cell.errors;
    acc.totalMs += cell.totalMs;
    acc.totalRows += cell.rows;
    acc.totalTuples += cell.tuples;
    addLatencyHist(acc.hist, cell.hist);
  }

  const queries: QueryStat[] = [];
  for (const acc of byKey.values()) {
    if (acc.calls === 0) continue;
    queries.push({
      id: acc.id,
      graph: acc.graph,
      datalog: acc.datalog,
      example: acc.example,
      clients: [...acc.clients].sort(compareCodeUnits),
      calls: acc.calls,
      errors: acc.errors,
      meanMs: acc.totalMs / acc.calls,
      p50: latencyQuantile(acc.hist, 0.5),
      p99: latencyQuantile(acc.hist, 0.99),
      totalMs: acc.totalMs,
      rows: Math.round(acc.totalRows / acc.calls),
      tuples: Math.round(acc.totalTuples / acc.calls),
    });
  }
  queries.sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || compareCodeUnits(a.id, b.id));
  return { from, to, queries };
}
