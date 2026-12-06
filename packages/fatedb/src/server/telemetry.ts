// Isolate-local, non-blocking telemetry recorder. Aggregates calls in memory over 15 s buckets
// and ships compact batches to TelemetryDO in ctx.waitUntil() so telemetry never adds latency to
// reads or writes and never fails a caller if TelemetryDO is unavailable.

import { fingerprintDatalog } from "../datalog/fingerprint.js";
import type { ReadFailure, WriteFailure } from "../domain/failure.js";
import {
  bucketFloor, emptyLatencyHist, observeLatency, type ObservabilityOutcome, type QueryShapeDelta,
  type TelemetryBatch, type TrafficCellDelta,
} from "../telemetry/model.js";
import { telemetryStub, type StorageEnv } from "../storage/environment.js";
import { GraphError } from "../storage/operations.js";
import { GraphAuthorizationError } from "./authorization.js";

const FINE_BUCKET_MS = 15_000;
const FLUSH_INTERVAL_MS = 15_000;
const FLUSH_EVENT_THRESHOLD = 2_000;
const MAX_BUFFERED_CELLS = 2_000;

type BufferedTraffic = {
  at: number;
  graph: string;
  client: string;
  operation: string;
  outcome: ObservabilityOutcome;
  count: number;
  facts: number;
  hist: number[];
};

type BufferedQuery = {
  at: number;
  id: string;
  graph: string;
  datalog: string;
  example: string;
  clients: Set<string>;
  calls: number;
  errors: number;
  totalMs: number;
  rows: number;
  tuples: number;
  hist: number[];
};

export type RecordedCall = Readonly<{
  graph: string;
  client: string;
  operation: "query" | "transact" | "getSchema" | "entity" | "execute";
  outcome: ObservabilityOutcome;
  durationMs: number;
  facts?: number;
  query?: Readonly<{ source: string; rows: number; tuples: number }>;
}>;

const trafficBuffer = new Map<string, BufferedTraffic>();
const queryBuffer = new Map<string, BufferedQuery>();
let bufferedEvents = 0;
let lastFlushAt = 0;
let flushInFlight: Promise<void> | null = null;

/** Maps a domain Result Failure to an observability outcome. */
export function outcomeOfFailure(failure: ReadFailure | WriteFailure): ObservabilityOutcome {
  switch (failure.kind) {
    case "invalid": return "invalid";
    case "too-large": return "invalid";
    case "denied": return "denied";
    case "unavailable": return "unavailable";
    case "conflict": return "failed";
  }
}

/** Maps a thrown server/storage error to an observability outcome. */
export function outcomeOfError(error: unknown): ObservabilityOutcome {
  if (error instanceof GraphAuthorizationError) return "denied";
  if (error instanceof RangeError) return "invalid";
  if (error instanceof GraphError) {
    if (error.status === 400 || error.status === 422) return "invalid";
    if (error.status === 401 || error.status === 403) return "denied";
    if (error.status === 408 || error.status === 413 || error.status === 429 || error.status === 503 || error.status === 504) return "unavailable";
    return "failed";
  }
  return "failed";
}

/**
 * Records a completed operation into the isolate buffer and schedules a background flush when due.
 * Best-effort: never throws and never awaits storage on the caller's critical path.
 */
export function recordCall(
  env: StorageEnv,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  call: RecordedCall,
): void {
  const durationMs = Number.isFinite(call.durationMs) && call.durationMs >= 0 ? call.durationMs : 0;
  const fp = call.query === undefined ? null : fingerprintDatalog(call.query.source);
  if (env.ANALYTICS !== undefined) {
    try {
      env.ANALYTICS.writeDataPoint({
        indexes: [call.graph],
        blobs: [call.graph, call.client, call.operation, call.outcome, fp?.id ?? ""],
        doubles: [durationMs, call.facts ?? 0, call.query?.rows ?? 0, call.query?.tuples ?? 0, call.outcome === "ok" ? 0 : 1],
      });
    } catch {
      // Best-effort platform analytics sink: never fail the caller.
    }
  }
  if (env.TELEMETRY === undefined || env.TELEMETRY_MODE === "analytics") return;
  const now = Date.now();
  const bucket = bucketFloor(now, FINE_BUCKET_MS);

  const tKey = `${bucket}\0${call.graph}\0${call.client}\0${call.operation}\0${call.outcome}`;
  let tCell = trafficBuffer.get(tKey);
  if (tCell === undefined) {
    if (trafficBuffer.size < MAX_BUFFERED_CELLS) {
      tCell = {
        at: bucket,
        graph: call.graph,
        client: call.client,
        operation: call.operation,
        outcome: call.outcome,
        count: 0,
        facts: 0,
        hist: emptyLatencyHist(),
      };
      trafficBuffer.set(tKey, tCell);
    }
  }
  if (tCell !== undefined) {
    tCell.count += 1;
    tCell.facts += call.facts ?? 0;
    observeLatency(tCell.hist, durationMs);
  }

  if (call.query !== undefined) {
    if (fp !== null) {
      const qKey = `${bucket}\0${call.graph}\0${fp.id}`;
      let qCell = queryBuffer.get(qKey);
      if (qCell === undefined && queryBuffer.size < MAX_BUFFERED_CELLS) {
        qCell = {
          at: bucket,
          id: fp.id,
          graph: call.graph,
          datalog: fp.datalog,
          example: fp.example,
          clients: new Set<string>(),
          calls: 0,
          errors: 0,
          totalMs: 0,
          rows: 0,
          tuples: 0,
          hist: emptyLatencyHist(),
        };
        queryBuffer.set(qKey, qCell);
      }
      if (qCell !== undefined) {
        if (qCell.clients.size < 16) qCell.clients.add(call.client);
        qCell.calls += 1;
        if (call.outcome !== "ok") qCell.errors += 1;
        qCell.totalMs += durationMs;
        qCell.rows += call.query.rows;
        qCell.tuples += call.query.tuples;
        observeLatency(qCell.hist, durationMs);
      }
    }
  }

  bufferedEvents += 1;
  if (ctx !== undefined && flushInFlight === null && (bufferedEvents >= FLUSH_EVENT_THRESHOLD || now - lastFlushAt >= FLUSH_INTERVAL_MS)) {
    ctx.waitUntil(flushTelemetry(env));
  }
}

function drainBatch(): TelemetryBatch | null {
  if (trafficBuffer.size === 0 && queryBuffer.size === 0) return null;
  const traffic: TrafficCellDelta[] = [];
  for (const cell of trafficBuffer.values()) {
    traffic.push({
      at: cell.at,
      graph: cell.graph,
      client: cell.client,
      operation: cell.operation,
      outcome: cell.outcome,
      count: cell.count,
      facts: cell.facts,
      hist: cell.hist,
    });
  }
  const queries: QueryShapeDelta[] = [];
  for (const cell of queryBuffer.values()) {
    queries.push({
      at: cell.at,
      id: cell.id,
      graph: cell.graph,
      datalog: cell.datalog,
      example: cell.example,
      clients: [...cell.clients],
      calls: cell.calls,
      errors: cell.errors,
      totalMs: cell.totalMs,
      rows: cell.rows,
      tuples: cell.tuples,
      hist: cell.hist,
    });
  }
  trafficBuffer.clear();
  queryBuffer.clear();
  bufferedEvents = 0;
  return { traffic, queries };
}

/** Flushes any isolate-buffered telemetry to TelemetryDO. Safe to call concurrently; never throws. */
export async function flushTelemetry(env: StorageEnv): Promise<void> {
  const stub = telemetryStub(env);
  if (stub === null) {
    trafficBuffer.clear();
    queryBuffer.clear();
    bufferedEvents = 0;
    return;
  }
  // Serialize concurrent callers with a while-loop so multiple waiters cannot overlap RPCs
  // once the prior flush settles (specs/telemetry-flush-reentrancy.spock).
  while (flushInFlight !== null) {
    await flushInFlight;
  }
  const batch = drainBatch();
  if (batch === null) return;
  lastFlushAt = Date.now();
  const run = stub.ingest(batch).catch((error: unknown) => {
    console.error(JSON.stringify({ event: "telemetry.flush_failed", error: error instanceof Error ? error.message : String(error) }));
  }).finally(() => {
    if (flushInFlight === run) flushInFlight = null;
  });
  flushInFlight = run;
  await run;
}
