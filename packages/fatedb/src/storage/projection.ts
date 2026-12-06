// ProjectionDO: durable watermark-driven change delivery, retries, dead-letter queue,
// start/stop, replay, backfill, and built-in R2 JSON export (RFD0016).
//
// Invariants modeled in specs/projection-delivery.spock and specs/projection-backfill.spock:
//   - Incremental changes are read from each partition's durable log (R2 log chunks + SQLite rows),
//     gated by `manifest.watermark`, so full shard compaction never hides retractions.
//   - Partition cursors track both `last_seq` and `last_chunk_key` so archiving SQLite rows into
//     an R2 chunk mid-consumption never skips rows inside that chunk.
//   - New pending batches and advanced partition cursors commit in one SQLite `transactionSync`
//     before calling the sink, so restarts never lose entities.
//   - Built-in R2 export reads each entity's active facts from the latest published manifest,
//     preventing delayed retries or backfills from clobbering newer writes, and writes `{ id, ...,
//     facts: [] }` as a tombstone when all facts are retracted.

import { DurableObject } from "cloudflare:workers";
import { DurabilityAlarms, DurabilityScheduler } from "durability";
import type { BuiltinClause, DatalogQuery, FactClause, Term } from "../datalog/ast.js";
import { evaluateDatalog } from "../datalog/evaluator.js";
import { parseDatalogQuery } from "../datalog/parser.js";
import type { FactDraft, NonEmptyReadonlyArray } from "../domain/fact.js";
import type { FactValue } from "../domain/fact-value.js";
import { parseUri } from "../domain/identifiers.js";
import {
  projectionEntityKey, projectionMatchesGraph, readProjectionsConfig,
  type ProjectionBackfillSince, type ProjectionBackfillStatus, type ProjectionDeadLetter, type ProjectionDelivery,
  type ProjectionDeliveryReason, type ProjectionDetail, type ProjectionEntityDocument, type ProjectionEvent,
  type ProjectionEventKind, type ProjectionPartitionCursor, type ProjectionPendingBatch, type ProjectionSink,
  type ProjectionState, type ProjectionStatus, type ResolvedProjectionConfig, type ResolvedProjectionR2Sink,
  type ResolvedProjectionSelector,
} from "../domain/projection.js";
import { compareCodeUnits } from "../domain/string-order.js";
import { SCHEMA } from "../domain/vocabulary.js";
import {
  partitionStub, segmentStore, traceSpock,
  type BackfillInput, type IdentityInput, type ProjectionRpc, type ReplayDeadLettersInput, type StorageEnv, type WakeInput,
} from "./environment.js";
import { canonicalValue, type IndexedFact, type StoredTx } from "./facts.js";
import { epochEndMs, epochOf, firstTsOf, wallEpoch, type Key } from "./keys.js";
import { readLogChunksAfter } from "./log.js";
import { readManifest, type Manifest } from "./manifest.js";
import { emptyReadMetrics, readHeader, type SegmentRef } from "./segment.js";
import { SegmentFactSource, type SourceMetrics } from "./source.js";

const ROWS_PER_PARTITION_TICK = 32;
const CHUNKS_PER_PARTITION_TICK = 4;
const DELIVERIES_PER_TICK = 4;
const BACKFILL_PAGE_LIMIT = 10_000;
const IDLE_ALARM_GAP_MS = 250;
const MAX_STORED_EVENTS = 200;
const SAMPLE_ENTITY_COUNT = 5;

type ProjectionMeta = {
  graph: string;
  name: string;
  status: ProjectionStatus;
  cursorWatermark: number;
  knownWatermark: number;
  knownPartitions: number;
  backfillStatus: ProjectionBackfillStatus;
  backfillWatermark: number;
  backfillCursor: string | null;
  backfillProcessed: number;
  backfillStartedAt: number | null;
  backfillFinishedAt: number | null;
  deliveredBatches: number;
  deliveredEntities: number;
  failedDeliveries: number;
  lastDeliveryAt: number | null;
  lastError: string | null;
};

type PartitionCursor = {
  partition: number;
  lastSeq: number;
  lastTs: number;
  lastOffset: number;
  lastChunkKey: string;
};

type PendingBatchRow = {
  delivery_id: string;
  watermark: number;
  reason: ProjectionDeliveryReason;
  entities: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
};

type DeadLetterRow = {
  delivery_id: string;
  watermark: number;
  reason: ProjectionDeliveryReason;
  entities: string;
  attempts: number;
  last_error: string;
  created_at: number;
  failed_at: number;
};

type EventRow = {
  id: number;
  at: number;
  kind: ProjectionEventKind;
  reason: ProjectionDeliveryReason | null;
  delivery_id: string | null;
  watermark: number | null;
  entity_count: number | null;
  sample_entities: string;
  duration_ms: number | null;
  attempt: number | null;
  detail: string | null;
};

type NewEvent = Readonly<{
  at?: number;
  kind: ProjectionEventKind;
  reason?: ProjectionDeliveryReason | null;
  deliveryId?: string | null;
  watermark?: number | null;
  entityCount?: number | null;
  sampleEntities?: readonly string[];
  durationMs?: number | null;
  attempt?: number | null;
  detail?: string | null;
}>;

export type { BackfillInput, IdentityInput, ReplayDeadLettersInput, WakeInput } from "./environment.js";

export class ProjectionDO extends DurableObject<StorageEnv> implements ProjectionRpc {
  private readonly sql = this.ctx.storage.sql;
  private meta: ProjectionMeta | null = null;
  private readonly cursors = new Map<number, PartitionCursor>();
  /**
   * Shared durability scheduler + named `tick` alarm (specs/projection-alarm.spock):
   * owns the physical alarm, handles running-alarm replacements natively, and reconciles
   * eviction fallbacks + 14-minute wall-time handoff.
   */
  private readonly scheduler: DurabilityScheduler;
  private readonly alarms: DurabilityAlarms<"tick">;
  /** Tracks whether a concurrent wake/start/backfill scheduled an immediate tick during the active run. */
  private runningAlarm: { woken: boolean } | null = null;
  /** Monotonic generation incremented when cursors are reset so an in-flight scan never overwrites them. */
  private generation = 0;
  /** Monotonic counter incremented on every backfill start so same-ms workerd restarts cannot collide (specs/projection-same-ms-backfill-guard.spock). */
  private backfillGen = 0;

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    this.scheduler = new DurabilityScheduler({
      context: this.ctx,
      alarmMinDelayMs: 1_000,
    });
    this.alarms = new DurabilityAlarms({
      scheduler: this.scheduler,
      channel: "projection",
      handlers: {
        tick: async () => this.runTick(),
      },
    });
    void ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS projection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      graph TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      cursor_watermark INTEGER NOT NULL,
      known_watermark INTEGER NOT NULL,
      known_partitions INTEGER NOT NULL,
      backfill_status TEXT NOT NULL,
      backfill_watermark INTEGER NOT NULL,
      backfill_cursor TEXT,
      backfill_processed INTEGER NOT NULL,
      backfill_started_at INTEGER,
      backfill_finished_at INTEGER,
      delivered_batches INTEGER NOT NULL,
      delivered_entities INTEGER NOT NULL,
      failed_deliveries INTEGER NOT NULL,
      last_delivery_at INTEGER,
      last_error TEXT
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS partition_cursors (
      partition INTEGER PRIMARY KEY,
      last_seq INTEGER NOT NULL,
      last_ts INTEGER NOT NULL,
      last_offset INTEGER NOT NULL,
      last_chunk_key TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pending_batches (
      delivery_id TEXT PRIMARY KEY,
      watermark INTEGER NOT NULL,
      reason TEXT NOT NULL,
      entities TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS dead_letters (
      delivery_id TEXT PRIMARY KEY,
      watermark INTEGER NOT NULL,
      reason TEXT NOT NULL,
      entities TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      last_error TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      failed_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS projection_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT,
      delivery_id TEXT,
      watermark INTEGER,
      entity_count INTEGER,
      sample_entities TEXT NOT NULL,
      duration_ms INTEGER,
      attempt INTEGER,
      detail TEXT
    )`);

    const row = this.sql.exec<{
      graph: string; name: string; status: ProjectionStatus; cursor_watermark: number;
      known_watermark: number; known_partitions: number; backfill_status: ProjectionBackfillStatus;
      backfill_watermark: number; backfill_cursor: string | null; backfill_processed: number;
      backfill_started_at: number | null; backfill_finished_at: number | null;
      delivered_batches: number; delivered_entities: number; failed_deliveries: number;
      last_delivery_at: number | null; last_error: string | null;
    }>("SELECT * FROM projection WHERE id = 1").toArray()[0];

    if (row !== undefined) {
      this.meta = {
        graph: row.graph,
        name: row.name,
        status: row.status,
        cursorWatermark: row.cursor_watermark,
        knownWatermark: row.known_watermark,
        knownPartitions: row.known_partitions,
        backfillStatus: row.backfill_status,
        backfillWatermark: row.backfill_watermark,
        backfillCursor: row.backfill_cursor,
        backfillProcessed: row.backfill_processed,
        backfillStartedAt: row.backfill_started_at,
        backfillFinishedAt: row.backfill_finished_at,
        deliveredBatches: row.delivered_batches,
        deliveredEntities: row.delivered_entities,
        failedDeliveries: row.failed_deliveries,
        lastDeliveryAt: row.last_delivery_at,
        lastError: row.last_error,
      };
    }

    for (const c of this.sql.exec<{ partition: number; last_seq: number; last_ts: number; last_offset: number; last_chunk_key: string }>(
      "SELECT partition, last_seq, last_ts, last_offset, last_chunk_key FROM partition_cursors",
    )) {
      this.cursors.set(c.partition, {
        partition: c.partition, lastSeq: c.last_seq, lastTs: c.last_ts, lastOffset: c.last_offset, lastChunkKey: c.last_chunk_key,
      });
    }
  }

  private configFor(graph: string, name: string): ResolvedProjectionConfig | null {
    const configs = readProjectionsConfig(this.env.PROJECTIONS_CONFIG);
    const found = configs.find((c) => c.name === name && projectionMatchesGraph(c, graph));
    return found ?? null;
  }

  private writeMeta(meta: ProjectionMeta): void {
    this.sql.exec(
      `INSERT INTO projection (
        id, graph, name, status, cursor_watermark, known_watermark, known_partitions,
        backfill_status, backfill_watermark, backfill_cursor, backfill_processed,
        backfill_started_at, backfill_finished_at,
        delivered_batches, delivered_entities, failed_deliveries, last_delivery_at, last_error
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        graph = excluded.graph,
        name = excluded.name,
        status = excluded.status,
        cursor_watermark = excluded.cursor_watermark,
        known_watermark = excluded.known_watermark,
        known_partitions = excluded.known_partitions,
        backfill_status = excluded.backfill_status,
        backfill_watermark = excluded.backfill_watermark,
        backfill_cursor = excluded.backfill_cursor,
        backfill_processed = excluded.backfill_processed,
        backfill_started_at = excluded.backfill_started_at,
        backfill_finished_at = excluded.backfill_finished_at,
        delivered_batches = excluded.delivered_batches,
        delivered_entities = excluded.delivered_entities,
        failed_deliveries = excluded.failed_deliveries,
        last_delivery_at = excluded.last_delivery_at,
        last_error = excluded.last_error`,
      meta.graph, meta.name, meta.status, meta.cursorWatermark, meta.knownWatermark, meta.knownPartitions,
      meta.backfillStatus, meta.backfillWatermark, meta.backfillCursor, meta.backfillProcessed,
      meta.backfillStartedAt, meta.backfillFinishedAt,
      meta.deliveredBatches, meta.deliveredEntities, meta.failedDeliveries, meta.lastDeliveryAt, meta.lastError,
    );
  }

  private storeMeta(meta: ProjectionMeta): ProjectionMeta {
    this.writeMeta(meta);
    this.meta = meta;
    return meta;
  }

  private recordEvent(event: NewEvent): void {
    const sample = event.sampleEntities === undefined ? [] : event.sampleEntities.slice(0, SAMPLE_ENTITY_COUNT);
    this.sql.exec(
      `INSERT INTO projection_events (at, kind, reason, delivery_id, watermark, entity_count, sample_entities, duration_ms, attempt, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.at ?? Date.now(),
      event.kind,
      event.reason ?? null,
      event.deliveryId ?? null,
      event.watermark ?? null,
      event.entityCount ?? null,
      JSON.stringify(sample),
      event.durationMs ?? null,
      event.attempt ?? null,
      event.detail ?? null,
    );
    this.sql.exec(
      "DELETE FROM projection_events WHERE id <= (SELECT id FROM projection_events ORDER BY id DESC LIMIT 1 OFFSET ?)",
      MAX_STORED_EVENTS - 1,
    );
  }

  private ensureMeta(graph: string, name: string): ProjectionMeta {
    if (this.meta !== null) {
      if (this.meta.graph !== graph || this.meta.name !== name) {
        throw new Error(`projection ${this.meta.graph}/${this.meta.name} was called as ${graph}/${name}`);
      }
      return this.meta;
    }
    const config = this.configFor(graph, name);
    const initial: ProjectionMeta = {
      graph,
      name,
      status: config?.autoStart === false ? "stopped" : "running",
      cursorWatermark: 0,
      knownWatermark: 0,
      knownPartitions: 0,
      backfillStatus: "idle",
      backfillWatermark: 0,
      backfillCursor: null,
      backfillProcessed: 0,
      backfillStartedAt: null,
      backfillFinishedAt: null,
      deliveredBatches: 0,
      deliveredEntities: 0,
      failedDeliveries: 0,
      lastDeliveryAt: null,
      lastError: null,
    };
    return this.storeMeta(initial);
  }

  private async ensureAlarmSoon(at = Date.now() + IDLE_ALARM_GAP_MS): Promise<void> {
    if (this.runningAlarm !== null) {
      this.runningAlarm.woken = true;
    }
    await this.alarms.tick(Math.max(at, Date.now() + IDLE_ALARM_GAP_MS));
  }

  /** Called by GraphRootDO after publishing a manifest. Idempotent and safe under retries. */
  async wake(input: WakeInput): Promise<void> {
    const meta = this.ensureMeta(input.graph, input.projection);
    const nextWatermark = Math.max(meta.knownWatermark, input.watermark);
    const nextPartitions = Math.max(meta.knownPartitions, input.partitions);
    if (nextWatermark !== meta.knownWatermark || nextPartitions !== meta.knownPartitions) {
      this.storeMeta({ ...meta, knownWatermark: nextWatermark, knownPartitions: nextPartitions });
    }
    if (this.requireMeta().status === "running") {
      await this.ensureAlarmSoon(Date.now());
    }
  }

  /** Starts or resumes the projection (including recovering from `error` state). */
  async start(input: IdentityInput): Promise<ProjectionState> {
    const meta = this.ensureMeta(input.graph, input.projection);
    const now = Date.now();
    const next: ProjectionMeta = { ...meta, status: "running", lastError: meta.status === "error" ? null : meta.lastError };
    this.ctx.storage.transactionSync(() => {
      this.writeMeta(next);
      if (meta.status === "error") {
        this.sql.exec("UPDATE pending_batches SET attempts = 0, next_attempt_at = ?", now);
      }
      if (meta.status !== "running") {
        this.recordEvent({ at: now, kind: "started", watermark: next.cursorWatermark });
      }
    });
    this.meta = next;
    await this.ensureAlarmSoon(now);
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "projection.control", { projection: input.projection, op: "start", status: next.status, generation: this.generation });
    }
    return this.status(input);
  }

  /** Durably pauses live scanning, backfill, and retries without discarding cursors or pending work. */
  async stop(input: IdentityInput): Promise<ProjectionState> {
    const meta = this.ensureMeta(input.graph, input.projection);
    if (meta.status !== "stopped") {
      const now = Date.now();
      const next: ProjectionMeta = { ...meta, status: "stopped" };
      this.ctx.storage.transactionSync(() => {
        this.writeMeta(next);
        this.recordEvent({ at: now, kind: "stopped", watermark: next.cursorWatermark });
      });
      this.meta = next;
    }
    await this.alarms.tick.cancel();
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "projection.control", { projection: input.projection, op: "stop", status: this.requireMeta().status, generation: this.generation });
    }
    return this.status(input);
  }

  /**
   * Starts a backfill:
   * - `since: "current"` (default): scans currently active entities in the published R2 index once
   *   (anchoring live partition cursors first if live tailing has not started yet).
   * - `since: 0`: rewinds partition cursors to 0 and replays the entire durable partition log.
   * - `since: <epochMs>`: rewinds partition cursors so every write & retraction with `ts >= since`
   *   is reprocessed from the durable partition log.
   */
  async backfill(input: BackfillInput): Promise<ProjectionState> {
    const meta = this.ensureMeta(input.graph, input.projection);
    const since = input.since ?? "current";
    if (since !== "current") {
      if (typeof since !== "number" || !Number.isFinite(since) || since < 0) {
        throw new RangeError("backfill since must be \"current\" or a non-negative timestamp in milliseconds");
      }
      return this.backfillFromLog(input, Math.floor(since));
    }

    const manifest = await readManifest(this.env, input.graph, true);
    const watermark = manifest?.watermark ?? meta.knownWatermark;
    const partitions = manifest?.partitions ?? meta.knownPartitions;
    const now = Date.now();

    // Anchor live cursors at backfill start only if live tailing has not started yet.
    const snapped: PartitionCursor[] = [];
    const shouldAnchor = meta.cursorWatermark === 0 && this.cursors.size === 0 && watermark > 0 && partitions > 0;
    if (shouldAnchor) {
      const heads = await Promise.all(
        Array.from({ length: partitions }, (_, p) =>
          partitionStub(this.env, input.graph, p).logHead({ watermark }).then((head) => ({
            partition: p,
            lastSeq: head.seq,
            lastTs: head.ts,
            lastOffset: head.offset,
            lastChunkKey: "",
          })),
        ),
      );
      snapped.push(...heads);
    }

    const latest = this.requireMeta();
    const stillAnchor = shouldAnchor && latest.cursorWatermark === 0 && this.cursors.size === 0;
    const next: ProjectionMeta = {
      ...latest,
      status: "running",
      cursorWatermark: stillAnchor ? watermark : latest.cursorWatermark,
      knownWatermark: Math.max(latest.knownWatermark, watermark),
      knownPartitions: Math.max(latest.knownPartitions, partitions),
      backfillStatus: watermark === 0 ? "completed" : "running",
      backfillWatermark: watermark,
      backfillCursor: null,
      backfillProcessed: 0,
      backfillStartedAt: now,
      backfillFinishedAt: watermark === 0 ? now : null,
      lastError: latest.status === "error" ? null : latest.lastError,
    };

    this.ctx.storage.transactionSync(() => {
      if (stillAnchor) {
        for (const c of snapped) {
          this.sql.exec(
            "INSERT INTO partition_cursors (partition, last_seq, last_ts, last_offset, last_chunk_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT (partition) DO UPDATE SET last_seq = excluded.last_seq, last_ts = excluded.last_ts, last_offset = excluded.last_offset, last_chunk_key = excluded.last_chunk_key",
            c.partition, c.lastSeq, c.lastTs, c.lastOffset, c.lastChunkKey,
          );
        }
      }
      if (latest.status === "error") {
        this.sql.exec("UPDATE pending_batches SET attempts = 0, next_attempt_at = ?", now);
      }
      this.writeMeta(next);
      this.recordEvent({ at: now, kind: "backfill_started", reason: "backfill", watermark, detail: "current state" });
    });
    this.backfillGen++;
    if (stillAnchor) {
      this.generation++;
      for (const c of snapped) this.cursors.set(c.partition, c);
    }
    this.meta = next;
    await this.ensureAlarmSoon(now);
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "projection.backfill", {
        projection: input.projection,
        mode: "current",
        status: next.backfillStatus,
        watermark: next.backfillWatermark,
        cursorWatermark: next.cursorWatermark,
        anchored: stillAnchor,
      });
    }
    return this.status(input);
  }

  private async backfillFromLog(input: IdentityInput, sinceMs: number): Promise<ProjectionState> {
    const manifest = await readManifest(this.env, input.graph, true);
    const meta = this.ensureMeta(input.graph, input.projection);
    const watermark = manifest?.watermark ?? meta.knownWatermark;
    const partitions = manifest?.partitions ?? meta.knownPartitions;
    const now = Date.now();
    // `sinceMs` is Unix epoch milliseconds (from Console / API). Convert to the 50ms epoch slot
    // (`wallEpoch`) and HLC `ts` (`firstTsOf`) so cursors compare in the exact same units as `tx.key.ts`.
    const sinceEpoch = sinceMs === 0 ? 0 : wallEpoch(sinceMs);
    const prevEpoch = sinceMs === 0 ? 0 : Math.max(0, sinceEpoch - 1);
    const sinceCursorTs = sinceEpoch === 0 ? 0 : firstTsOf(sinceEpoch) - 1;
    const newCursors: PartitionCursor[] = [];
    if (sinceMs > 0 && partitions > 0) {
      // Query strictly before `sinceEpoch` so rows inside the same 50ms epoch as `sinceMs`
      // (which may contain transactions with `ts >= firstTsOf(sinceEpoch)`) are never skipped (specs/projection-time-backfill.spock).
      const heads = await Promise.all(
        Array.from({ length: partitions }, (_, p) =>
          partitionStub(this.env, input.graph, p).logHead({ watermark: prevEpoch }).then((head) => ({
            partition: p,
            // Only skip archived chunks when logHead found a row strictly past the archived frontier.
            lastSeq: head.seq > head.archived ? head.seq : 0,
            lastTs: sinceCursorTs,
            lastOffset: Number.MAX_SAFE_INTEGER,
            lastChunkKey: "",
          })),
        ),
      );
      newCursors.push(...heads);
    }

    const latest = this.requireMeta();
    const next: ProjectionMeta = {
      ...latest,
      status: "running",
      cursorWatermark: sinceMs === 0 ? 0 : Math.min(watermark, prevEpoch),
      knownWatermark: Math.max(latest.knownWatermark, watermark),
      knownPartitions: Math.max(latest.knownPartitions, partitions),
      backfillStatus: "idle",
      backfillCursor: null,
      backfillFinishedAt: null,
      lastError: null,
    };

    const detail = sinceMs === 0 ? "from beginning" : `since ${new Date(sinceMs).toISOString()}`;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM partition_cursors");
      for (const c of newCursors) {
        this.sql.exec(
          "INSERT INTO partition_cursors (partition, last_seq, last_ts, last_offset, last_chunk_key) VALUES (?, ?, ?, ?, ?)",
          c.partition, c.lastSeq, c.lastTs, c.lastOffset, c.lastChunkKey,
        );
      }
      // Clear all pending batches (both live and stale backfill) on log replay so pre-replay
      // backfill batches cannot deliver after the reset (specs/projection-replay-clears-backfill-batches.spock).
      this.sql.exec("DELETE FROM pending_batches");
      if (latest.status === "error") {
        this.sql.exec("UPDATE pending_batches SET attempts = 0, next_attempt_at = ?", now);
      }
      this.writeMeta(next);
      this.recordEvent({ at: now, kind: "backfill_started", reason: "replay", watermark: next.cursorWatermark, detail });
    });
    this.generation++;
    this.backfillGen++;
    this.cursors.clear();
    for (const c of newCursors) this.cursors.set(c.partition, c);
    this.meta = next;
    await this.ensureAlarmSoon(now);
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "projection.backfill", {
        projection: input.projection,
        mode: sinceMs === 0 ? "replay" : "since",
        sinceMs,
        status: next.backfillStatus,
        generation: this.generation,
        cursors: newCursors.map((c) => ({ p: c.partition, seq: c.lastSeq, ts: c.lastTs, chunk: c.lastChunkKey })),
      });
    }
    return this.status(input);
  }

  /** Moves dead-lettered batches back into pending_batches with reset attempts. */
  async replayDeadLetters(input: ReplayDeadLettersInput): Promise<Readonly<{ replayed: number; state: ProjectionState }>> {
    this.ensureMeta(input.graph, input.projection);
    const now = Date.now();
    const ids = input.deliveryIds;
    const rows = ids === undefined
      ? this.sql.exec<DeadLetterRow>("SELECT * FROM dead_letters ORDER BY failed_at").toArray()
      : ids.flatMap((id) => this.sql.exec<DeadLetterRow>("SELECT * FROM dead_letters WHERE delivery_id = ?", id).toArray());

    if (rows.length > 0) {
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          this.sql.exec(
            "INSERT INTO pending_batches (delivery_id, watermark, reason, entities, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, 'replay', ?, 0, ?, NULL, ?) ON CONFLICT (delivery_id) DO UPDATE SET reason = 'replay', attempts = 0, next_attempt_at = excluded.next_attempt_at, last_error = NULL",
            r.delivery_id, r.watermark, r.entities, now, r.created_at,
          );
          this.sql.exec("DELETE FROM dead_letters WHERE delivery_id = ?", r.delivery_id);
        }
        this.recordEvent({ at: now, kind: "dead_letters_replayed", reason: "replay", entityCount: rows.length, detail: `${rows.length} dead-letter batch${rows.length === 1 ? "" : "es"}` });
      });
      if (this.requireMeta().status === "running") await this.ensureAlarmSoon(now);
    }
    return { replayed: rows.length, state: await this.status(input) };
  }

  /** Deletes dead-lettered batches permanently. */
  async discardDeadLetters(input: ReplayDeadLettersInput): Promise<Readonly<{ discarded: number; state: ProjectionState }>> {
    this.ensureMeta(input.graph, input.projection);
    const ids = input.deliveryIds;
    const now = Date.now();
    let discarded = 0;
    this.ctx.storage.transactionSync(() => {
      if (ids === undefined) {
        discarded = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM dead_letters").one().n;
        this.sql.exec("DELETE FROM dead_letters");
      } else {
        for (const id of ids) {
          const exists = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM dead_letters WHERE delivery_id = ?", id).one().n;
          if (exists > 0) {
            this.sql.exec("DELETE FROM dead_letters WHERE delivery_id = ?", id);
            discarded++;
          }
        }
      }
      if (discarded > 0) {
        this.recordEvent({ at: now, kind: "dead_letters_discarded", entityCount: discarded, detail: `${discarded} dead-letter batch${discarded === 1 ? "" : "es"}` });
      }
    });
    return { discarded, state: await this.status(input) };
  }

  /** Resets partition cursors to 0 and replays the entire durable log from the start. */
  async replayFromStart(input: IdentityInput): Promise<ProjectionState> {
    return this.backfill({ ...input, since: 0 });
  }

  async deadLetters(input: IdentityInput & Readonly<{ limit?: number }>): Promise<readonly ProjectionDeadLetter[]> {
    this.ensureMeta(input.graph, input.projection);
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)));
    return this.sql.exec<DeadLetterRow>(
      "SELECT * FROM dead_letters ORDER BY failed_at DESC LIMIT ?",
      limit,
    ).toArray().map((row) => ({
      deliveryId: row.delivery_id,
      watermark: row.watermark,
      reason: row.reason,
      entities: parseStringArray(row.entities),
      attempts: row.attempts,
      lastError: row.last_error,
      createdAt: row.created_at,
      failedAt: row.failed_at,
    }));
  }

  async status(input: IdentityInput): Promise<ProjectionState> {
    const meta = this.ensureMeta(input.graph, input.projection);
    const config = this.configFor(input.graph, input.projection);
    if (config === null) {
      throw new RangeError(`projection ${JSON.stringify(input.projection)} is not configured for graph ${JSON.stringify(input.graph)}`);
    }
    const manifest = await readManifest(this.env, input.graph, false);
    const graphWatermark = Math.max(meta.knownWatermark, manifest?.watermark ?? 0);
    const pendingBatches = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pending_batches").one().n;
    const deadLetters = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM dead_letters").one().n;

    let lagMs: number | null = null;
    if (graphWatermark > 0) {
      if (meta.cursorWatermark >= graphWatermark && pendingBatches === 0) {
        lagMs = 0;
      } else if (meta.cursorWatermark > 0) {
        lagMs = Math.max(0, epochEndMs(graphWatermark) - epochEndMs(meta.cursorWatermark));
      }
    }

    return {
      name: meta.name,
      graph: meta.graph,
      status: meta.status,
      sink: config.sink,
      select: config.select,
      cursorWatermark: meta.cursorWatermark,
      graphWatermark,
      lagMs,
      backfill: {
        status: meta.backfillStatus,
        watermark: meta.backfillWatermark,
        processed: meta.backfillProcessed,
        startedAt: meta.backfillStartedAt,
        finishedAt: meta.backfillFinishedAt,
      },
      counters: {
        deliveredBatches: meta.deliveredBatches,
        deliveredEntities: meta.deliveredEntities,
        failedDeliveries: meta.failedDeliveries,
        pendingBatches,
        deadLetters,
      },
      lastDeliveryAt: meta.lastDeliveryAt,
      lastError: meta.lastError,
    };
  }

  /** Rich operational snapshot for the `/projections/:id` Console page. */
  private requireMeta(): ProjectionMeta {
    if (this.meta === null) throw new Error("projection metadata is not initialized");
    return this.meta;
  }

  async detail(input: IdentityInput & Readonly<{ limit?: number }>): Promise<ProjectionDetail> {
    const state = await this.status(input);
    const config = this.configFor(input.graph, input.projection);
    if (config === null) throw new Error(`projection ${input.projection} is not configured for graph ${input.graph}`);
    const limit = Math.max(1, Math.min(MAX_STORED_EVENTS, Math.floor(input.limit ?? 100)));

    const partitions: ProjectionPartitionCursor[] = [...this.cursors.values()]
      .sort((a, b) => a.partition - b.partition)
      .map((c) => ({ partition: c.partition, lastSeq: c.lastSeq, lastTs: c.lastTs, lastChunkKey: c.lastChunkKey }));

    const pending: ProjectionPendingBatch[] = this.sql.exec<PendingBatchRow>(
      "SELECT * FROM pending_batches ORDER BY next_attempt_at, created_at LIMIT 50",
    ).toArray().map((row) => {
      const entities = parseStringArray(row.entities);
      return {
        deliveryId: row.delivery_id,
        watermark: row.watermark,
        reason: row.reason,
        entityCount: entities.length,
        sampleEntities: entities.slice(0, SAMPLE_ENTITY_COUNT),
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at,
        lastError: row.last_error,
        createdAt: row.created_at,
      };
    });

    const deadLetters = await this.deadLetters({ graph: input.graph, projection: input.projection, limit: 100 });

    const events: ProjectionEvent[] = this.sql.exec<EventRow>(
      "SELECT * FROM projection_events ORDER BY id DESC LIMIT ?",
      limit,
    ).toArray().map((row) => ({
      id: row.id,
      at: row.at,
      kind: row.kind,
      reason: row.reason,
      deliveryId: row.delivery_id,
      watermark: row.watermark,
      entityCount: row.entity_count,
      sampleEntities: parseStringArray(row.sample_entities),
      durationMs: row.duration_ms,
      attempt: row.attempt,
      detail: row.detail,
    }));

    return {
      state,
      config: {
        graphs: config.graphs,
        batch: config.batch,
        retry: config.retry,
        deadLetter: config.deadLetter,
        autoStart: config.autoStart,
      },
      partitions,
      pending,
      deadLetters,
      events,
    };
  }

  override alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.scheduler.alarm(info);
  }

  private async runTick(): Promise<void> {
    const meta = this.meta;
    if (meta === null || meta.status !== "running") return;
    const config = this.configFor(meta.graph, meta.name);
    if (config === null) return;

    const run = { woken: false };
    this.runningAlarm = run;
    let moreWork = false;
    try {
      if (meta.cursorWatermark === 0 || meta.knownWatermark > meta.cursorWatermark) {
        const scannedMore = await this.scanLiveChanges(config);
        if (scannedMore) moreWork = true;
      }

      const afterScan = this.requireMeta();
      if (afterScan.status === "running" && afterScan.backfillStatus === "running") {
        const backfillMore = await this.stepBackfill(config);
        if (backfillMore) moreWork = true;
      }

      if (this.requireMeta().status === "running") {
        await this.deliverDueBatches(config);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: "projection.alarm_failed", graph: meta.graph, projection: meta.name, error: msg }));
      this.storeMeta({ ...this.requireMeta(), lastError: msg });
      this.runningAlarm = null;
      await this.alarms.tick(Date.now() + Math.max(1_000, config.retry.initialBackoffMs));
      return;
    } finally {
      this.runningAlarm = null;
    }

    const finalMeta = this.requireMeta();
    if (finalMeta.status !== "running") return;
    const nextPending = this.sql.exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM pending_batches").one().at;
    let alarmSet = false;
    if (run.woken || moreWork || finalMeta.backfillStatus === "running" || finalMeta.knownWatermark > finalMeta.cursorWatermark) {
      await this.alarms.tick(Date.now() + IDLE_ALARM_GAP_MS);
      alarmSet = true;
    } else if (nextPending !== null) {
      await this.alarms.tick(Math.max(Date.now() + IDLE_ALARM_GAP_MS, nextPending));
      alarmSet = true;
    }
    if (this.env.SPOCK_TRACE !== undefined) {
      const pending = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pending_batches").one().n;
      const deadLetters = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM dead_letters").one().n;
      await traceSpock(this.env, finalMeta.graph, "projection.alarm", {
        projection: finalMeta.name,
        status: finalMeta.status,
        cursorWatermark: finalMeta.cursorWatermark,
        knownWatermark: finalMeta.knownWatermark,
        backfillStatus: finalMeta.backfillStatus,
        deliveredBatches: finalMeta.deliveredBatches,
        deliveredEntities: finalMeta.deliveredEntities,
        failedDeliveries: finalMeta.failedDeliveries,
        pending,
        deadLetters,
        alarmSet,
        generation: this.generation,
      });
    }
  }

  /**
   * Scans partitions from their durable `(lastSeq, lastChunkKey)` up to the latest published
   * manifest watermark, selects matching entities, and atomically persists pending batches + cursors.
   */
  private async scanLiveChanges(config: ResolvedProjectionConfig): Promise<boolean> {
    const startGen = this.generation;
    const graph = this.requireMeta().graph;
    const manifest = await readManifest(this.env, graph, true);
    if (manifest === null || manifest.watermark === 0) return false;

    const targetWatermark = manifest.watermark;
    const partitions = manifest.partitions;
    const updatedCursors = new Map<number, PartitionCursor>();
    const collectedTxs: StoredTx[] = [];
    let moreWork = false;
    let heldByStraddlingRow = false;

    for (let p = 0; p < partitions; p++) {
      const prior = this.cursors.get(p) ?? { partition: p, lastSeq: 0, lastTs: 0, lastOffset: 0, lastChunkKey: "" };
      let cursor: PartitionCursor = { ...prior };
      let changed = false;

      // Ask PartitionDO first so we only issue R2 Class A LIST calls when rows past cursor.lastSeq
      // were actually archived to R2 chunks (specs/projection-delivery.spock).
      let page = await partitionStub(this.env, graph, p).logRows({ after: cursor.lastSeq, limit: ROWS_PER_PARTITION_TICK });
      let hitFutureChunk = false;
      if (page.archived > cursor.lastSeq) {
        const chunkRes = await readLogChunksAfter(this.env.INDEX, graph, p, cursor.lastChunkKey, CHUNKS_PER_PARTITION_TICK);
        for (const { key, chunk } of chunkRes.chunks) {
          if (chunk.last <= cursor.lastSeq) {
            cursor = { ...cursor, lastChunkKey: key };
            changed = true;
            continue;
          }
          // Stop before advancing past an archived chunk containing future-epoch txs so those
          // transactions are never permanently skipped (specs/projection-chunk-straddle.spock).
          const chunkMaxEpoch = maxEpochOf(chunk.txs);
          if (chunkMaxEpoch > targetWatermark) {
            hitFutureChunk = true;
            if (minEpochOf(chunk.txs) <= targetWatermark) heldByStraddlingRow = true;
            break;
          }
          let maxTs = cursor.lastTs;
          let maxOffset = cursor.lastOffset;
          for (const tx of chunk.txs) {
            if (!isAfterKey(tx.key, cursor.lastTs, cursor.lastOffset)) continue;
            collectedTxs.push(tx);
            if (isAfterKey(tx.key, maxTs, maxOffset)) {
              maxTs = tx.key.ts;
              maxOffset = tx.key.offset;
            }
          }
          cursor = {
            ...cursor,
            lastSeq: Math.max(cursor.lastSeq, chunk.last),
            lastTs: maxTs,
            lastOffset: maxOffset,
            lastChunkKey: key,
          };
          changed = true;
        }
        if (hitFutureChunk) {
          if (changed) updatedCursors.set(p, cursor);
          continue;
        }
        if (chunkRes.more) {
          moreWork = true;
          if (changed) updatedCursors.set(p, cursor);
          continue;
        }
        page = await partitionStub(this.env, graph, p).logRows({ after: cursor.lastSeq, limit: ROWS_PER_PARTITION_TICK });
        if (page.archived > cursor.lastSeq) moreWork = true;
      }

      let hitFutureEpoch = false;
      for (const row of page.rows) {
        if (row.seq <= cursor.lastSeq) continue;
        const rowMaxEpoch = maxEpochOf(row.txs);
        if (rowMaxEpoch > targetWatermark) {
          hitFutureEpoch = true;
          if (minEpochOf(row.txs) <= targetWatermark) heldByStraddlingRow = true;
          break;
        }
        let maxTs = cursor.lastTs;
        let maxOffset = cursor.lastOffset;
        for (const tx of row.txs) {
          if (!isAfterKey(tx.key, cursor.lastTs, cursor.lastOffset)) continue;
          collectedTxs.push(tx);
          if (isAfterKey(tx.key, maxTs, maxOffset)) {
            maxTs = tx.key.ts;
            maxOffset = tx.key.offset;
          }
        }
        cursor = { ...cursor, lastSeq: row.seq, lastTs: maxTs, lastOffset: maxOffset };
        changed = true;
      }
      if (!hitFutureEpoch && page.rows.length === ROWS_PER_PARTITION_TICK) {
        moreWork = true;
      }

      if (changed) updatedCursors.set(p, cursor);
    }

    const entities = collectedTxs.length === 0 ? [] : await selectEntitiesFromTxs(this.env, manifest, config.select, collectedTxs);

    // Abort committing stale cursors if replayFromStart() or backfill anchoring reset cursors mid-scan (specs/projection-alarm.spock).
    if (this.generation !== startGen) return true;

    const batches = chunkArray(entities, config.batch.maxEntities);
    const now = Date.now();
    // Read fresh `this.meta` after awaits so concurrent `stop()` / `wake()` updates are never overwritten.
    const current = this.requireMeta();
    const nextCursorWatermark = moreWork || heldByStraddlingRow ? current.cursorWatermark : Math.max(current.cursorWatermark, targetWatermark);
    const nextMeta: ProjectionMeta = {
      ...current,
      cursorWatermark: nextCursorWatermark,
      knownWatermark: Math.max(current.knownWatermark, targetWatermark),
      knownPartitions: Math.max(current.knownPartitions, partitions),
    };

    if (updatedCursors.size > 0 || batches.length > 0 || nextMeta.cursorWatermark !== current.cursorWatermark || nextMeta.knownWatermark !== current.knownWatermark) {
      this.ctx.storage.transactionSync(() => {
        for (const c of updatedCursors.values()) {
          this.sql.exec(
            "INSERT INTO partition_cursors (partition, last_seq, last_ts, last_offset, last_chunk_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT (partition) DO UPDATE SET last_seq = excluded.last_seq, last_ts = excluded.last_ts, last_offset = excluded.last_offset, last_chunk_key = excluded.last_chunk_key",
            c.partition, c.lastSeq, c.lastTs, c.lastOffset, c.lastChunkKey,
          );
        }
        for (const group of batches) {
          this.sql.exec(
            "INSERT INTO pending_batches (delivery_id, watermark, reason, entities, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, 'live', ?, 0, ?, NULL, ?)",
            crypto.randomUUID(), targetWatermark, JSON.stringify(group), now, now,
          );
        }
        this.writeMeta(nextMeta);
      });
      for (const [p, c] of updatedCursors) this.cursors.set(p, c);
      this.meta = nextMeta;
      if (this.env.SPOCK_TRACE !== undefined) {
        await traceSpock(this.env, nextMeta.graph, "projection.scan", {
          projection: nextMeta.name,
          cursorWatermark: nextMeta.cursorWatermark,
          knownWatermark: nextMeta.knownWatermark,
          batches: batches.length,
          entities: entities.length,
          generation: this.generation,
          status: nextMeta.status,
        });
      }
    }

    return moreWork;
  }

  /** Scans one bounded page of existing matching entities from the R2 index for backfill. */
  private async stepBackfill(config: ResolvedProjectionConfig): Promise<boolean> {
    const initial = this.requireMeta();
    const startCursor = initial.backfillCursor;
    const startStartedAt = initial.backfillStartedAt;
    const startBackfillGen = this.backfillGen;
    const graph = initial.graph;
    const manifest = await readManifest(this.env, graph, true);
    const now = Date.now();
    if (manifest === null || manifest.watermark === 0) {
      const current = this.requireMeta();
      if (this.backfillGen !== startBackfillGen || current.backfillStatus !== "running" || current.backfillStartedAt !== startStartedAt) return false;
      this.storeMeta({ ...current, backfillStatus: "completed", backfillFinishedAt: now });
      return false;
    }

    const page = await scanBackfillPage(this.env, manifest, config.select, startCursor, config.batch.maxEntities);
    const current = this.requireMeta();
    if (this.backfillGen !== startBackfillGen || current.backfillStatus !== "running" || current.backfillStartedAt !== startStartedAt) return false;
    const lastEntity = page.entities[page.entities.length - 1];
    const nextMeta: ProjectionMeta = {
      ...current,
      backfillCursor: lastEntity ?? current.backfillCursor,
      backfillProcessed: current.backfillProcessed + page.entities.length,
      backfillStatus: page.done ? "completed" : "running",
      backfillFinishedAt: page.done ? now : null,
    };

    this.ctx.storage.transactionSync(() => {
      if (page.entities.length > 0) {
        this.sql.exec(
          "INSERT INTO pending_batches (delivery_id, watermark, reason, entities, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, 'backfill', ?, 0, ?, NULL, ?)",
          crypto.randomUUID(), manifest.watermark, JSON.stringify(page.entities), now, now,
        );
        this.recordEvent({
          at: now,
          kind: "backfill_page",
          reason: "backfill",
          watermark: manifest.watermark,
          entityCount: page.entities.length,
          sampleEntities: page.entities,
        });
      }
      if (page.done) {
        this.recordEvent({
          at: now,
          kind: "backfill_completed",
          reason: "backfill",
          watermark: manifest.watermark,
          entityCount: nextMeta.backfillProcessed,
          durationMs: nextMeta.backfillStartedAt === null ? null : Math.max(0, now - nextMeta.backfillStartedAt),
        });
      }
      this.writeMeta(nextMeta);
    });
    this.meta = nextMeta;
    return !page.done;
  }

  /** Delivers due pending batches to the configured Worker RPC sink or built-in R2 exporter. */
  private async deliverDueBatches(config: ResolvedProjectionConfig): Promise<void> {
    const now = Date.now();
    const due = this.sql.exec<PendingBatchRow>(
      "SELECT * FROM pending_batches WHERE next_attempt_at <= ? ORDER BY next_attempt_at, created_at LIMIT ?",
      now, DELIVERIES_PER_TICK,
    ).toArray();

    for (const row of due) {
      const beforeDelivery = this.requireMeta();
      if (beforeDelivery.status !== "running") return;
      const generationAtStart = this.generation;
      const entities = parseStringArray(row.entities);
      const delivery: ProjectionDelivery = {
        projection: config.name,
        graph: beforeDelivery.graph,
        watermark: row.watermark,
        deliveryId: row.delivery_id,
        reason: row.reason,
        entities,
      };
      const startedAt = Date.now();
      try {
        if (config.sink.kind === "worker") {
          await deliverToWorker(this.env, config.sink.binding, delivery);
        } else {
          await deliverToR2(this.env, config.sink, delivery);
        }
        // Abort committing stale delivery accounting if replayFromStart() or backfill reset
        // this projection while the sink RPC was in flight (specs/projection-delivery-generation.spock).
        if (this.generation !== generationAtStart) return;
        const doneAt = Date.now();
        const fresh = this.requireMeta();
        const nextMeta: ProjectionMeta = {
          ...fresh,
          deliveredBatches: fresh.deliveredBatches + 1,
          deliveredEntities: fresh.deliveredEntities + entities.length,
          lastDeliveryAt: doneAt,
          lastError: null,
        };
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM pending_batches WHERE delivery_id = ?", row.delivery_id);
          this.writeMeta(nextMeta);
          this.recordEvent({
            at: doneAt,
            kind: "batch_delivered",
            reason: row.reason,
            deliveryId: row.delivery_id,
            watermark: row.watermark,
            entityCount: entities.length,
            sampleEntities: entities,
            durationMs: Math.max(0, doneAt - startedAt),
            attempt: row.attempts + 1,
          });
        });
        this.meta = nextMeta;
      } catch (error) {
        if (this.generation !== generationAtStart) return;
        const message = error instanceof Error ? error.message : String(error);
        const attempts = row.attempts + 1;
        const failedAt = Date.now();
        const durationMs = Math.max(0, failedAt - startedAt);
        const fresh = this.requireMeta();
        console.error(JSON.stringify({
          event: "projection.delivery_failed",
          graph: fresh.graph,
          projection: config.name,
          deliveryId: row.delivery_id,
          attempts,
          maxAttempts: config.retry.maxAttempts,
          error: message,
        }));

        if (attempts < config.retry.maxAttempts) {
          const backoff = Math.min(config.retry.maxBackoffMs, config.retry.initialBackoffMs * 2 ** (attempts - 1));
          const nextMeta: ProjectionMeta = {
            ...fresh,
            failedDeliveries: fresh.failedDeliveries + 1,
            lastError: message,
          };
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              "UPDATE pending_batches SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE delivery_id = ?",
              attempts, failedAt + backoff, message, row.delivery_id,
            );
            this.writeMeta(nextMeta);
            this.recordEvent({
              at: failedAt,
              kind: "batch_failed",
              reason: row.reason,
              deliveryId: row.delivery_id,
              watermark: row.watermark,
              entityCount: entities.length,
              sampleEntities: entities,
              durationMs,
              attempt: attempts,
              detail: message,
            });
          });
          this.meta = nextMeta;
        } else if (config.deadLetter) {
          const nextMeta: ProjectionMeta = {
            ...fresh,
            failedDeliveries: fresh.failedDeliveries + 1,
            lastError: message,
          };
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              "INSERT INTO dead_letters (delivery_id, watermark, reason, entities, attempts, last_error, created_at, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (delivery_id) DO UPDATE SET attempts = excluded.attempts, last_error = excluded.last_error, failed_at = excluded.failed_at",
              row.delivery_id, row.watermark, row.reason, row.entities, attempts, message, row.created_at, failedAt,
            );
            this.sql.exec("DELETE FROM pending_batches WHERE delivery_id = ?", row.delivery_id);
            this.writeMeta(nextMeta);
            this.recordEvent({
              at: failedAt,
              kind: "batch_dead_lettered",
              reason: row.reason,
              deliveryId: row.delivery_id,
              watermark: row.watermark,
              entityCount: entities.length,
              sampleEntities: entities,
              durationMs,
              attempt: attempts,
              detail: message,
            });
          });
          this.meta = nextMeta;
        } else {
          // Never overwrite an explicit operator stop() into error (specs/projection-delivery-generation.spock).
          const nextMeta: ProjectionMeta = {
            ...fresh,
            status: fresh.status === "stopped" ? "stopped" : "error",
            failedDeliveries: fresh.failedDeliveries + 1,
            lastError: message,
          };
          this.ctx.storage.transactionSync(() => {
            this.sql.exec(
              "UPDATE pending_batches SET attempts = ?, last_error = ? WHERE delivery_id = ?",
              attempts, message, row.delivery_id,
            );
            this.writeMeta(nextMeta);
            this.recordEvent({
              at: failedAt,
              kind: "batch_failed",
              reason: row.reason,
              deliveryId: row.delivery_id,
              watermark: row.watermark,
              entityCount: entities.length,
              sampleEntities: entities,
              durationMs,
              attempt: attempts,
              detail: message,
            });
          });
          this.meta = nextMeta;
          return;
        }
      }
    }
  }
}

function isAfterKey(key: Key, lastTs: number, lastOffset: number): boolean {
  return key.ts > lastTs || (key.ts === lastTs && key.offset > lastOffset);
}

function maxEpochOf(txs: readonly StoredTx[]): number {
  let max = 0;
  for (const tx of txs) {
    const e = epochOf(tx.key.ts);
    if (e > max) max = e;
  }
  return max;
}

function minEpochOf(txs: readonly StoredTx[]): number {
  let min = Infinity;
  for (const tx of txs) {
    const e = epochOf(tx.key.ts);
    if (e < min) min = e;
  }
  return min;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function makeSource(env: StorageEnv, manifest: Manifest): SegmentFactSource {
  const metrics: SourceMetrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
  return new SegmentFactSource(segmentStore(env), manifest.buckets, manifest.watermark, [], metrics);
}

function valueAsId(value: FactValue): string | null {
  return value.type === "reference" || value.type === "text" ? value.value : null;
}

/** Resolves the fields that carry entity types for a graph (`typeField`, or `schema:entity:type` + subfields). */
async function resolveTypeFields(source: SegmentFactSource, explicit: string | null): Promise<readonly string[]> {
  if (explicit !== null) return [explicit];
  const fields = new Set<string>([SCHEMA.type]);
  const subfields = await source.activeFacts(SCHEMA.subfieldOf);
  // Follow transitive subfield_of chains back to schema:entity:type.
  const parents = new Map<string, string[]>();
  for (const fact of subfields) {
    const parent = valueAsId(fact.value);
    if (parent === null) continue;
    const list = parents.get(fact.entity) ?? [];
    list.push(parent);
    parents.set(fact.entity, list);
  }
  let added = true;
  while (added) {
    added = false;
    for (const [child, list] of parents) {
      if (fields.has(child)) continue;
      if (list.some((p) => fields.has(p))) {
        fields.add(child);
        added = true;
      }
    }
  }
  return [...fields];
}

/** Evaluates `select` against a batch of transactions from the durable log, returning deduplicated entity IDs. */
async function selectEntitiesFromTxs(
  env: StorageEnv,
  manifest: Manifest,
  select: ResolvedProjectionSelector,
  txs: readonly StoredTx[],
): Promise<string[]> {
  const byEntity = new Map<string, FactDraft[]>();
  for (const tx of txs) {
    for (const fact of tx.facts) {
      let list = byEntity.get(fact.entity);
      if (list === undefined) {
        list = [];
        byEntity.set(fact.entity, list);
      }
      list.push(fact);
    }
  }

  let candidates = [...byEntity.keys()];
  if (candidates.length === 0) return [];

  if (select.fields.length > 0) {
    const wantedFields = new Set(select.fields);
    candidates = candidates.filter((entity) => (byEntity.get(entity) ?? []).some((f) => wantedFields.has(f.field)));
    if (candidates.length === 0) return [];
  }

  if (select.entityKinds.length > 0) {
    const wantedKinds = new Set(select.entityKinds);
    const typeFields = await resolveTypeFields(makeSource(env, manifest), select.typeField);
    const typeFieldSet = new Set(typeFields);
    const matched: string[] = [];
    for (const entity of candidates) {
      // Match if a type fact in this batch asserted OR retracted one of the watched kinds.
      const touchedKind = (byEntity.get(entity) ?? []).some((f) => {
        if (!typeFieldSet.has(f.field)) return false;
        const id = valueAsId(f.value);
        return id !== null && wantedKinds.has(id);
      });
      if (touchedKind) {
        matched.push(entity);
        continue;
      }
      // Fresh SegmentFactSource per entity so a large batch never hits a cross-entity tuple budget.
      const entitySource = makeSource(env, manifest);
      let hasKind = false;
      for (const tf of typeFields) {
        const facts = await entitySource.entityFacts(tf, entity);
        if (facts.some((f) => {
          const id = valueAsId(f.value);
          return id !== null && wantedKinds.has(id);
        })) {
          hasKind = true;
          break;
        }
      }
      if (hasKind) matched.push(entity);
    }
    candidates = matched;
    if (candidates.length === 0) return [];
  }

  if (select.where !== null && select.whereEntityVar !== null) {
    const parsed = parseDatalogQuery(select.where);
    if (!parsed.ok) throw new Error(`invalid projection where clause: ${parsed.error.message}`);
    const whereFields = new Set(select.whereFields);
    const matched: string[] = [];
    for (const entity of candidates) {
      // If a fact matching one of the where-clause predicates was retracted, still notify so the sink updates.
      const retractedRelevant = (byEntity.get(entity) ?? []).some((f) => f.retraction && whereFields.has(f.field));
      if (retractedRelevant) {
        matched.push(entity);
        continue;
      }
      const boundQuery = bindEntityVar(parsed.value, select.whereEntityVar, entity);
      for await (const _binding of evaluateDatalog(boundQuery, makeSource(env, manifest), { maxResults: 1 })) {
        matched.push(entity);
        break;
      }
    }
    candidates = matched;
  }

  return candidates.sort(compareCodeUnits);
}

function bindEntityVar(query: DatalogQuery, varName: string, entity: string): DatalogQuery {
  const replace = (term: Term): Term =>
    term.kind === "variable" && term.name === varName
      ? { kind: "constant", value: { type: "string", value: entity } }
      : term;
  const replaceFact = (c: FactClause): FactClause => ({
    kind: "fact",
    predicate: c.predicate,
    entity: replace(c.entity),
    value: replace(c.value),
  });
  const [firstFact, ...restFacts] = query.facts;
  const facts: NonEmptyReadonlyArray<FactClause> = [replaceFact(firstFact), ...restFacts.map(replaceFact)];
  const constraints: BuiltinClause[] = query.constraints.map((c) => ({
    kind: "builtin",
    name: c.name,
    left: replace(c.left),
    right: replace(c.right),
  }));
  return { facts, constraints };
}

/** Collects all distinct field names present in a manifest's segment headers. */
async function manifestFields(env: StorageEnv, manifest: Manifest): Promise<string[]> {
  const store = segmentStore(env);
  const metrics = emptyReadMetrics();
  const refs: SegmentRef[] = Object.values(manifest.buckets).flat();
  const headers = await Promise.all(refs.map((ref) => readHeader(store, ref, metrics)));
  const fields = new Set<string>();
  for (const h of headers) {
    for (const field of Object.keys(h.schema)) fields.add(field);
  }
  return [...fields].sort(compareCodeUnits);
}

/** Scans one lexicographical page of matching active entities from the published R2 index for backfill. */
async function scanBackfillPage(
  env: StorageEnv,
  manifest: Manifest,
  select: ResolvedProjectionSelector,
  afterEntity: string | null,
  pageSize: number,
): Promise<Readonly<{ entities: string[]; done: boolean }>> {
  const source = makeSource(env, manifest);
  const all = new Set<string>();

  if (select.where !== null && select.whereEntityVar !== null) {
    const parsed = parseDatalogQuery(select.where);
    if (!parsed.ok) throw new Error(`invalid projection where clause: ${parsed.error.message}`);
    const query: DatalogQuery = afterEntity === null
      ? parsed.value
      : {
          facts: parsed.value.facts,
          constraints: [
            ...parsed.value.constraints,
            {
              kind: "builtin",
              name: ">",
              left: { kind: "variable", name: select.whereEntityVar },
              right: { kind: "constant", value: { type: "string", value: afterEntity } },
            },
          ],
        };
    for await (const binding of evaluateDatalog(query, source, { maxResults: BACKFILL_PAGE_LIMIT })) {
      const bound = binding.get(select.whereEntityVar);
      const id = bound === undefined ? null : valueAsId(bound.fact);
      if (id !== null && (afterEntity === null || id > afterEntity)) all.add(id);
    }
    // Apply intersection with entityKinds / fields when combined with where.
    let list = [...all].sort(compareCodeUnits);
    if (select.entityKinds.length > 0) {
      const wantedKinds = new Set(select.entityKinds);
      const typeFields = await resolveTypeFields(makeSource(env, manifest), select.typeField);
      const filtered: string[] = [];
      for (const e of list) {
        const entitySource = makeSource(env, manifest);
        for (const tf of typeFields) {
          const facts = await entitySource.entityFacts(tf, e);
          if (facts.some((f) => { const id = valueAsId(f.value); return id !== null && wantedKinds.has(id); })) {
            filtered.push(e);
            break;
          }
        }
        if (select.fields.length === 0 && filtered.length > pageSize) break;
      }
      list = filtered;
    }
    if (select.fields.length > 0) {
      const filtered: string[] = [];
      for (const e of list) {
        const entitySource = makeSource(env, manifest);
        for (const field of select.fields) {
          if ((await entitySource.entityFacts(field, e)).length > 0) {
            filtered.push(e);
            break;
          }
        }
        if (filtered.length > pageSize) break;
      }
      list = filtered;
    }
    return { entities: list.slice(0, pageSize), done: list.length <= pageSize };
  }

  if (select.entityKinds.length > 0) {
    const typeFields = await resolveTypeFields(makeSource(env, manifest), select.typeField);
    for (const tf of typeFields) {
      const parsedTf = parseUri(tf);
      if (!parsedTf.ok) continue;
      for (const kind of select.entityKinds) {
        for await (const tuple of makeSource(env, manifest).scan({ field: parsedTf.value, value: { type: "string", value: kind } })) {
          const id = tuple.entity.value;
          if (afterEntity === null || id > afterEntity) all.add(id);
        }
      }
    }
    let list = [...all].sort(compareCodeUnits);
    if (select.fields.length > 0) {
      const filtered: string[] = [];
      for (const e of list) {
        const entitySource = makeSource(env, manifest);
        for (const field of select.fields) {
          if ((await entitySource.entityFacts(field, e)).length > 0) {
            filtered.push(e);
            break;
          }
        }
        if (filtered.length > pageSize) break;
      }
      list = filtered;
    }
    return { entities: list.slice(0, pageSize), done: list.length <= pageSize };
  }

  const fieldsToScan = select.fields.length > 0 ? select.fields : await manifestFields(env, manifest);
  for (const field of fieldsToScan) {
    const parsedField = parseUri(field);
    if (!parsedField.ok) continue;
    for await (const tuple of makeSource(env, manifest).scan({ field: parsedField.value })) {
      const id = tuple.entity.value;
      if (afterEntity === null || id > afterEntity) all.add(id);
    }
  }
  const sorted = [...all].sort(compareCodeUnits);
  return { entities: sorted.slice(0, pageSize), done: sorted.length <= pageSize };
}

function parseStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function lookupBinding(env: StorageEnv, name: string): unknown {
  return Reflect.get(env, name);
}

function isProjectionSink(value: unknown): value is ProjectionSink {
  return typeof value === "object" && value !== null && "onProjectionBatch" in value && typeof value.onProjectionBatch === "function";
}

function isR2BucketBinding(value: unknown): value is R2Bucket {
  return typeof value === "object" && value !== null && "put" in value && typeof value.put === "function";
}

async function deliverToWorker(env: StorageEnv, binding: string, delivery: ProjectionDelivery): Promise<void> {
  const target = lookupBinding(env, binding);
  if (!isProjectionSink(target)) {
    throw new Error(`projection worker sink binding ${binding} is missing or does not expose onProjectionBatch`);
  }
  await target.onProjectionBatch(delivery);
}

/**
 * Built-in R2 exporter: reads each entity's current active facts from the latest published manifest
 * (preventing stale retries/backfills from overwriting newer writes) and writes one JSON file per
 * entity. Entities with zero active facts still write `{ id, ..., facts: [] }` as a tombstone.
 */
const R2_WRITE_CONCURRENCY = 8;

async function deliverToR2(env: StorageEnv, sink: ResolvedProjectionR2Sink, delivery: ProjectionDelivery): Promise<void> {
  const bucket = lookupBinding(env, sink.binding);
  if (!isR2BucketBinding(bucket)) {
    throw new Error(`projection R2 sink binding ${sink.binding} is not bound`);
  }
  const manifest = await readManifest(env, delivery.graph, true);
  const watermark = Math.max(delivery.watermark, manifest?.watermark ?? 0);
  const fields = manifest === null ? [] : await manifestFields(env, manifest);

  for (let i = 0; i < delivery.entities.length; i += R2_WRITE_CONCURRENCY) {
    const slice = delivery.entities.slice(i, i + R2_WRITE_CONCURRENCY);
    await Promise.all(slice.map(async (entity) => {
      const active: IndexedFact[] = [];
      if (manifest !== null) {
        // Fresh SegmentFactSource per entity so a large batch never trips a cross-entity tuple budget.
        const source = makeSource(env, manifest);
        const perField = await Promise.all(fields.map((field) => source.entityFacts(field, entity)));
        for (const list of perField) active.push(...list);
      }
      active.sort((a, b) =>
        (a.field < b.field ? -1 : a.field > b.field ? 1 : 0)
        || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
        || compareText(canonicalValue(a.value), canonicalValue(b.value)),
      );
      const doc: ProjectionEntityDocument = {
        id: entity,
        graph: delivery.graph,
        watermark,
        updatedAt: Date.now(),
        facts: active.map((f) => ({ field: f.field, value: f.value, source: f.source })),
      };
      const key = projectionEntityKey(sink.prefix, delivery.graph, entity);
      await bucket.put(key, JSON.stringify(doc), { httpMetadata: { contentType: "application/json" } });
    }));
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
