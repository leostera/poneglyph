// An index shard: indexes the field buckets it owns (RFD0008, "Index shards and R2").
//
// Once a second it asks every partition to close its past epochs and hand over the facts in its
// buckets above its watermark. Its next watermark is the lowest epoch every partition has fully
// handed over. It writes those facts as one segment per bucket, stores what it wrote, and reports
// its watermark and segments to the graph's root, which publishes the manifest. Bucket b belongs
// to shard b mod the graph's shard count, so a hot field stays on one shard (RFD0008 splits a
// field by key range; the prototype does not).

import { DurableObject } from "cloudflare:workers";
import { partitionStub, rootStub, type Env } from "./env.ts";
import { bucketOf, compareFacts, fromWire, lastWrites, resolveActive, type IndexedFact } from "./facts.ts";
import { epochEndMs, epochOf } from "./keys.ts";
import { encodeSegment, readAllFacts, type SegmentRef } from "./segment.ts";
import { BUCKETS } from "./source.ts";

const FLUSH_MS = 1_000;
const IDLE_STOP_MS = 600_000; // stop scheduling itself; partitions start it again on their next write
// Bounds the transactions a flush scans; a shard keeps only its buckets' facts, about 1/shards of them.
// Facts a shard takes into memory in one flush, split across the partitions it reads. Counted in
// facts, not transactions: one transaction holds up to 1,000.
const FACTS_PER_FLUSH = 120_000;
// What one partition parses for one handoff, whatever the split says.
const MAX_FACTS_PER_HANDOFF = 30_000;
// Size-tiered compaction: tier 0 holds segments under TIER_BASE facts, each tier TIER_FANOUT times
// the last. TIER_FANOUT segments of a tier in a row merge into one of the next, so a bucket keeps
// fewer than TIER_FANOUT segments a tier, and a lookup reads a few segments, not one per flush.
const TIER_FANOUT = 4;
const TIER_BASE = 2_000;
const MAX_MERGED = 100_000; // facts in one merge: what a shard holds in memory to write it
const RETIRE_AFTER_MS = 60_000; // readers holding an older manifest may still read retired segments

export type ShardInput = Readonly<{ graph: string; partitions: number; shards: number; shard: number }>;

export type FlushStat = Readonly<{
  at: number; watermark: number; stalenessMs: number; txs: number; facts: number; segments: number; compacted: number;
  handoffMs: number; r2Ms: number; reportMs: number; totalMs: number; behind: boolean;
}>;

export type ShardStatus = Readonly<{
  shard: number; watermark: number; graphWatermark: number; facts: number; segments: number;
  flushes: readonly FlushStat[]; errors: readonly string[];
}>;

type Meta = { graph: string; partitions: number; shards: number; shard: number; watermark: number; seq: number; facts: number };

export class IndexShardDO extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private meta: Meta | null = null;
  private buckets = new Map<number, SegmentRef[]>();
  /** Each live segment's place in its bucket: appended ones take their seq, a merge takes the place of the first segment it replaces. */
  private readonly positions = new Map<string, number>();
  private graphWatermark = 0;
  private reportPending = true;
  private readonly flushes: FlushStat[] = [];
  private readonly errors: string[] = [];
  private lastActivity = Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, partitions INTEGER NOT NULL,
      shards INTEGER NOT NULL, shard INTEGER NOT NULL, watermark INTEGER NOT NULL, seq INTEGER NOT NULL, facts INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (name TEXT PRIMARY KEY, bucket INTEGER NOT NULL, seq INTEGER NOT NULL, position REAL NOT NULL,
      ref TEXT NOT NULL, retired_at INTEGER)`);
    this.meta = this.sql.exec<Meta>("SELECT graph, partitions, shards, shard, watermark, seq, facts FROM meta").toArray()[0] ?? null;
    for (const row of this.sql.exec<{ bucket: number; ref: string; position: number }>("SELECT bucket, ref, position FROM segments WHERE retired_at IS NULL ORDER BY bucket, position")) {
      const list = this.buckets.get(row.bucket) ?? [];
      const ref = JSON.parse(row.ref) as SegmentRef;
      list.push(ref);
      this.positions.set(ref.name, row.position);
      this.buckets.set(row.bucket, list);
    }
  }

  async start(input: ShardInput): Promise<void> {
    if (this.meta === null) {
      this.meta = { ...input, watermark: 0, seq: 0, facts: 0 };
      this.sql.exec("INSERT INTO meta (id, graph, partitions, shards, shard, watermark, seq, facts) VALUES (1, ?, ?, ?, ?, 0, 0, 0)",
        input.graph, input.partitions, input.shards, input.shard);
    } else if (this.meta.graph !== input.graph || this.meta.partitions !== input.partitions || this.meta.shards !== input.shards || this.meta.shard !== input.shard) {
      throw new Error(`shard ${this.meta.shard}/${this.meta.shards} of ${this.meta.graph} was started as ${JSON.stringify(input)}`);
    }
    this.lastActivity = Date.now();
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now() + FLUSH_MS) await this.ctx.storage.setAlarm(Date.now() + FLUSH_MS);
  }

  async alarm(): Promise<void> {
    const started = Date.now();
    let behind = false;
    try {
      behind = await this.flush();
    } catch (error) {
      this.errors.push(`${new Date().toISOString()} ${String(error)}`);
      if (this.errors.length > 20) this.errors.shift();
      console.error(JSON.stringify({ event: "shard.flush_failed", shard: this.meta?.shard, error: String(error) }));
    }
    if (!behind && Date.now() - this.lastActivity > IDLE_STOP_MS) return;
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, behind ? 0 : started + FLUSH_MS));
  }

  /** Returns whether a partition held back more than one flush takes. */
  private async flush(): Promise<boolean> {
    const meta = this.meta;
    if (meta === null) return false;
    const t0 = Date.now();
    const parts = Array.from({ length: meta.partitions }, (_, p) => p);
    // A partition hands this shard about 1/shards of what it reads, so this keeps the flush near FACTS_PER_FLUSH.
    const maxFacts = Math.min(MAX_FACTS_PER_HANDOFF, Math.max(1_000, Math.floor((FACTS_PER_FLUSH * meta.shards) / meta.partitions)));
    const handoffs = await Promise.all(parts.map((p) =>
      partitionStub(this.env, meta.graph, p).handoff({ partition: p, from: meta.watermark, maxFacts, shard: meta.shard, shards: meta.shards })));
    const t1 = Date.now();
    const next = Math.min(...handoffs.map((h) => h.covered));
    const behind = handoffs.some((h) => h.covered < h.closed);
    if (next <= meta.watermark) {
      if (this.reportPending) await this.report();
      return behind;
    }

    const facts = handoffs.flatMap((h) => h.facts.map(fromWire)).filter((f) => epochOf(f.ts) <= next);
    const txs = handoffs.reduce((n, h) => n + h.txs, 0);
    if (txs > 0) this.lastActivity = t1;
    const byBucket = new Map<number, IndexedFact[]>();
    for (const f of facts) {
      const b = bucketOf(f.field, BUCKETS);
      const list = byBucket.get(b) ?? [];
      list.push(f);
      byBucket.set(b, list);
    }

    let seq = meta.seq, compacted = 0;
    const buckets = new Map([...this.buckets].map(([b, refs]) => [b, [...refs]]));
    const added: { bucket: number; ref: SegmentRef; seq: number; position: number }[] = [];
    const retired: string[] = [];
    await Promise.all([...byBucket].map(async ([b, list]) => {
      const s = ++seq;
      const ref = await this.put(meta, b, next, s, "flush", list);
      buckets.set(b, [...(buckets.get(b) ?? []), ref]);
      added.push({ bucket: b, ref, seq: s, position: s });
    }));
    if (!behind) {
      await Promise.all([...buckets].map(async ([b, refs]) => {
        const run = compactionRun(refs, this.graphWatermark);
        if (run === null) return;
        const all = (await Promise.all(refs.slice(run.start, run.end).map((r) => readAllFacts(this.env.INDEX, r)))).flat();
        // Only a run reaching back to the first segment may drop retractions: otherwise an older
        // segment may hold the fact they retract.
        const merged = (run.start === 0 ? resolveActive(all) : lastWrites(all)).sort(compareFacts);
        const s = ++seq;
        const ref = merged.length === 0 ? null : await this.put(meta, b, next, s, "compacted", merged);
        retired.push(...refs.slice(run.start, run.end).map((r) => r.name));
        buckets.set(b, [...refs.slice(0, run.start), ...(ref ? [ref] : []), ...refs.slice(run.end)]);
        if (ref) added.push({ bucket: b, ref, seq: s, position: this.positions.get(refs[run.start]!.name) ?? s });
        compacted++;
      }));
    }

    // Store what the root will publish before reporting it, so a restart never forgets a segment.
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const a of added) this.sql.exec("INSERT INTO segments (name, bucket, seq, position, ref) VALUES (?, ?, ?, ?, ?)", a.ref.name, a.bucket, a.seq, a.position, JSON.stringify(a.ref));
      for (const name of retired) this.sql.exec("UPDATE segments SET retired_at = ? WHERE name = ?", now, name);
      this.sql.exec("UPDATE meta SET watermark = ?, seq = ?, facts = facts + ? WHERE id = 1", next, seq, facts.length);
    });
    this.meta = { ...meta, watermark: next, seq, facts: meta.facts + facts.length };
    this.buckets = buckets;
    for (const a of added) this.positions.set(a.ref.name, a.position);
    for (const name of retired) this.positions.delete(name);
    const t2 = Date.now();
    await this.report();
    const t3 = Date.now();
    await this.deleteRetired();

    this.flushes.push({
      at: t3, watermark: next, stalenessMs: t3 - epochEndMs(next), txs, facts: facts.length, segments: byBucket.size, compacted,
      handoffMs: t1 - t0, r2Ms: t2 - t1, reportMs: t3 - t2, totalMs: Date.now() - t0, behind,
    });
    if (this.flushes.length > 600) this.flushes.shift();
    return behind;
  }

  private async put(meta: Meta, bucket: number, watermark: number, seq: number, kind: "flush" | "compacted", facts: readonly IndexedFact[]): Promise<SegmentRef> {
    const name = `graphs/${meta.graph}/segments/${bucket}/${String(watermark).padStart(14, "0")}-${meta.shard}-${seq}-${kind}.seg`;
    const { bytes, ref } = encodeSegment(facts, watermark);
    await this.env.INDEX.put(name, bytes);
    return { name, ...ref };
  }

  /** Tells the root this shard's watermark and segments; it answers with the graph's watermark. */
  private async report(): Promise<void> {
    const meta = this.meta!;
    try {
      const answer = await rootStub(this.env, meta.graph).report({
        graph: meta.graph, partitions: meta.partitions, shards: meta.shards, shard: meta.shard,
        watermark: meta.watermark, facts: meta.facts, buckets: Object.fromEntries([...this.buckets].map(([b, refs]) => [String(b), refs])),
      });
      this.graphWatermark = Math.max(this.graphWatermark, answer.watermark);
      this.reportPending = false;
    } catch (error) {
      this.reportPending = true;
      throw error;
    }
  }

  private async deleteRetired(): Promise<void> {
    const due = this.sql.exec<{ name: string }>("SELECT name FROM segments WHERE retired_at IS NOT NULL AND retired_at < ? LIMIT 1000", Date.now() - RETIRE_AFTER_MS)
      .toArray().map((r) => r.name);
    if (due.length === 0) return;
    await this.env.INDEX.delete(due);
    for (const name of due) this.sql.exec("DELETE FROM segments WHERE name = ?", name);
  }

  async status(brief = false): Promise<ShardStatus> {
    const m = this.meta;
    return {
      shard: m?.shard ?? -1, watermark: m?.watermark ?? 0, graphWatermark: this.graphWatermark, facts: m?.facts ?? 0,
      segments: [...this.buckets.values()].reduce((n, refs) => n + refs.length, 0),
      flushes: brief ? [] : this.flushes.slice(-120), errors: this.errors,
    };
  }
}

export function tierOf(facts: number): number {
  let tier = 0;
  for (let cap = TIER_BASE; facts >= cap; cap *= TIER_FANOUT) tier++;
  return tier;
}

/**
 * The run to merge in a bucket, if there is one: the newest TIER_FANOUT or more consecutive
 * segments of one tier, none holding a write above the graph's watermark. Merging above it would
 * drop writes a reader at an older watermark still needs.
 */
export function compactionRun(refs: readonly SegmentRef[], graphWatermark: number): { start: number; end: number } | null {
  let end = refs.length;
  while (end > 0 && refs[end - 1]!.maxEpoch > graphWatermark) end--;
  for (let i = end; i > 0;) {
    const tier = tierOf(refs[i - 1]!.facts);
    let start = i, total = 0;
    while (start > 0 && tierOf(refs[start - 1]!.facts) === tier && total + refs[start - 1]!.facts <= MAX_MERGED) {
      total += refs[start - 1]!.facts;
      start--;
    }
    if (i - start >= TIER_FANOUT) return { start, end: i };
    i = start < i ? start : i - 1;
  }
  return null;
}
