// Instance-wide telemetry Durable Object: stores dual-tier (15 s fine, 5 m coarse) traffic
// rollups and fingerprinted query statistics in SQLite, pruned automatically via alarm.
//
// Worker isolates aggregate calls locally in memory and flush compact batches in waitUntil, so
// telemetry never adds latency to the write or query path.

import { DurableObject } from "cloudflare:workers";
import {
  addLatencyHist, aggregateQueryStats, aggregateTraffic, bucketFloor, COARSE_RETENTION_MS,
  FINE_RETENTION_MS, isObservabilityOutcome, OBSERVABILITY_RANGES, parseHistogramJson, timeWindow,
  type ObservabilityDimension, type ObservabilityFilters, type ObservabilityRange,
  type QueryShapeDelta, type QueryStatsResponse, type TelemetryBatch, type TrafficCellDelta,
  type TrafficResponse,
} from "../telemetry/model.js";
import type { StorageEnv, TelemetryRpc } from "../storage/environment.js";

const FINE_TIER = 15;
const COARSE_TIER = 300;
const PRUNE_EVERY_MS = 15 * 60_000;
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

function allowGraph(graph: string, allowed: readonly string[] | "*"): boolean {
  return allowed === "*" || allowed.includes(graph);
}

export class TelemetryDO extends DurableObject<StorageEnv> implements TelemetryRpc {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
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
      CREATE INDEX IF NOT EXISTS traffic_cells_tier_bucket ON traffic_cells (tier, bucket);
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
      CREATE INDEX IF NOT EXISTS query_cells_tier_bucket ON query_cells (tier, bucket);
    `);
  }

  async ingest(batch: TelemetryBatch): Promise<void> {
    if (batch.traffic.length === 0 && batch.queries.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      for (const delta of batch.traffic) {
        if (delta.count <= 0) continue;
        this.upsertTraffic(FINE_TIER, bucketFloor(delta.at, FINE_TIER * 1_000), delta);
        this.upsertTraffic(COARSE_TIER, bucketFloor(delta.at, COARSE_TIER * 1_000), delta);
      }
      for (const delta of batch.queries) {
        if (delta.calls <= 0) continue;
        this.upsertQuery(FINE_TIER, bucketFloor(delta.at, FINE_TIER * 1_000), delta);
        this.upsertQuery(COARSE_TIER, bucketFloor(delta.at, COARSE_TIER * 1_000), delta);
      }
    });
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null) {
      await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY_MS);
    }
  }

  async queryTraffic(input: Readonly<{
    range: ObservabilityRange;
    by: ObservabilityDimension | null;
    filters: ObservabilityFilters;
    allowedGraphs: readonly string[] | "*";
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
      if (!allowGraph(row.graph, input.allowedGraphs)) continue;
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
    return aggregateTraffic(cells, input.range, input.by, input.filters, now);
  }

  async queryQueries(input: Readonly<{
    range: ObservabilityRange;
    filters: ObservabilityFilters;
    allowedGraphs: readonly string[] | "*";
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
      if (!allowGraph(row.graph, input.allowedGraphs)) continue;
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
    return aggregateQueryStats(cells, input.range, input.filters, now);
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const fineCutoff = now - FINE_RETENTION_MS;
    const coarseCutoff = now - COARSE_RETENTION_MS;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM traffic_cells WHERE (tier = ? AND bucket < ?) OR (tier = ? AND bucket < ?)", FINE_TIER, fineCutoff, COARSE_TIER, coarseCutoff);
      this.sql.exec("DELETE FROM query_cells WHERE (tier = ? AND bucket < ?) OR (tier = ? AND bucket < ?)", FINE_TIER, fineCutoff, COARSE_TIER, coarseCutoff);
    });
    const remainingTraffic = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM traffic_cells LIMIT 1").one().n;
    const remainingQueries = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM query_cells LIMIT 1").one().n;
    if (remainingTraffic > 0 || remainingQueries > 0) {
      await this.ctx.storage.setAlarm(now + PRUNE_EVERY_MS);
    }
  }

  private upsertTraffic(tier: number, bucket: number, delta: TrafficCellDelta): void {
    const existing = this.sql.exec<{ count: number; facts: number; hist: string }>(
      "SELECT count, facts, hist FROM traffic_cells WHERE tier = ? AND bucket = ? AND graph = ? AND client = ? AND operation = ? AND outcome = ?",
      tier, bucket, delta.graph, delta.client, delta.operation, delta.outcome,
    ).toArray()[0];

    if (existing === undefined) {
      this.sql.exec(
        "INSERT INTO traffic_cells (tier, bucket, graph, client, operation, outcome, count, facts, hist) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        tier, bucket, delta.graph, delta.client, delta.operation, delta.outcome, delta.count, delta.facts, JSON.stringify(delta.hist),
      );
      return;
    }

    const mergedHist = parseHistogramJson(existing.hist);
    addLatencyHist(mergedHist, delta.hist);
    this.sql.exec(
      "UPDATE traffic_cells SET count = ?, facts = ?, hist = ? WHERE tier = ? AND bucket = ? AND graph = ? AND client = ? AND operation = ? AND outcome = ?",
      existing.count + delta.count, existing.facts + delta.facts, JSON.stringify(mergedHist),
      tier, bucket, delta.graph, delta.client, delta.operation, delta.outcome,
    );
  }

  private upsertQuery(tier: number, bucket: number, delta: QueryShapeDelta): void {
    let shapeId = delta.id;
    let datalog = delta.datalog;
    let example = delta.example;

    let existing = this.sql.exec<{ clients: string; calls: number; errors: number; total_ms: number; total_rows: number; total_tuples: number; hist: string }>(
      "SELECT clients, calls, errors, total_ms, total_rows, total_tuples, hist FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ? AND shape_id = ?",
      tier, bucket, delta.graph, shapeId,
    ).toArray()[0];

    if (existing === undefined && shapeId !== OVERFLOW_SHAPE_ID) {
      const distinctCount = this.sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ?",
        tier, bucket, delta.graph,
      ).one().n;
      if (distinctCount >= MAX_SHAPES_PER_GRAPH_BUCKET) {
        shapeId = OVERFLOW_SHAPE_ID;
        datalog = OVERFLOW_DATALOG;
        example = OVERFLOW_DATALOG;
        existing = this.sql.exec<{ clients: string; calls: number; errors: number; total_ms: number; total_rows: number; total_tuples: number; hist: string }>(
          "SELECT clients, calls, errors, total_ms, total_rows, total_tuples, hist FROM query_cells WHERE tier = ? AND bucket = ? AND graph = ? AND shape_id = ?",
          tier, bucket, delta.graph, shapeId,
        ).toArray()[0];
      }
    }

    if (existing === undefined) {
      this.sql.exec(
        "INSERT INTO query_cells (tier, bucket, graph, shape_id, datalog, example, clients, calls, errors, total_ms, total_rows, total_tuples, hist) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        tier, bucket, delta.graph, shapeId, datalog, example, JSON.stringify(mergeClients([], delta.clients)),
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
      JSON.stringify(mergedHist), tier, bucket, delta.graph, shapeId,
    );
  }
}
