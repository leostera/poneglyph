// Instance-wide telemetry Durable Object: stores dual-tier (15 s fine, 5 m coarse) traffic
// rollups and fingerprinted query statistics in SQLite, pruned automatically via alarm.
//
// Worker isolates aggregate calls locally in memory and flush compact batches in waitUntil.
// TelemetryDO further coalesces incoming batches in memory and commits to SQLite once per 15 s
// bucket, keeping SQLite row writes bounded (~3–5M rows/mo, inside the Workers Paid free tier)
// even at 100k ops/s, while merging unflushed deltas live on reads for zero-lag dashboards.

import { DurableObject } from "cloudflare:workers";
import { DurabilityAlarms, DurabilityScheduler, migrate, type DurableMigrations } from "durability";
import {
  addLatencyHist, aggregateQueryStats, aggregateTraffic, bucketFloor, COARSE_RETENTION_MS,
  emptyLatencyHist, FINE_RETENTION_MS, isObservabilityOutcome, OBSERVABILITY_RANGES,
  parseHistogramJson, timeWindow,
  type ObservabilityDimension, type ObservabilityFilters, type ObservabilityOutcome,
  type ObservabilityRange, type QueryShapeDelta, type QueryStatsResponse, type TelemetryBatch,
  type TrafficCellDelta, type TrafficResponse,
} from "../telemetry/model.js";
import type { StorageEnv, TelemetryRpc } from "../storage/environment.js";

const FINE_TIER = 15;
const COARSE_TIER = 300;
const PERSIST_EVERY_MS = 15_000;
const PRUNE_EVERY_MS = 15 * 60_000;
const MAX_PENDING_CELLS = 1_000;
const MAX_SHAPES_PER_GRAPH_BUCKET = 200;
const MAX_CLIENTS_PER_SHAPE = 16;
const OVERFLOW_SHAPE_ID = "__other__";
const OVERFLOW_DATALOG = "<other queries>";

type TrafficRow = {
  bucket: number;
  graph: string;
  client: string;
  operation: string;
  outcome: string;
  count: number;
  facts: number;
  hist: string;
};

type QueryRow = {
  bucket: number;
  graph: string;
  shape_id: string;
  datalog: string;
  example: string;
  clients: string;
  calls: number;
  errors: number;
  total_ms: number;
  total_rows: number;
  total_tuples: number;
  hist: string;
};

type MutableTrafficDelta = {
  tier: number;
  bucket: number;
  graph: string;
  client: string;
  operation: string;
  outcome: ObservabilityOutcome;
  count: number;
  facts: number;
  hist: number[];
};

type MutableQueryDelta = {
  tier: number;
  bucket: number;
  id: string;
  graph: string;
  datalog: string;
  example: string;
  clients: string[];
  calls: number;
  errors: number;
  totalMs: number;
  rows: number;
  tuples: number;
  hist: number[];
};

function parseClientsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function mergeClients(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set(existing);
  for (const client of incoming) {
    if (seen.size >= MAX_CLIENTS_PER_SHAPE) break;
    seen.add(client);
  }
  return [...seen];
}

function allowGraph(graph: string, allowed: readonly string[] | "*", denied?: readonly string[]): boolean {
  if (denied !== undefined && denied.includes(graph)) return false;
  return allowed === "*" || allowed.includes(graph);
}

const TELEMETRY_MIGRATIONS: DurableMigrations = [
  {
    name: "0001_telemetry_cells",
    up: `
      CREATE TABLE IF NOT EXISTS traffic_cells (
        tier INTEGER NOT NULL,
        bucket INTEGER NOT NULL,
        graph TEXT NOT NULL,
        client TEXT NOT NULL,
        operation TEXT NOT NULL,
        outcome TEXT NOT NULL,
        count INTEGER NOT NULL,
        facts INTEGER NOT NULL,
        hist TEXT NOT NULL,
        PRIMARY KEY (tier, bucket, graph, client, operation, outcome)
      );
      DROP INDEX IF EXISTS traffic_cells_tier_bucket;
      CREATE TABLE IF NOT EXISTS query_cells (
        tier INTEGER NOT NULL,
        bucket INTEGER NOT NULL,
        graph TEXT NOT NULL,
        shape_id TEXT NOT NULL,
        datalog TEXT NOT NULL,
        example TEXT NOT NULL,
        clients TEXT NOT NULL,
        calls INTEGER NOT NULL,
        errors INTEGER NOT NULL,
        total_ms REAL NOT NULL,
        total_rows INTEGER NOT NULL,
        total_tuples INTEGER NOT NULL,
        hist TEXT NOT NULL,
        PRIMARY KEY (tier, bucket, graph, shape_id)
      );
      DROP INDEX IF EXISTS query_cells_tier_bucket;
    `,
    down: "DROP TABLE IF EXISTS query_cells; DROP TABLE IF EXISTS traffic_cells;",
  },
];

export class TelemetryDO extends DurableObject<StorageEnv> implements TelemetryRpc {
  private readonly sql: SqlStorage;
  private readonly scheduler: DurabilityScheduler;
  private readonly alarms: DurabilityAlarms<"persist" | "prune">;
  private readonly pendingTraffic = new Map<string, MutableTrafficDelta>();
  private readonly pendingQueries = new Map<string, MutableQueryDelta>();
  private persistScheduled = false;
  private pruneScheduled = false;

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Both PRIMARY KEYs already lead with (tier, bucket), so range scans by tier & bucket use the
    // PK directly with zero secondary-index write amplification.
    migrate(ctx.storage, TELEMETRY_MIGRATIONS);
    this.scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmMinDelayMs: 1_000,
    });
    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "telemetry",
      handlers: {
        persist: async () => this.runPersist(),
        prune: async () => this.runPrune(),
      },
    });
  }

  async ingest(batch: TelemetryBatch): Promise<void> {
    if (batch.traffic.length === 0 && batch.queries.length === 0) return;
    for (const delta of batch.traffic) {
      if (delta.count <= 0) continue;
      this.stageTraffic(FINE_TIER, bucketFloor(delta.at, FINE_TIER * 1_000), delta);
      this.stageTraffic(COARSE_TIER, bucketFloor(delta.at, COARSE_TIER * 1_000), delta);
    }
    for (const delta of batch.queries) {
      if (delta.calls <= 0) continue;
      this.stageQuery(FINE_TIER, bucketFloor(delta.at, FINE_TIER * 1_000), delta);
      this.stageQuery(COARSE_TIER, bucketFloor(delta.at, COARSE_TIER * 1_000), delta);
    }
    if (this.pendingTraffic.size + this.pendingQueries.size >= MAX_PENDING_CELLS) {
      this.flushPending();
    }
    // Delegate alarm lifecycle to DurabilityAlarms (specs/telemetry-running-alarm.spock):
    // set scheduled flags only after awaiting alarm registration so transient errors never strand
    // pending deltas (specs/telemetry-alarm-flag-on-failure.spock).
    if (this.hasPending() && !this.persistScheduled) {
      await this.alarms.persist(Date.now() + PERSIST_EVERY_MS);
      this.persistScheduled = true;
    } else if (!this.pruneScheduled) {
      await this.alarms.prune(Date.now() + PRUNE_EVERY_MS);
      this.pruneScheduled = true;
    }
  }

  async queryTraffic(input: Readonly<{
    range: ObservabilityRange;
    by: ObservabilityDimension | null;
    filters: ObservabilityFilters;
    allowedGraphs: readonly string[] | "*";
    deniedGraphs?: readonly string[];
    now?: number;
  }>): Promise<TrafficResponse> {
    const now = input.now ?? Date.now();
    const { from, to } = timeWindow(input.range, now);
    const tier = OBSERVABILITY_RANGES[input.range].tierSec;
    const rows = this.sql.exec<TrafficRow>(
      "SELECT bucket, graph, client, operation, outcome, count, facts, hist FROM traffic_cells WHERE tier = ? AND bucket >= ? AND bucket < ?",
      tier, from, to,
    ).toArray();

    const cells: TrafficCellDelta[] = [];
    for (const row of rows) {
      if (!allowGraph(row.graph, input.allowedGraphs, input.deniedGraphs)) continue;
      if (!isObservabilityOutcome(row.outcome)) continue;
      cells.push({
        at: row.bucket,
        graph: row.graph,
        client: row.client,
        operation: row.operation,
        outcome: row.outcome,
        count: row.count,
        facts: row.facts,
        hist: parseHistogramJson(row.hist),
      });
    }
    for (const pending of this.pendingTraffic.values()) {
      if (pending.tier !== tier || pending.bucket < from || pending.bucket >= to) continue;
      if (!allowGraph(pending.graph, input.allowedGraphs, input.deniedGraphs)) continue;
      cells.push({
        at: pending.bucket,
        graph: pending.graph,
        client: pending.client,
        operation: pending.operation,
        outcome: pending.outcome,
        count: pending.count,
        facts: pending.facts,
        hist: [...pending.hist],
      });
    }
    return aggregateTraffic(cells, input.range, input.by, input.filters, now);
  }

  async queryQueries(input: Readonly<{
    range: ObservabilityRange;
    filters: ObservabilityFilters;
    allowedGraphs: readonly string[] | "*";
    deniedGraphs?: readonly string[];
    now?: number;
  }>): Promise<QueryStatsResponse> {
    const now = input.now ?? Date.now();
    const { from, to } = timeWindow(input.range, now);
    const tier = OBSERVABILITY_RANGES[input.range].tierSec;
    const rows = this.sql.exec<QueryRow>(
      "SELECT bucket, graph, shape_id, datalog, example, clients, calls, errors, total_ms, total_rows, total_tuples, hist FROM query_cells WHERE tier = ? AND bucket >= ? AND bucket < ?",
      tier, from, to,
    ).toArray();

    const cells: QueryShapeDelta[] = [];
    for (const row of rows) {
      if (!allowGraph(row.graph, input.allowedGraphs, input.deniedGraphs)) continue;
      cells.push({
        at: row.bucket,
        id: row.shape_id,
        graph: row.graph,
        datalog: row.datalog,
        example: row.example,
        clients: parseClientsJson(row.clients),
        calls: row.calls,
        errors: row.errors,
        totalMs: row.total_ms,
        rows: row.total_rows,
        tuples: row.total_tuples,
        hist: parseHistogramJson(row.hist),
      });
    }
    for (const pending of this.pendingQueries.values()) {
      if (pending.tier !== tier || pending.bucket < from || pending.bucket >= to) continue;
      if (!allowGraph(pending.graph, input.allowedGraphs, input.deniedGraphs)) continue;
      cells.push({
        at: pending.bucket,
        id: pending.id,
        graph: pending.graph,
        datalog: pending.datalog,
        example: pending.example,
        clients: [...pending.clients],
        calls: pending.calls,
        errors: pending.errors,
        totalMs: pending.totalMs,
        rows: pending.rows,
        tuples: pending.tuples,
        hist: [...pending.hist],
      });
    }
    return aggregateQueryStats(cells, input.range, input.filters, now);
  }

  override alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.scheduler.alarm(info);
  }

  /** Immediately flushes staged deltas and prunes expired buckets through DurabilityAlarms. */
  async flush(): Promise<void> {
    const now = Date.now();
    this.persistScheduled = true;
    this.pruneScheduled = true;
    await this.alarms.persist(now);
    await this.alarms.prune(now);
    await this.scheduler.alarm();
  }

  private async runPersist(): Promise<void> {
    this.persistScheduled = false;
    if (this.hasPending()) this.flushPending();
    if (this.hasPending()) {
      await this.alarms.persist(Date.now() + PERSIST_EVERY_MS);
      this.persistScheduled = true;
    }
    if (!this.pruneScheduled && this.hasStoredRows()) {
      await this.alarms.prune(Date.now() + PRUNE_EVERY_MS);
      this.pruneScheduled = true;
    }
  }

  private async runPrune(): Promise<void> {
    this.pruneScheduled = false;
    const now = Date.now();
    const fineCutoff = now - FINE_RETENTION_MS;
    const coarseCutoff = now - COARSE_RETENTION_MS;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM traffic_cells WHERE (tier = ? AND bucket < ?) OR (tier = ? AND bucket < ?)", FINE_TIER, fineCutoff, COARSE_TIER, coarseCutoff);
      this.sql.exec("DELETE FROM query_cells WHERE (tier = ? AND bucket < ?) OR (tier = ? AND bucket < ?)", FINE_TIER, fineCutoff, COARSE_TIER, coarseCutoff);
    });
    if (this.hasStoredRows()) {
      await this.alarms.prune(Date.now() + PRUNE_EVERY_MS);
      this.pruneScheduled = true;
    }
  }

  private hasStoredRows(): boolean {
    const hasTraffic = this.sql.exec<{ n: number }>("SELECT 1 AS n FROM traffic_cells LIMIT 1").toArray().length > 0;
    return hasTraffic || this.sql.exec<{ n: number }>("SELECT 1 AS n FROM query_cells LIMIT 1").toArray().length > 0;
  }

  private hasPending(): boolean {
    return this.pendingTraffic.size > 0 || this.pendingQueries.size > 0;
  }

  private stageTraffic(tier: number, bucket: number, delta: TrafficCellDelta): void {
    const key = `${tier}\0${bucket}\0${delta.graph}\0${delta.client}\0${delta.operation}\0${delta.outcome}`;
    const existing = this.pendingTraffic.get(key);
    if (existing === undefined) {
      const hist = emptyLatencyHist();
      addLatencyHist(hist, delta.hist);
      this.pendingTraffic.set(key, {
        tier,
        bucket,
        graph: delta.graph,
        client: delta.client,
        operation: delta.operation,
        outcome: delta.outcome,
        count: delta.count,
        facts: delta.facts,
        hist,
      });
      return;
    }
    existing.count += delta.count;
    existing.facts += delta.facts;
    addLatencyHist(existing.hist, delta.hist);
  }

  private stageQuery(tier: number, bucket: number, delta: QueryShapeDelta): void {
    let shapeId = delta.id;
    let datalog = delta.datalog;
    let example = delta.example;
    let key = `${tier}\0${bucket}\0${delta.graph}\0${shapeId}`;
    let existing = this.pendingQueries.get(key);
    if (existing === undefined && shapeId !== OVERFLOW_SHAPE_ID) {
      const inSql = this.sql.exec<{ shape_id: string }>(
        "SELECT shape_id FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ?",
        tier, bucket, delta.graph,
      ).toArray();
      const distinct = new Set<string>(inSql.map((r) => r.shape_id));
      for (const p of this.pendingQueries.values()) {
        if (p.tier === tier && p.bucket === bucket && p.graph === delta.graph) distinct.add(p.id);
      }
      distinct.delete(OVERFLOW_SHAPE_ID);
      if (!distinct.has(shapeId) && distinct.size >= MAX_SHAPES_PER_GRAPH_BUCKET) {
        shapeId = OVERFLOW_SHAPE_ID;
        datalog = OVERFLOW_DATALOG;
        example = OVERFLOW_DATALOG;
        key = `${tier}\0${bucket}\0${delta.graph}\0${shapeId}`;
        existing = this.pendingQueries.get(key);
      }
    }
    if (existing === undefined) {
      const hist = emptyLatencyHist();
      addLatencyHist(hist, delta.hist);
      this.pendingQueries.set(key, {
        tier,
        bucket,
        id: shapeId,
        graph: delta.graph,
        datalog,
        example,
        clients: mergeClients([], delta.clients),
        calls: delta.calls,
        errors: delta.errors,
        totalMs: delta.totalMs,
        rows: delta.rows,
        tuples: delta.tuples,
        hist,
      });
      return;
    }
    existing.clients = mergeClients(existing.clients, delta.clients);
    existing.calls += delta.calls;
    existing.errors += delta.errors;
    existing.totalMs += delta.totalMs;
    existing.rows += delta.rows;
    existing.tuples += delta.tuples;
    addLatencyHist(existing.hist, delta.hist);
  }

  private flushPending(): void {
    if (!this.hasPending()) return;
    const traffic = [...this.pendingTraffic.values()];
    const queries = [...this.pendingQueries.values()];
    this.ctx.storage.transactionSync(() => {
      for (const delta of traffic) this.upsertTraffic(delta);
      for (const delta of queries) this.upsertQuery(delta);
    });
    this.pendingTraffic.clear();
    this.pendingQueries.clear();
  }

  private upsertTraffic(delta: MutableTrafficDelta): void {
    const existing = this.sql.exec<{ count: number; facts: number; hist: string }>(
      "SELECT count, facts, hist FROM traffic_cells WHERE tier = ? AND bucket = ? AND graph = ? AND client = ? AND operation = ? AND outcome = ?",
      delta.tier, delta.bucket, delta.graph, delta.client, delta.operation, delta.outcome,
    ).toArray()[0];

    if (existing === undefined) {
      this.sql.exec(
        "INSERT INTO traffic_cells (tier, bucket, graph, client, operation, outcome, count, facts, hist) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        delta.tier, delta.bucket, delta.graph, delta.client, delta.operation, delta.outcome, delta.count, delta.facts, JSON.stringify(delta.hist),
      );
      return;
    }

    const mergedHist = parseHistogramJson(existing.hist);
    addLatencyHist(mergedHist, delta.hist);
    this.sql.exec(
      "UPDATE traffic_cells SET count = ?, facts = ?, hist = ? WHERE tier = ? AND bucket = ? AND graph = ? AND client = ? AND operation = ? AND outcome = ?",
      existing.count + delta.count, existing.facts + delta.facts, JSON.stringify(mergedHist),
      delta.tier, delta.bucket, delta.graph, delta.client, delta.operation, delta.outcome,
    );
  }

  private upsertQuery(delta: MutableQueryDelta): void {
    let shapeId = delta.id;
    let datalog = delta.datalog;
    let example = delta.example;

    let existing = this.sql.exec<{ clients: string; calls: number; errors: number; total_ms: number; total_rows: number; total_tuples: number; hist: string }>(
      "SELECT clients, calls, errors, total_ms, total_rows, total_tuples, hist FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ? AND shape_id = ?",
      delta.tier, delta.bucket, delta.graph, shapeId,
    ).toArray()[0];

    if (existing === undefined && shapeId !== OVERFLOW_SHAPE_ID) {
      const distinctCount = this.sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ?",
        delta.tier, delta.bucket, delta.graph,
      ).one().n;
      if (distinctCount >= MAX_SHAPES_PER_GRAPH_BUCKET) {
        shapeId = OVERFLOW_SHAPE_ID;
        datalog = OVERFLOW_DATALOG;
        example = OVERFLOW_DATALOG;
        existing = this.sql.exec<{ clients: string; calls: number; errors: number; total_ms: number; total_tuples: number; total_rows: number; hist: string }>(
          "SELECT clients, calls, errors, total_ms, total_rows, total_tuples, hist FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ? AND shape_id = ?",
          delta.tier, delta.bucket, delta.graph, shapeId,
        ).toArray()[0];
      }
    }

    if (existing === undefined) {
      this.sql.exec(
        "INSERT INTO query_cells (tier, bucket, graph, shape_id, datalog, example, clients, calls, errors, total_ms, total_rows, total_tuples, hist) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        delta.tier, delta.bucket, delta.graph, shapeId, datalog, example, JSON.stringify(mergeClients([], delta.clients)),
        delta.calls, delta.errors, delta.totalMs, delta.rows, delta.tuples, JSON.stringify(delta.hist),
      );
      return;
    }

    const mergedHist = parseHistogramJson(existing.hist);
    addLatencyHist(mergedHist, delta.hist);
    const mergedClients = mergeClients(parseClientsJson(existing.clients), delta.clients);
    this.sql.exec(
      "UPDATE query_cells SET clients = ?, calls = ?, errors = ?, total_ms = ?, total_rows = ?, total_tuples = ?, hist = ? WHERE tier = ? AND bucket = ? AND graph = ? AND shape_id = ?",
      JSON.stringify(mergedClients), existing.calls + delta.calls, existing.errors + delta.errors,
      existing.total_ms + delta.totalMs, existing.total_rows + delta.rows, existing.total_tuples + delta.tuples,
      JSON.stringify(mergedHist), delta.tier, delta.bucket, delta.graph, shapeId,
    );
  }
}
