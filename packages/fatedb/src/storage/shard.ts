// An index shard: indexes the field buckets it owns (RFD0008, "Index shards and R2").
//
// Once a second it asks every partition to close its past epochs and hand over the facts in its
// buckets above its watermark. Its next watermark is the lowest epoch every partition has fully
// handed over. It writes those facts as one segment per bucket, stores what it wrote, and reports
// its watermark and segments to the graph's root, which publishes the manifest.
//
// A shard is a leaf of the graph's layout (layout.ts): it owns the buckets b with b mod 2^depth =
// prefix, so a hot field stays on one shard. It reads the partitions of the layout it knows, and
// learns a newer one from partition 0, which holds its watermark below the partitions it does not
// read yet, or from the root's answer to its report (RFD0011). A shard that cannot keep up asks the
// root to split it; once the root has, the shard hands the buckets of its new half, with their
// segments and its watermark, to that half's object, and keeps the rest.

import { DurableObject } from "cloudflare:workers";
import {
  partitionStub, rootStub, settings, shardStub, traceSpock,
  type AdoptInput, type FlushStat, type Load, type ShardInput, type ShardRpc, type ShardStatus, type StorageEnv,
} from "./environment.js";
import { BUCKETS, bucketOf, compareFacts, fromWire, lastWrites, resolveActive, type IndexedFact } from "./facts.js";
import { epochEndMs, epochOf } from "./keys.js";
import { halves, initialLayout, isShardCount, isLeaf, MAX_DEPTH, newer, owns, partitionCount, partitionLayout, type Layout, type Leaf, type PartitionLayout } from "./layout.js";
import { encodeSegment, readEavFacts, type SegmentRef } from "./segment.js";

const WAKE_FLUSH_MS = 1_000;
const IMMEDIATE_WAKE_MS = 50;
/** Cap on the confirm tick after a flush so lazy flushMs (e.g. 60–300 s) still confirms & sleeps quickly. */
const CONFIRM_SYNC_CAP_MS = 1_500;
// What a flush reads, split across the partitions: FACTS_PER_FLUSH bounds the facts partitions parse
// (one transaction holds up to 1,000), FLUSH_BYTES the bytes of the shard's own facts they hand
// over, which is what the shard holds in memory. Durable Objects have 128 MB, shared with the other
// objects in their isolate, and a fact takes a few times its wire size once parsed and encoded.
const FACTS_PER_FLUSH = 120_000;
const MAX_FACTS_PER_HANDOFF = 30_000;
const FLUSH_BYTES = 8 * 2 ** 20;
const MIN_HANDOFF_BYTES = 64 * 2 ** 10;
// Compaction by size ratio: a run of segments merges while each older one holds fewer than RATIO
// times the bytes of the newer ones it joins. Sizes then grow geometrically from newest to oldest,
// so a bucket keeps about log2 of its bytes in segments, whatever sizes its flushes happened to have,
// up to MAX_MERGED_BYTES a segment. A merge runs after its flush, one at a time in an isolate (see
// `merging`), and holds about four times its bytes at its peak.
const RATIO = 2;
const MAX_MERGED_BYTES = 16 * 2 ** 20;
/** Multi-bucket flushes up to this size pack into a single L0 R2 segment (1 Class A PUT instead of N). */
const PACKED_FLUSH_BYTES = 1 * 2 ** 20;
const PACKED_FLUSH_FACTS = 8_000;
const RETIRE_AFTER_MS = 60_000; // readers holding an older manifest may still read retired segments
/** Flushes in a row that held a partition back, after which a shard asks to be split. */
const SPLIT_AFTER_BEHIND = 5;

const posKey = (bucket: number, name: string): string => `${bucket}\u0000${name}`;

/** Durable Objects in one isolate share its memory: one merge at a time among them. */
let merging = false;

export type { AdoptInput, FlushStat, ShardInput, ShardStatus } from "./environment.js";

type Meta = { graph: string; depth: number; prefix: number; layout: PartitionLayout; watermark: number; seq: number; facts: number };

export class IndexShardDO extends DurableObject<StorageEnv> implements ShardRpc {
  private readonly sql = this.ctx.storage.sql;
  private meta: Meta | null = null;
  private buckets = new Map<number, SegmentRef[]>();
  /** Each live segment's place in its bucket: appended ones take their seq, a merge takes the place of the first segment it replaces. */
  private readonly positions = new Map<string, number>();
  private graphWatermark = 0;
  private reportPending = true;
  private readonly flushes: FlushStat[] = [];
  private readonly errors: string[] = [];
  private readonly compactions = { runs: 0, segmentsIn: 0, bytesIn: 0, lastMs: 0, maxMs: 0 };
  private behindStreak = 0;
  private partitionLoad: Load | null = null;
  /** The root's layout, once it shows this shard split. */
  private splitDue: Layout | null = null;
  /** Tracks an executing alarm so concurrent start() wakes are never dropped under workerd getAlarm() semantics (specs/shard-running-alarm-wake.spock). */
  private runningAlarm: { woken: boolean } | null = null;

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS shard (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, depth INTEGER NOT NULL,
      prefix INTEGER NOT NULL, layout TEXT NOT NULL, watermark INTEGER NOT NULL, seq INTEGER NOT NULL, facts INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (name TEXT NOT NULL, bucket INTEGER NOT NULL, seq INTEGER NOT NULL, position REAL NOT NULL,
      ref TEXT NOT NULL, retired_at INTEGER, retired_seq INTEGER, PRIMARY KEY (name, bucket))`);
    const segCols = this.sql.exec<{ name: string; pk: number }>("PRAGMA table_info(segments)").toArray();
    const colNames = new Set(segCols.map((c) => c.name));
    if (!colNames.has("retired_seq")) this.sql.exec("ALTER TABLE segments ADD COLUMN retired_seq INTEGER");
    const bucketPk = segCols.find((c) => c.name === "bucket")?.pk ?? 0;
    if (bucketPk === 0) {
      // Upgrade pre-packed segments table (PRIMARY KEY (name)) to composite PRIMARY KEY (name, bucket).
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(`CREATE TABLE segments_v2 (name TEXT NOT NULL, bucket INTEGER NOT NULL, seq INTEGER NOT NULL, position REAL NOT NULL,
          ref TEXT NOT NULL, retired_at INTEGER, retired_seq INTEGER, PRIMARY KEY (name, bucket))`);
        this.sql.exec("INSERT INTO segments_v2 (name, bucket, seq, position, ref, retired_at, retired_seq) SELECT name, bucket, seq, position, ref, retired_at, retired_seq FROM segments");
        this.sql.exec("DROP TABLE segments");
        this.sql.exec("ALTER TABLE segments_v2 RENAME TO segments");
      });
    }
    this.adoptFixedLayout();
    const row = this.sql.exec<Omit<Meta, "layout"> & { layout: string }>("SELECT graph, depth, prefix, layout, watermark, seq, facts FROM shard").toArray()[0];
    this.meta = row === undefined ? null : { ...row, layout: parsePartitionLayoutJson(row.layout) };
    for (const row of this.sql.exec<{ bucket: number; ref: string; position: number }>("SELECT bucket, ref, position FROM segments WHERE retired_at IS NULL AND retired_seq IS NULL ORDER BY bucket, position")) {
      const list = this.buckets.get(row.bucket) ?? [];
      const ref = parseSegmentRefJson(row.ref);
      list.push(ref);
      this.positions.set(posKey(row.bucket, ref.name), row.position);
      this.buckets.set(row.bucket, list);
    }
  }

  /**
   * A shard written before layouts could change kept its graph's fixed partitions and shard count
   * in `meta`: its leaf is its number in a full tree of that many shards (layout.ts), and its
   * layout the graph's first.
   */
  private adoptFixedLayout(): void {
    const tables = new Set(this.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name));
    if (!tables.has("meta")) return;
    this.ctx.storage.transactionSync(() => {
      const old = this.sql.exec<{ graph: string; partitions: number; shards: number; shard: number; watermark: number; seq: number; facts: number }>(
        "SELECT graph, partitions, shards, shard, watermark, seq, facts FROM meta").toArray()[0];
      // Its root refuses the graph (root.ts); the shard keeps what it holds, and is never started.
      if (old && !isShardCount(old.shards)) return;
      if (old) {
        const layout = initialLayout(old.partitions, old.shards, 0);
        this.sql.exec("INSERT INTO shard (id, graph, depth, prefix, layout, watermark, seq, facts) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
          old.graph, layout.firstDepth, old.shard, JSON.stringify(partitionLayout(layout)), old.watermark, old.seq, old.facts);
      }
      this.sql.exec("DROP TABLE meta");
    });
  }

  /** Stores the shard's metadata, then takes it: what the shard acts on is always what it stored. */
  private storeMeta(meta: Meta): void {
    this.writeMeta(meta);
    this.meta = meta;
  }

  /**
   * Writes the metadata inside a transaction, whose caller takes it once the transaction commits:
   * a rolled-back flush that had already taken its watermark would hand off from past the facts it
   * never stored, and they would be missing from the index for good.
   */
  private writeMeta(meta: Meta): void {
    this.sql.exec(
      "INSERT INTO shard (id, graph, depth, prefix, layout, watermark, seq, facts) VALUES (1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET graph = excluded.graph, depth = excluded.depth, prefix = excluded.prefix, layout = excluded.layout, watermark = excluded.watermark, seq = excluded.seq, facts = excluded.facts",
      meta.graph, meta.depth, meta.prefix, JSON.stringify(meta.layout), meta.watermark, meta.seq, meta.facts);
  }

  /**
   * The root starts the shards of its layout. A shard of the graph's first layout starts empty; a
   * half made by a split has nothing until the shard it split from hands it its buckets (adopt).
   */
  async start(input: ShardInput): Promise<void> {
    if (this.meta === null) {
      if (input.leaf.depth !== input.layout.firstDepth) return;
      this.storeMeta({ graph: input.graph, depth: input.leaf.depth, prefix: input.leaf.prefix, layout: partitionLayout(input.layout), watermark: 0, seq: 0, facts: 0 });
    } else if (this.meta.graph !== input.graph || this.meta.prefix !== input.leaf.prefix) {
      throw new Error(`shard ${this.meta.prefix} of ${this.meta.graph} was started as ${JSON.stringify(input.leaf)} of ${input.graph}`);
    }
    this.takeLayout(input.layout);
    const now = Date.now();
    const flushMs = settings(this.env).flushMs;
    const delay = input.immediate === true
      ? IMMEDIATE_WAKE_MS
      : flushMs <= 2_000
        ? Math.min(WAKE_FLUSH_MS, flushMs)
        : flushMs;
    if (this.runningAlarm !== null) {
      this.runningAlarm.woken = true;
    }
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now + delay) await this.ctx.storage.setAlarm(now + delay);
  }

  private requireMeta(): Meta {
    if (this.meta === null) throw new Error("shard meta is not initialized");
    return this.meta;
  }

  /** Takes the partitions of a newer layout for the next flush, and notes when it shows this shard split. */
  private takeLayout(layout: Layout): void {
    const meta = this.requireMeta();
    const next = newer(meta.layout, partitionLayout(layout));
    if (next !== meta.layout) this.storeMeta({ ...meta, layout: next });
    if (!isLeaf(layout, { depth: meta.depth, prefix: meta.prefix }) && layout.shards.some((l) => l.prefix === meta.prefix && l.depth > meta.depth)) this.splitDue = layout;
  }

  /**
   * The half of a split shard takes over its buckets, once: a repeated call, from a shard whose
   * call failed or that restarted mid-split, takes nothing again. Every call reports before it
   * answers, since the root must name these buckets' segments from this shard before the one it
   * split from stops reporting them: that one drops them as soon as this answers.
   */
  async adopt(input: AdoptInput): Promise<void> {
    if (this.meta === null) {
      const adopted: Meta = { graph: input.graph, depth: input.leaf.depth, prefix: input.leaf.prefix, layout: input.layout, watermark: input.watermark, seq: input.seq, facts: input.facts };
      this.ctx.storage.transactionSync(() => {
        for (const [bucket, refs] of Object.entries(input.buckets)) {
          refs.forEach((ref, i) => this.sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, ?, ?, ?)", ref.name, Number(bucket), input.seq, i, JSON.stringify(ref)));
        }
        this.writeMeta(adopted);
      });
      this.meta = adopted;
      for (const [bucket, refs] of Object.entries(input.buckets)) {
        const b = Number(bucket);
        this.buckets.set(b, [...refs]);
        refs.forEach((ref, i) => this.positions.set(posKey(b, ref.name), i));
      }
    } else if (this.meta.graph !== input.graph || this.meta.prefix !== input.leaf.prefix) {
      throw new Error(`shard ${this.meta.prefix} of ${this.meta.graph} was handed ${JSON.stringify(input.leaf)} of ${input.graph}`);
    }
    this.reportPending = true;
    await this.report();
    await this.ctx.storage.setAlarm(Date.now() + Math.min(WAKE_FLUSH_MS, settings(this.env).flushMs));
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "shard.adopt", {
        shard: input.leaf.prefix,
        depth: input.leaf.depth,
        watermark: input.watermark,
        buckets: Object.keys(input.buckets).length,
      });
    }
  }

  /**
   * Splits any packed L0 segment shared between kept and moved buckets during a shard split so
   * each shard owns disjoint R2 objects and can garbage-collect retired segments locally.
   */
  private async isolateMovedBuckets(
    meta: Meta,
    movedEntries: readonly (readonly [number, readonly SegmentRef[]])[],
    keptNames: ReadonlySet<string>,
  ): Promise<Readonly<{ moved: [number, SegmentRef[]][]; seq: number }>> {
    const sharedRefs = new Map<string, SegmentRef>();
    for (const [, refs] of movedEntries) {
      for (const ref of refs) if (keptNames.has(ref.name)) sharedRefs.set(ref.name, ref);
    }
    const decoded = new Map<string, IndexedFact[]>();
    if (sharedRefs.size > 0) {
      const pairs = await Promise.all([...sharedRefs.values()].map(async (ref): Promise<readonly [string, IndexedFact[]]> => [ref.name, await readEavFacts(this.env.INDEX, ref)]));
      for (const [name, facts] of pairs) decoded.set(name, facts);
    }
    // Reserve every isolated segment seq durably before uploading to R2 so a crash/eviction during
    // adopt() can never reuse an immutable `(prefix, seq)` R2 key (specs/shard-isolate-seq-crash.spock).
    const planned: { bucket: number; slot: number; seq: number; facts: IndexedFact[] }[] = [];
    let seq = meta.seq;
    const moved: [number, SegmentRef[]][] = movedEntries.map(([bucket, refs]) => {
      const out: SegmentRef[] = [];
      for (const ref of refs) {
        if (!keptNames.has(ref.name)) {
          out.push(ref);
          continue;
        }
        const bucketFacts = (decoded.get(ref.name) ?? []).filter((f) => bucketOf(f.field, BUCKETS) === bucket);
        if (bucketFacts.length === 0) continue;
        const slot = out.length;
        out.push(ref);
        planned.push({ bucket, slot, seq: ++seq, facts: bucketFacts });
      }
      return [bucket, out];
    });
    if (planned.length > 0) {
      this.storeMeta({ ...meta, seq });
      const byBucket = new Map(moved);
      const uploaded = await Promise.all(
        planned.map(async (item): Promise<readonly [number, number, SegmentRef]> => {
          const origRef = byBucket.get(item.bucket)?.[item.slot];
          const isolated = await this.put(meta, item.bucket, origRef?.maxEpoch ?? meta.watermark, item.seq, "flush", item.facts);
          return [item.bucket, item.slot, isolated];
        }),
      );
      for (const [bucket, slot, isolated] of uploaded) {
        const list = byBucket.get(bucket);
        if (list !== undefined) list[slot] = isolated;
      }
    }
    return { moved, seq };
  }

  /** Hands one half of this shard's buckets to its new sibling object and commits the new depth. */
  private async splitHalf(meta: Meta, give: Leaf): Promise<Meta> {
    const keptNames = new Set<string>();
    for (const [bucket, refs] of this.buckets) {
      if (!owns(give, bucket)) for (const ref of refs) keptNames.add(ref.name);
    }
    // Any retired row still tracked on this shard will be garbage-collected by deleteRetired()
    // once its grace window expires; isolate moved buckets referencing the same R2 object so a
    // sibling shard never loses a live packed segment to this shard's local GC.
    for (const row of this.sql.exec<{ name: string }>("SELECT DISTINCT name FROM segments WHERE retired_at IS NOT NULL OR retired_seq IS NOT NULL")) {
      keptNames.add(row.name);
    }
    const movedEntries = [...this.buckets].filter(([bucket]) => owns(give, bucket));
    const { moved, seq } = await this.isolateMovedBuckets(meta, movedEntries, keptNames);
    const movedFacts = moved.reduce((n, [, refs]) => n + refs.reduce((m, r) => m + r.facts, 0), 0);
    await shardStub(this.env, meta.graph, give.prefix).adopt({
      graph: meta.graph, leaf: give, layout: meta.layout, watermark: meta.watermark, seq, facts: movedFacts,
      buckets: Object.fromEntries(moved.map(([bucket, refs]) => [String(bucket), refs])),
    });
    const next = { ...meta, depth: meta.depth + 1, seq, facts: Math.max(0, meta.facts - movedFacts) };
    this.ctx.storage.transactionSync(() => {
      for (const [bucket] of moved) this.sql.exec("DELETE FROM segments WHERE bucket = ? AND retired_at IS NULL AND retired_seq IS NULL", bucket);
      this.writeMeta(next);
    });
    this.meta = next;
    for (const [bucket, refs] of movedEntries) {
      this.buckets.delete(bucket);
      for (const ref of refs) this.positions.delete(posKey(bucket, ref.name));
    }
    return next;
  }

  /** Hands the buckets of each new half to its object, until this shard is a leaf of the root's layout. */
  private async split(layout: Layout): Promise<void> {
    const step = async (meta: Meta): Promise<Meta> => {
      if (isLeaf(layout, { depth: meta.depth, prefix: meta.prefix })) return meta;
      const [, give] = halves({ depth: meta.depth, prefix: meta.prefix });
      return step(await this.splitHalf(meta, give));
    };
    const meta = await step(this.requireMeta());
    this.splitDue = null;
    this.reportPending = true;
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, meta.graph, "shard.split", {
        shard: meta.prefix,
        depth: meta.depth,
        buckets: this.buckets.size,
      });
    }
    await this.report();
  }

  override async alarm(): Promise<void> {
    const started = Date.now();
    const run = { woken: false };
    this.runningAlarm = run;
    let behind = false;
    let open = false;
    let txs = 0;
    let failed = false;
    try {
      const outcome = await this.flush();
      behind = outcome.behind;
      open = outcome.open;
      txs = outcome.txs;
      if (this.splitDue !== null) await this.split(this.splitDue);
      // Apart from the flush, so the two never hold their memory at once; not while behind.
      else if (!behind) await this.compactOnce();
    } catch (error) {
      failed = true;
      this.errors.push(`${new Date().toISOString()} ${String(error)}`);
      if (this.errors.length > 20) this.errors.shift();
      console.error(JSON.stringify({ event: "shard.flush_failed", shard: this.meta?.prefix, error: String(error) }));
    } finally {
      this.runningAlarm = null;
    }
    const now = Date.now();
    const needsSync = this.reportPending || this.hasUnconfirmedRetired()
      || (this.meta !== null && this.graphWatermark < this.meta.watermark);
    // 1-tick idle stop (specs/shard-idle-wake.spock, specs/shard-running-alarm-wake.spock): once a
    // tick finds zero unindexed txs, no open epoch, no failure, no concurrent wake, and the root
    // has confirmed our watermark & retired segments, sleep immediately (or directly until GC).
    if (!failed && !behind && !open && txs === 0 && !needsSync && !run.woken && this.splitDue === null) {
      const nextRetire = this.nextRetiredDeleteAt();
      if (nextRetire !== null) {
        await this.ctx.storage.setAlarm(Math.max(now + 50, nextRetire));
      }
      if (this.env.SPOCK_TRACE !== undefined && this.meta !== null) {
        await traceSpock(this.env, this.meta.graph, "shard.alarm", {
          shard: this.meta.prefix,
          watermark: this.meta.watermark,
          graphWatermark: this.graphWatermark,
          txs,
          alarmSet: nextRetire !== null,
        });
      }
      return;
    }
    const flushMs = settings(this.env).flushMs;
    const baseNext = Math.max(now + 50, started + flushMs);
    const nextAt = run.woken
      ? now + IMMEDIATE_WAKE_MS
      : behind
        ? now + 50
        : open
          ? now + 100
          : needsSync
            ? Math.min(baseNext, now + CONFIRM_SYNC_CAP_MS)
            : baseNext;
    await this.ctx.storage.setAlarm(nextAt);
    if (this.env.SPOCK_TRACE !== undefined && this.meta !== null) {
      await traceSpock(this.env, this.meta.graph, "shard.alarm", {
        shard: this.meta.prefix,
        watermark: this.meta.watermark,
        graphWatermark: this.graphWatermark,
        txs,
        alarmSet: true,
      });
    }
  }

  /** Returns whether a partition held back more than one flush takes, holds rows in an open epoch, and how many txs flushed. */
  private async flush(): Promise<Readonly<{ behind: boolean; open: boolean; txs: number }>> {
    const meta = this.meta;
    if (meta === null) return { behind: false, open: false, txs: 0 };
    const t0 = Date.now();
    const partitions = partitionCount(meta.layout);
    const parts = Array.from({ length: partitions }, (_, p) => p);
    const shards = 2 ** meta.depth;
    // A partition hands this shard about 1/2^depth of what it reads, so this keeps the flush near FACTS_PER_FLUSH.
    const maxFacts = Math.min(MAX_FACTS_PER_HANDOFF, Math.max(1_000, Math.floor((FACTS_PER_FLUSH * shards) / partitions)));
    const maxBytes = Math.max(MIN_HANDOFF_BYTES, Math.floor(FLUSH_BYTES / partitions));
    const handoffs = await Promise.all(parts.map((p) =>
      partitionStub(this.env, meta.graph, p).handoff({
        partition: p, from: meta.watermark, maxFacts, maxBytes, shard: meta.prefix, shards, layout: meta.layout, forceClose: false,
      })));
    // If any partition handed off transactions, ask lagging quiet partitions to close up to that
    // epoch so the graph watermark advances without wasting SQLite writes on fully idle ticks.
    const anyTxs = handoffs.some((h) => h.txs > 0);
    if (anyTxs && partitions > 1) {
      const targetEpoch = Math.max(...handoffs.filter((h) => h.txs > 0).map((h) => h.covered));
      const lagging = parts.filter((p) => {
        const h = handoffs[p];
        return h !== undefined && h.covered < targetEpoch;
      });
      if (lagging.length > 0) {
        const closed = await Promise.all(lagging.map((p) =>
          partitionStub(this.env, meta.graph, p).handoff({
            partition: p, from: meta.watermark, maxFacts, maxBytes, shard: meta.prefix, shards, layout: meta.layout, forceClose: true,
          })));
        lagging.forEach((p, idx) => {
          const updated = closed[idx];
          if (updated !== undefined) handoffs[p] = updated;
        });
      }
    }
    const t1 = Date.now();
    const next = Math.min(...handoffs.map((h) => h.covered));
    const behind = handoffs.some((h) => h.covered < h.closed);
    const open = handoffs.some((h) => h.open === true);
    this.behindStreak = behind ? this.behindStreak + 1 : 0;
    // The partitions' calls, for the root to grow the graph by: one shard sends them when non-zero.
    const totalCalls = handoffs.reduce((n, h) => n + h.calls, 0);
    const totalPending = handoffs.reduce((n, h) => n + h.pending, 0);
    this.partitionLoad = meta.prefix === 0 && (totalCalls > 0 || totalPending > 0)
      ? { calls: totalCalls, windowMs: handoffs[0]?.windowMs ?? 0, pending: totalPending, partitions }
      : null;
    // Partition 0 tells a shard of a layout it does not read yet, and held its watermark below it: read it from the next flush.
    const learned = handoffs.reduce<PartitionLayout>((l, h) => newer(l, h.layout), meta.layout);
    const txs = handoffs.reduce((n, h) => n + h.txs, 0);
    const layoutLearned = learned !== meta.layout;
    if (txs === 0 || next <= meta.watermark) {
      if (layoutLearned) this.storeMeta({ ...meta, layout: learned });
      const needsReport = this.reportPending
        || this.hasUnconfirmedRetired()
        || this.graphWatermark < meta.watermark
        || (this.partitionLoad !== null && this.partitionLoad.calls > 0);
      if (needsReport) await this.report();
      if (this.hasRetired()) await this.deleteRetired();
      // Stay awake if we just learned a grown partition layout so new partitions are polled
      // immediately rather than sleeping (specs/shard-growth-layout-wake.spock).
      return { behind: behind || layoutLearned, open, txs: 0 };
    }

    const facts = handoffs.flatMap((h) => h.facts.map(fromWire)).filter((f) => epochOf(f.ts) <= next);
    const byBucket = new Map<number, IndexedFact[]>();
    for (const f of facts) {
      const b = bucketOf(f.field, BUCKETS);
      const list = byBucket.get(b) ?? [];
      list.push(f);
      byBucket.set(b, list);
    }

    let seq = meta.seq;
    const compacted = 0;
    const buckets = new Map([...this.buckets].map(([b, refs]) => [b, [...refs]]));
    const added: { bucket: number; ref: SegmentRef; seq: number; position: number }[] = [];
    const retired: string[] = [];
    let packed = false;
    if (byBucket.size > 1 && facts.length <= PACKED_FLUSH_FACTS) {
      const encoded = encodeSegment(facts, next);
      if (encoded.bytes.byteLength <= PACKED_FLUSH_BYTES) {
        const s = ++seq;
        // Durably reserve `seq` before uploading to R2 so a crash mid-flush never reuses an
        // immutable R2 segment key (specs/shard-flush-compact-seq-crash.spock).
        this.storeMeta({ ...this.requireMeta(), seq });
        const name = `graphs/${meta.graph}/segments/l0/${String(next).padStart(14, "0")}-${meta.prefix}-${s}-flush.seg`;
        await this.env.INDEX.put(name, encoded.bytes);
        const ref: SegmentRef = { name, ...encoded.ref };
        for (const b of byBucket.keys()) {
          buckets.set(b, [...(buckets.get(b) ?? []), ref]);
          added.push({ bucket: b, ref, seq: s, position: s });
        }
        packed = true;
      }
    }
    if (!packed) {
      const entries = [...byBucket].map(([b, list]) => ({ b, list, s: ++seq }));
      if (entries.length > 0) this.storeMeta({ ...this.requireMeta(), seq });
      await Promise.all(entries.map(async ({ b, list, s }) => {
        const ref = await this.put(meta, b, next, s, "flush", list);
        buckets.set(b, [...(buckets.get(b) ?? []), ref]);
        added.push({ bucket: b, ref, seq: s, position: s });
      }));
    }

    // Store what the root will publish before reporting it, so a restart never forgets a segment.
    const now = Date.now();
    const flushed: Meta = { ...meta, layout: learned, watermark: next, seq, facts: meta.facts + facts.length };
    this.ctx.storage.transactionSync(() => {
      for (const a of added) this.sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, ?, ?, ?)", a.ref.name, a.bucket, a.seq, a.position, JSON.stringify(a.ref));
      for (const name of retired) this.sql.exec("UPDATE segments SET retired_at = ? WHERE name = ?", now, name);
      this.writeMeta(flushed);
    });
    this.meta = flushed;
    this.buckets = buckets;
    for (const a of added) this.positions.set(posKey(a.bucket, a.ref.name), a.position);
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, flushed.graph, "shard.flush", {
        shard: flushed.prefix,
        depth: flushed.depth,
        watermark: flushed.watermark,
        seq: flushed.seq,
        txs,
        segments: packed ? 1 : added.length,
        retired: retired.length,
      });
    }
    const t2 = Date.now();
    await this.report();
    const t3 = Date.now();
    await this.deleteRetired();

    this.flushes.push({
      at: t3, watermark: next, stalenessMs: t3 - epochEndMs(next), txs, facts: facts.length, segments: packed ? 1 : byBucket.size, compacted,
      handoffMs: t1 - t0, r2Ms: t2 - t1, reportMs: t3 - t2, totalMs: Date.now() - t0, behind,
    });
    if (this.flushes.length > 600) this.flushes.shift();
    return { behind, open, txs };
  }

  /**
   * Merges one run of segments, in the bucket with the most of them, if any bucket has a run, and
   * reports it. The merged segment takes the place of the first one it replaces; the replaced ones
   * are deleted RETIRE_AFTER_MS later, once readers holding an older manifest are done with them.
   */
  private async compactOnce(): Promise<void> {
    const meta = this.meta;
    if (meta === null || merging) return;
    let pick: { bucket: number; refs: readonly SegmentRef[]; run: { start: number; end: number } } | null = null;
    for (const [bucket, refs] of this.buckets) {
      const run = compactionRun(refs, this.graphWatermark);
      if (run !== null && (pick === null || refs.length > pick.refs.length)) pick = { bucket, refs, run };
    }
    if (pick === null) return;
    const { bucket, refs, run } = pick;
    const inputs = refs.slice(run.start, run.end);
    const started = Date.now();
    merging = true;
    let ref: SegmentRef | null;
    const s = meta.seq + 1;
    try {
      const chunks = await Promise.all(inputs.map((r) => readEavFacts(this.env.INDEX, r)));
      // Packed L0 segments hold multiple buckets: keep only this bucket's facts when compacting it.
      const all = chunks.flat().filter((f) => bucketOf(f.field, BUCKETS) === bucket);
      // Only a run reaching back to the first segment may drop retractions: otherwise an older
      // segment may hold the fact they retract.
      const merged = (run.start === 0 ? resolveActive(all) : lastWrites(all)).sort(compareFacts);
      if (merged.length > 0) {
        // Reserve `seq` durably before writing the compacted segment to R2 (specs/shard-flush-compact-seq-crash.spock).
        this.storeMeta({ ...this.requireMeta(), seq: s });
        ref = await this.put(meta, bucket, meta.watermark, s, "compacted", merged);
      } else {
        ref = null;
      }
    } finally {
      merging = false;
    }
    const retired = inputs.map((r) => r.name);
    const firstInput = inputs[0];
    const position = (firstInput === undefined ? undefined : this.positions.get(posKey(bucket, firstInput.name))) ?? s;
    const compacted: Meta = { ...this.requireMeta(), seq: s };
    this.ctx.storage.transactionSync(() => {
      if (ref) this.sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, ?, ?, ?)", ref.name, bucket, s, position, JSON.stringify(ref));
      // Record retired_seq without arming retired_at yet: the grace timer starts only once the
      // root confirms a manifest at seq >= s has been written to R2 (specs/compaction-gc.spock).
      for (const name of retired) this.sql.exec("UPDATE segments SET retired_seq = ?, retired_at = NULL WHERE name = ? AND bucket = ?", s, name, bucket);
      this.writeMeta(compacted);
    });
    this.meta = compacted;
    this.buckets.set(bucket, [...refs.slice(0, run.start), ...(ref ? [ref] : []), ...refs.slice(run.end)]);
    if (ref) this.positions.set(posKey(bucket, ref.name), position);
    for (const name of retired) this.positions.delete(posKey(bucket, name));
    const ms = Date.now() - started;
    Object.assign(this.compactions, {
      runs: this.compactions.runs + 1, segmentsIn: this.compactions.segmentsIn + inputs.length,
      bytesIn: this.compactions.bytesIn + inputs.reduce((n, r) => n + r.bytes, 0), lastMs: ms, maxMs: Math.max(this.compactions.maxMs, ms),
    });
    // Report now: the replaced segments are deleted RETIRE_AFTER_MS after this, so the manifest must stop naming them first.
    this.reportPending = true;
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, compacted.graph, "shard.compact", {
        shard: compacted.prefix,
        bucket,
        seq: compacted.seq,
        full: run.start === 0,
        mergedCount: inputs.length,
        retiredCount: retired.length,
        remainingInBucket: (this.buckets.get(bucket) ?? []).length,
        graphWatermark: this.graphWatermark,
      });
    }
    await this.report();
  }

  private async put(meta: Meta, bucket: number, watermark: number, seq: number, kind: "flush" | "compacted", facts: readonly IndexedFact[]): Promise<SegmentRef> {
    const name = `graphs/${meta.graph}/segments/${bucket}/${String(watermark).padStart(14, "0")}-${meta.prefix}-${seq}-${kind}.seg`;
    const { bytes, ref } = encodeSegment(facts, watermark);
    await this.env.INDEX.put(name, bytes);
    return { name, ...ref };
  }

  /** Tells the root this shard's watermark and segments; it answers with the graph's watermark and its layout. */
  private async report(): Promise<void> {
    const meta = this.requireMeta();
    const wantsSplit = this.behindStreak >= SPLIT_AFTER_BEHIND && meta.depth < MAX_DEPTH && this.buckets.size > 1;
    try {
      const answer = await rootStub(this.env, meta.graph).report({
        graph: meta.graph, leaf: { depth: meta.depth, prefix: meta.prefix },
        watermark: meta.watermark, facts: meta.facts, seq: meta.seq, buckets: Object.fromEntries([...this.buckets].map(([b, refs]) => [String(b), refs])),
        ...(this.partitionLoad === null ? {} : { load: this.partitionLoad }), ...(wantsSplit ? { split: true } : {}),
      });
      this.graphWatermark = Math.max(this.graphWatermark, answer.watermark);
      this.takeLayout(answer.layout);
      if (answer.publishedSeq > 0) {
        this.sql.exec("UPDATE segments SET retired_at = ? WHERE retired_seq IS NOT NULL AND retired_seq <= ? AND retired_at IS NULL", Date.now(), answer.publishedSeq);
      }
      this.reportPending = false;
    } catch (error) {
      this.reportPending = true;
      throw error;
    }
  }

  private hasUnconfirmedRetired(): boolean {
    return this.sql.exec<{ n: number }>("SELECT 1 AS n FROM segments WHERE retired_seq IS NOT NULL AND retired_at IS NULL LIMIT 1").toArray().length > 0;
  }

  private hasRetired(): boolean {
    return this.sql.exec<{ n: number }>("SELECT 1 AS n FROM segments WHERE retired_seq IS NOT NULL OR retired_at IS NOT NULL LIMIT 1").toArray().length > 0;
  }

  /** Earliest wall time at which a retired segment becomes eligible for R2 deletion, or null. */
  private nextRetiredDeleteAt(): number | null {
    const row = this.sql.exec<{ earliest: number | null }>("SELECT MIN(retired_at) AS earliest FROM segments WHERE retired_at IS NOT NULL").one();
    return row.earliest === null ? null : row.earliest + RETIRE_AFTER_MS;
  }

  private async deleteRetired(): Promise<void> {
    const cutoff = Date.now() - RETIRE_AFTER_MS;
    // Only delete an R2 segment once EVERY bucket referencing it on this shard has been retired
    // and past the grace window (packed L0 segments may stay live in other buckets).
    const due = this.sql.exec<{ name: string }>(
      `SELECT name FROM segments
       WHERE name IN (SELECT DISTINCT name FROM segments WHERE retired_at IS NOT NULL AND retired_at < ?)
       GROUP BY name
       HAVING SUM(CASE WHEN retired_at IS NULL OR retired_at >= ? THEN 1 ELSE 0 END) = 0
       LIMIT 1000`,
      cutoff,
      cutoff,
    ).toArray().map((r) => r.name);
    if (due.length === 0) return;
    await this.env.INDEX.delete(due);
    for (const name of due) this.sql.exec("DELETE FROM segments WHERE name = ?", name);
    if (this.env.SPOCK_TRACE !== undefined && this.meta !== null) {
      await traceSpock(this.env, this.meta.graph, "shard.retire_delete", {
        shard: this.meta.prefix,
        deletedCount: due.length,
        hasRetired: this.hasRetired(),
      });
    }
  }

  async status(brief = false): Promise<ShardStatus> {
    const m = this.meta;
    const unique = new Map<string, SegmentRef>();
    for (const refs of this.buckets.values()) for (const ref of refs) unique.set(ref.name, ref);
    const live = [...unique.values()];
    return {
      shard: m?.prefix ?? -1, depth: m?.depth ?? 0, layoutVersion: m?.layout.version ?? 0, watermark: m?.watermark ?? 0, graphWatermark: this.graphWatermark, facts: m?.facts ?? 0,
      segments: live.length,
      liveFacts: live.reduce((f, ref) => f + ref.facts, 0),
      bytes: live.reduce((b, ref) => b + ref.bytes, 0), compactions: { ...this.compactions },
      flushes: brief ? [] : this.flushes.slice(-120), errors: this.errors,
    };
  }
}

/**
 * The run to merge in a bucket, if there is one: the newest run of two or more consecutive
 * segments where each older one holds fewer than RATIO times the bytes of the newer ones, none
 * holding a write above the graph's watermark, within MAX_MERGED_BYTES. Merging above the
 * watermark would drop writes a reader at an older watermark still needs.
 */
function isPartitionLayout(v: unknown): v is PartitionLayout {
  return typeof v === "object" && v !== null && "version" in v && "eras" in v && Array.isArray(v.eras);
}

function parsePartitionLayoutJson(raw: string): PartitionLayout {
  const parsed: unknown = JSON.parse(raw);
  if (!isPartitionLayout(parsed)) throw new Error("stored shard layout is invalid");
  return parsed;
}

function isSegmentRef(v: unknown): v is SegmentRef {
  return typeof v === "object" && v !== null && "name" in v && typeof v.name === "string";
}

function parseSegmentRefJson(raw: string): SegmentRef {
  const parsed: unknown = JSON.parse(raw);
  if (!isSegmentRef(parsed)) throw new Error("stored segment ref is invalid");
  return parsed;
}

export function compactionRun(refs: readonly SegmentRef[], graphWatermark: number): { start: number; end: number } | null {
  let end = refs.length;
  while (end > 0) {
    const ref = refs[end - 1];
    if (ref === undefined || ref.maxEpoch <= graphWatermark) break;
    end--;
  }
  for (let i = end; i >= 2; i--) {
    const seed = refs[i - 1];
    if (seed === undefined) continue;
    let start = i - 1, total = seed.bytes;
    while (start > 0) {
      const prev = refs[start - 1];
      if (prev === undefined || prev.bytes >= RATIO * total || total + prev.bytes > MAX_MERGED_BYTES) break;
      total += prev.bytes;
      start--;
    }
    if (i - start >= 2) return { start, end: i };
  }
  return null;
}
