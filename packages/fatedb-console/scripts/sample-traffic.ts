// Sample traffic for the console's Observability pages, made up by the local harness: the instance
// records no traffic yet. It answers in the shapes the instance's API is to answer, so the pages
// are built against that API; `sample: true` tells the console to say the numbers are made up.
//
// The numbers come from a few workloads, as apps and the console would make them, each with a rate,
// a latency distribution and an error rate, over a daily cycle, an hourly bulk load and one incident. Every step's counts and latency histogram come from a hash of the step's time, so
// the same moment always has the same traffic, and percentiles merge from histograms, as the
// instance would merge its own.

export type Range = "15m" | "1h" | "6h" | "24h" | "7d";
export type Dimension = "graph" | "client" | "operation" | "outcome";
export type Outcome = "ok" | "invalid" | "denied" | "unavailable" | "failed";

export const RANGES: Readonly<Record<Range, { ms: number; stepMs: number }>> = {
  "15m": { ms: 15 * 60_000, stepMs: 15_000 },
  "1h": { ms: 3_600_000, stepMs: 60_000 },
  "6h": { ms: 6 * 3_600_000, stepMs: 5 * 60_000 },
  "24h": { ms: 86_400_000, stepMs: 15 * 60_000 },
  "7d": { ms: 7 * 86_400_000, stepMs: 3_600_000 },
};

type Workload = Readonly<{
  graph: string; client: string; operation: string; rps: number; p50: number; p99: number; errors: number;
  /** Facts per call, for writes. */
  facts?: number;
  /** A bulk load: busy from :05 to :20 of every hour, idle otherwise. */
  bursty?: boolean;
}>;

const WORKLOADS: readonly Workload[] = [
  { graph: "tasks", client: "shared-todo", operation: "query", rps: 140, p50: 18, p99: 95, errors: 0.0006 },
  { graph: "tasks", client: "shared-todo", operation: "transact", rps: 12, p50: 11, p99: 48, errors: 0.001, facts: 3 },
  { graph: "tasks", client: "quickstart", operation: "query", rps: 60, p50: 22, p99: 120, errors: 0.0008 },
  { graph: "tasks", client: "quickstart", operation: "transact", rps: 18, p50: 12, p99: 52, errors: 0.0015, facts: 2 },
  { graph: "onepiece", client: "loader", operation: "transact", rps: 60, p50: 14, p99: 70, errors: 0.002, facts: 200, bursty: true },
  { graph: "onepiece", client: "console", operation: "query", rps: 1.5, p50: 45, p99: 380, errors: 0.012 },
  { graph: "onepiece", client: "console", operation: "entity", rps: 0.6, p50: 140, p99: 420, errors: 0.002 },
  { graph: "onepiece", client: "console", operation: "getSchema", rps: 0.2, p50: 85, p99: 160, errors: 0 },
  { graph: "onepiece", client: "console", operation: "execute", rps: 0.3, p50: 260, p99: 900, errors: 0.02 },
  { graph: "tasks", client: "console", operation: "query", rps: 0.8, p50: 15, p99: 80, errors: 0.01 },
];

/** How a workload's errors split. Queries people type are often invalid; storage's are retryable. */
const ERRORS: Readonly<Record<Exclude<Outcome, "ok">, number>> = { invalid: 0.5, unavailable: 0.35, failed: 0.1, denied: 0.05 };
/** One incident: partitions of "tasks" answered 503 for three minutes, 38 minutes ago. */
const INCIDENT = { graph: "tasks", fromAgoMs: 38 * 60_000, toAgoMs: 35 * 60_000, errors: 0.08, slower: 2.2 };

/** Upper bounds of the latency buckets, in milliseconds; the last is unbounded. */
const BOUNDS = [1, 2, 3, 5, 7, 10, 15, 20, 30, 50, 70, 100, 150, 200, 300, 500, 700, 1_000, 1_500, 2_000, 3_000, 5_000, 10_000, Infinity];

type Cell = { workload: Workload; outcome: Outcome; at: number; count: number; facts: number; hist: number[] };

export type TrafficPoint = Readonly<{ at: number; requests: number; errors: number; p50: number | null; p99: number | null }>;
export type TrafficGroup = Readonly<{
  key: string; requests: number; errors: number; facts: number; p50: number | null; p95: number | null; p99: number | null; points: readonly TrafficPoint[];
}>;
export type Traffic = Readonly<{
  sample: true; from: number; to: number; stepMs: number; by: Dimension | null;
  total: TrafficGroup; groups: readonly TrafficGroup[];
  dimensions: Readonly<Record<"graph" | "client" | "operation" | "outcome", readonly string[]>>;
}>;

export type QueryStat = Readonly<{
  id: string; graph: string; datalog: string; example: string; clients: readonly string[];
  calls: number; errors: number; meanMs: number; p50: number | null; p99: number | null; totalMs: number; rows: number; tuples: number;
}>;
export type QueryStats = Readonly<{ sample: true; from: number; to: number; queries: readonly QueryStat[] }>;

export type Filters = Readonly<{ graph?: string; client?: string; operation?: string; outcome?: string }>;

function buildTrafficPoint(at: number, here: readonly Cell[], stepMs: number): TrafficPoint {
  const hist = merged(here);
  const requests = sum(here.map((c) => c.count));
  const errorCount = sum(here.filter((c) => c.outcome !== "ok").map((c) => c.count));
  return { at, requests: requests / (stepMs / 1_000), errors: errorCount / (stepMs / 1_000), p50: quantile(hist, 0.5), p99: quantile(hist, 0.99) };
}

export function traffic(range: Range, by: Dimension | null, filters: Filters, now = Date.now()): Traffic {
  const { ms, stepMs } = RANGES[range];
  const to = Math.floor(now / stepMs) * stepMs, from = to - ms;
  const cells = cellsBetween(from, to, stepMs, now);
  const kept = cells.filter((c) => matches(c, filters));
  const steps = Array.from({ length: ms / stepMs }, (_, i) => from + i * stepMs);
  const group = (key: string, of: readonly Cell[]): TrafficGroup => {
    const byStep = new Map<number, Cell[]>();
    for (const cell of of) byStep.set(cell.at, [...(byStep.get(cell.at) ?? []), cell]);
    const points = steps.map((at): TrafficPoint => buildTrafficPoint(at, byStep.get(at) ?? [], stepMs));
    const hist = merged(of);
    return {
      key, requests: sum(of.map((c) => c.count)), errors: sum(of.filter((c) => c.outcome !== "ok").map((c) => c.count)), facts: sum(of.map((c) => c.facts)),
      p50: quantile(hist, 0.5), p95: quantile(hist, 0.95), p99: quantile(hist, 0.99), points,
    };
  };
  const keyOf = (c: Cell): string => (by === "outcome" ? c.outcome : by === null ? "all" : c.workload[by]);
  const keys = by === null ? [] : [...new Set(kept.map(keyOf))];
  const groups = keys.map((k) => group(k, kept.filter((c) => keyOf(c) === k))).sort((a, b) => b.requests - a.requests);
  return {
    sample: true, from, to, stepMs, by, total: group("all", kept), groups,
    dimensions: {
      graph: distinct(cells.map((c) => c.workload.graph)), client: distinct(cells.map((c) => c.workload.client)),
      operation: distinct(cells.map((c) => c.workload.operation)), outcome: ["ok", "invalid", "denied", "unavailable", "failed"],
    },
  };
}

type Fingerprint = Readonly<{ graph: string; client: string; datalog: string; example: string; share: number; rows: number; tuples: number; p50: number; p99: number }>;

// Queries as an instance would record them: literals replaced by ?, with one example to run.
const FINGERPRINTS: readonly Fingerprint[] = [
  { graph: "tasks", client: "shared-todo", datalog: "todo:task-list(Task, List), schema:name(Task, Title)", example: "todo:task-list(Task, List), schema:name(Task, Title)", share: 0.72, rows: 38, tuples: 76, p50: 19, p99: 98 },
  { graph: "tasks", client: "shared-todo", datalog: "todo:task-list(?, List)", example: "todo:task-list(\"todo:task:rotate-key\", List)", share: 0.28, rows: 1, tuples: 1, p50: 9, p99: 41 },
  { graph: "tasks", client: "quickstart", datalog: "app:service:blocked-by(Service, Task), app:task:status(Task, ?)", example: "app:service:blocked-by(Service, Task), app:task:status(Task, \"open\")", share: 1, rows: 3, tuples: 9, p50: 22, p99: 121 },
  { graph: "tasks", client: "console", datalog: "todo:task:estimate_hours(T, H), H > ?", example: "todo:task:estimate_hours(T, H), H > 1", share: 1, rows: 3, tuples: 4, p50: 15, p99: 80 },
  { graph: "onepiece", client: "console", datalog: "onepiece:member_of(C, ?), onepiece:name(C, Name)", example: "onepiece:member_of(C, \"onepiece:crew:7802a7e4-aeb6-58c5-8999-f08deccc5902\"), onepiece:name(C, Name)", share: 0.34, rows: 13, tuples: 26, p50: 44, p99: 270 },
  { graph: "onepiece", client: "console", datalog: "onepiece:alias(X, A), startsWith(A, ?)", example: "onepiece:alias(X, A), startsWith(A, \"Straw\")", share: 0.22, rows: 21, tuples: 7_045, p50: 160, p99: 640 },
  { graph: "onepiece", client: "console", datalog: "wiki:page:category(P, ?), wiki:page:title(P, T)", example: "wiki:page:category(P, \"Category:Companies\"), wiki:page:title(P, T)", share: 0.18, rows: 64, tuples: 128, p50: 61, p99: 310 },
  { graph: "onepiece", client: "console", datalog: "onepiece:kind(E, ?)", example: "onepiece:kind(E, \"onepiece:kind:crew\")", share: 0.14, rows: 140, tuples: 140, p50: 38, p99: 190 },
  { graph: "onepiece", client: "console", datalog: "onepiece:name(?, Name)", example: "onepiece:name(\"onepiece:character:ae495d65-994c-5c26-b920-79cca4f267a2\", Name)", share: 0.12, rows: 1, tuples: 1, p50: 21, p99: 95 },
];

export function queryStats(range: Range, filters: Filters, now = Date.now()): QueryStats {
  const { ms, stepMs } = RANGES[range];
  const to = Math.floor(now / stepMs) * stepMs, from = to - ms;
  const cells = cellsBetween(from, to, stepMs, now).filter((c) => c.workload.operation === "query" && matches(c, { ...filters, operation: "query" }));
  const queries = FINGERPRINTS.flatMap((f, i): QueryStat[] => {
    const mine = cells.filter((c) => c.workload.graph === f.graph && c.workload.client === f.client);
    if (mine.length === 0) return [];
    const calls = Math.round(sum(mine.map((c) => c.count)) * f.share);
    if (calls === 0) return [];
    const errors = Math.round(sum(mine.filter((c) => c.outcome !== "ok").map((c) => c.count)) * f.share);
    const hist = lognormal(calls, f.p50, f.p99);
    const meanMs = f.p50 * Math.exp(sigmaOf(f.p50, f.p99) ** 2 / 2);
    return [{
      id: `q${(i + 1).toString(16).padStart(4, "0")}`, graph: f.graph, datalog: f.datalog, example: f.example, clients: [f.client],
      calls, errors, meanMs, p50: quantile(hist, 0.5), p99: quantile(hist, 0.99), totalMs: calls * meanMs, rows: f.rows, tuples: f.tuples,
    }];
  });
  return { sample: true, from, to, queries: queries.sort((a, b) => b.totalMs - a.totalMs) };
}

function cellsBetween(from: number, to: number, stepMs: number, now: number): Cell[] {
  const cells: Cell[] = [];
  for (let at = from; at < to; at += stepMs) {
    for (const workload of WORKLOADS) {
      const seconds = stepMs / 1_000;
      const rate = workload.rps * cycle(at) * (workload.bursty ? (busy(at, stepMs)) : 1) * (0.9 + 0.2 * noise(at, workload.client + workload.operation));
      const total = Math.round(rate * seconds);
      if (total === 0) continue;
      const incident = workload.graph === INCIDENT.graph && overlaps(at, stepMs, now - INCIDENT.fromAgoMs, now - INCIDENT.toAgoMs);
      const errorRate = incident ? INCIDENT.errors : workload.errors;
      const slower = incident ? INCIDENT.slower : 1;
      const errors = Math.round(total * errorRate);
      const parts: [Outcome, number][] = [["ok", total - errors]];
      const errorOutcomes: readonly Exclude<Outcome, "ok">[] = ["invalid", "denied", "failed", "unavailable"];
      for (const outcome of errorOutcomes) {
        const share = ERRORS[outcome];
        const n = Math.round(errors * (incident ? (outcome === "unavailable" ? 1 : 0) : share));
        if (n > 0) parts.push([outcome, n]);
      }
      for (const [outcome, count] of parts) {
        if (count <= 0) continue;
        cells.push({ workload, outcome, at, count, facts: outcome === "ok" ? count * (workload.facts ?? 0) : 0, hist: lognormal(count, workload.p50 * slower, workload.p99 * slower) });
      }
    }
  }
  return cells;
}

/** A day's cycle: the busiest at 15:00 UTC, about a third as busy at 03:00. */
const cycle = (at: number): number => 0.65 + 0.35 * Math.sin(((at / 3_600_000 - 9) / 24) * 2 * Math.PI);
/** The share of a step a bulk load is busy in: from :05 to :20 of every hour. */
function busy(at: number, stepMs: number): number {
  const slice = Math.min(stepMs, 60_000);
  let covered = 0;
  for (let t = at; t < at + stepMs; t += slice) {
    const minute = (t % 3_600_000) / 60_000;
    if (minute >= 5 && minute < 20) covered += slice;
  }
  return covered / stepMs;
}
const overlaps = (at: number, stepMs: number, from: number, to: number): boolean => at < to && at + stepMs > from;

function noise(at: number, salt: string): number {
  let h = 0x811c9dc5;
  for (const c of `${salt}:${at}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return h / 2 ** 32;
}

const sigmaOf = (p50: number, p99: number): number => Math.log(p99 / p50) / 2.326;

/** `count` latencies from a log-normal distribution with this median and p99, as bucket counts. */
function lognormal(count: number, p50: number, p99: number): number[] {
  // Rounding the running total, not each bucket, keeps the total exact and every call in its bucket.
  const sigma = sigmaOf(p50, p99), mu = Math.log(p50);
  let before = 0;
  return BOUNDS.map((bound) => {
    const upTo = Math.round(count * (bound === Infinity ? 1 : normalCdf((Math.log(bound) - mu) / sigma)));
    const n = upTo - before;
    before = upTo;
    return n;
  });
}

function normalCdf(z: number): number {
  // Abramowitz and Stegun 7.1.26, through erf.
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

function merged(cells: readonly Cell[]): number[] {
  const out = BOUNDS.map(() => 0);
  for (const cell of cells) cell.hist.forEach((n, i) => { out[i] = (out[i] ?? 0) + n; });
  return out;
}

/** The q-quantile of a histogram, interpolated within its bucket on a log scale. */
function quantile(hist: readonly number[], q: number): number | null {
  const total = sum(hist);
  if (total === 0) return null;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    const n = hist[i] ?? 0;
    if (seen + n >= q * total && n > 0) {
      const prevBound = i === 0 ? 0.5 : (BOUNDS[i - 1] ?? 0.5);
      const curBound = BOUNDS[i] ?? Infinity;
      const low = prevBound, high = curBound === Infinity ? prevBound * 2 : curBound;
      const f = (q * total - seen) / n;
      return Math.exp(Math.log(low) + f * (Math.log(high) - Math.log(low)));
    }
    seen += n;
  }
  return BOUNDS.at(-2) ?? 0;
}

function matches(c: Cell, f: Filters): boolean {
  return (f.graph === undefined || c.workload.graph === f.graph) && (f.client === undefined || c.workload.client === f.client)
    && (f.operation === undefined || c.workload.operation === f.operation) && (f.outcome === undefined || c.outcome === f.outcome);
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const distinct = (xs: readonly string[]): string[] => [...new Set(xs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
