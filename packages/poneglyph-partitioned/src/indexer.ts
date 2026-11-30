// The indexer of one graph: moves the watermark (RFD0008, "Index shards and R2").
//
// Once a second it asks every partition to close its past epochs and hand over what it holds
// above the watermark. The next watermark is the lowest epoch every partition has fully handed
// over. The indexer writes those transactions to R2 as immutable segments bucketed by field,
// stores which segments it wrote, publishes a manifest naming them, and tells the partitions.
//
// The prototype has one indexer per graph. RFD0008 splits this work across index shards; one
// indexer bounds how many calls a second a graph can index, and the tests measure that bound.

import { DurableObject } from "cloudflare:workers";
import { manifestKey, partitionStub, type Env } from "./env.ts";
import { bucketOf, compareForSegment, factsOf, lastWrites, resolveActive, toWire, type IndexedFact } from "./facts.ts";
import { epochEndMs, epochOf } from "./keys.ts";
import { BUCKETS, readSegment, segmentName, type Manifest, type SegmentRef } from "./store.ts";

const FLUSH_MS = 1_000;
const IDLE_AFTER_MS = 300_000;
const IDLE_FLUSH_MS = 10_000;
const TXS_PER_FLUSH = 60_000; // bounds the indexer's memory; split across partitions
const COMPACT_AT = 8; // small segments in a row
const SMALL_SEGMENT = 2_000; // facts
const RETIRE_AFTER_MS = 60_000; // readers holding an older manifest may still read retired segments
const MANIFEST_MIN_GAP_MS = 1_000; // R2 takes one write a second per key

export type FlushStat = Readonly<{
  at: number; watermark: number; stalenessMs: number; txs: number; facts: number; segments: number;
  compacted: number; handoffMs: number; r2Ms: number; totalMs: number; behind: boolean;
}>;

export type IndexerStatus = Readonly<{
  graph: string | null; partitions: number; watermark: number; stalenessMs: number; buckets: Record<string, number>;
  /** Everything indexed since the graph began; each transaction is handed off exactly once. */
  indexed: Readonly<{ txs: number; facts: number }>;
  flushes: readonly FlushStat[]; errors: readonly string[];
}>;

type Meta = { graph: string; partitions: number; watermark: number; seq: number; txs: number; facts: number };

export class IndexerDO extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private meta: Meta | null = null;
  private buckets = new Map<number, SegmentRef[]>();
  private readonly flushes: FlushStat[] = [];
  private readonly errors: string[] = [];
  private lastActivity = Date.now();
  private lastManifestAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, partitions INTEGER NOT NULL, watermark INTEGER NOT NULL, seq INTEGER NOT NULL, txs INTEGER NOT NULL, facts INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS segments (name TEXT PRIMARY KEY, bucket INTEGER NOT NULL, seq INTEGER NOT NULL, facts INTEGER NOT NULL, retired_at INTEGER)");
    const meta = this.sql.exec<Meta>("SELECT graph, partitions, watermark, seq, txs, facts FROM meta").toArray()[0];
    this.meta = meta ?? null;
    for (const row of this.sql.exec<{ name: string; bucket: number; facts: number }>("SELECT name, bucket, facts FROM segments WHERE retired_at IS NULL ORDER BY seq")) {
      const list = this.buckets.get(row.bucket) ?? [];
      list.push({ name: row.name, facts: row.facts });
      this.buckets.set(row.bucket, list);
    }
  }

  async start(input: Readonly<{ graph: string; partitions: number }>): Promise<void> {
    if (this.meta === null) {
      this.meta = { graph: input.graph, partitions: input.partitions, watermark: 0, seq: 0, txs: 0, facts: 0 };
      this.sql.exec("INSERT INTO meta (id, graph, partitions, watermark, seq, txs, facts) VALUES (1, ?, ?, 0, 0, 0, 0)", input.graph, input.partitions);
    } else if (this.meta.graph !== input.graph || this.meta.partitions !== input.partitions) {
      throw new Error(`indexer of ${this.meta.graph} has ${this.meta.partitions} partitions, not ${input.partitions}`);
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
      console.error(JSON.stringify({ event: "indexer.flush_failed", error: String(error) }));
    }
    const idle = Date.now() - this.lastActivity > IDLE_AFTER_MS;
    const next = behind ? Date.now() + 50 : started + (idle ? IDLE_FLUSH_MS : FLUSH_MS);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, next));
  }

  /** Returns whether a partition held back more than one flush takes. */
  private async flush(): Promise<boolean> {
    const meta = this.meta;
    if (meta === null) return false;
    const t0 = Date.now();
    const parts = Array.from({ length: meta.partitions }, (_, p) => p);
    const maxTxs = Math.max(100, Math.floor(TXS_PER_FLUSH / meta.partitions));
    const handoffs = await Promise.all(parts.map((p) => partitionStub(this.env, meta.graph, p).handoff({ partition: p, from: meta.watermark, maxTxs })));
    const t1 = Date.now();
    const next = Math.min(...handoffs.map((h) => h.covered));
    const behind = handoffs.some((h) => h.covered < h.closed);
    if (next <= meta.watermark) return behind;

    const txs = handoffs.flatMap((h) => h.txs).filter((tx) => epochOf(tx.key.ts) <= next);
    const factCount = txs.reduce((n, tx) => n + tx.facts.length, 0);
    if (txs.length > 0) this.lastActivity = t1;
    const byBucket = new Map<number, IndexedFact[]>();
    for (const tx of txs) for (const fact of factsOf(tx)) {
      const b = bucketOf(fact.field, BUCKETS);
      const list = byBucket.get(b) ?? [];
      list.push(fact);
      byBucket.set(b, list);
    }

    let seq = meta.seq, compacted = 0;
    const added: { bucket: number; ref: SegmentRef; seq: number }[] = [];
    const retired: string[] = [];
    const buckets = new Map([...this.buckets].map(([b, refs]) => [b, [...refs]]));
    await Promise.all([...byBucket].map(async ([b, facts]) => {
      facts.sort(compareForSegment);
      const s = ++seq, name = segmentName(meta.graph, b, next, s, "flush");
      await this.env.INDEX.put(name, JSON.stringify({ watermark: next, facts: facts.map(toWire) }));
      const ref = { name, facts: facts.length };
      buckets.set(b, [...(buckets.get(b) ?? []), ref]);
      added.push({ bucket: b, ref, seq: s });
    }));
    await Promise.all([...buckets].map(async ([b, refs]) => {
      // Merge the newest run of small segments. Only a run reaching back to the first segment
      // may drop retractions: otherwise an older segment may hold the fact they retract.
      let start = refs.length;
      while (start > 0 && refs[start - 1]!.facts < SMALL_SEGMENT) start--;
      if (refs.length - start < COMPACT_AT) return;
      const run = refs.slice(start);
      const all = (await Promise.all(run.map((r) => readSegment(this.env, r.name)))).flat();
      const merged = (start === 0 ? resolveActive(all) : lastWrites(all)).sort(compareForSegment);
      const s = ++seq, name = segmentName(meta.graph, b, next, s, "compacted");
      await this.env.INDEX.put(name, JSON.stringify({ watermark: next, facts: merged.map(toWire) }));
      const ref = { name, facts: merged.length };
      buckets.set(b, [...refs.slice(0, start), ref]);
      added.push({ bucket: b, ref, seq: s });
      retired.push(...run.map((r) => r.name));
      compacted++;
    }));

    // Store what the manifest will name before publishing it, so a restart never forgets a segment.
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const a of added) this.sql.exec("INSERT INTO segments (name, bucket, seq, facts) VALUES (?, ?, ?, ?)", a.ref.name, a.bucket, a.seq, a.ref.facts);
      for (const name of retired) this.sql.exec("UPDATE segments SET retired_at = ? WHERE name = ?", now, name);
      this.sql.exec("UPDATE meta SET watermark = ?, seq = ?, txs = txs + ?, facts = facts + ? WHERE id = 1", next, seq, txs.length, factCount);
    });
    this.meta = { ...meta, watermark: next, seq, txs: meta.txs + txs.length, facts: meta.facts + factCount };
    this.buckets = buckets;
    const gap = this.lastManifestAt + MANIFEST_MIN_GAP_MS - Date.now();
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    const manifest: Manifest = {
      graph: meta.graph, partitions: meta.partitions, watermark: next, updatedAt: Date.now(),
      buckets: Object.fromEntries([...buckets].map(([b, refs]) => [String(b), refs])),
    };
    await this.env.INDEX.put(manifestKey(meta.graph), JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
    this.lastManifestAt = Date.now();
    await this.deleteRetired();
    const t2 = Date.now();
    await Promise.all(parts.map((p) => partitionStub(this.env, meta.graph, p).watermark({ watermark: next })));

    this.flushes.push({
      at: t2, watermark: next, stalenessMs: t2 - epochEndMs(next), txs: txs.length, facts: factCount,
      segments: byBucket.size, compacted, handoffMs: t1 - t0, r2Ms: t2 - t1, totalMs: Date.now() - t0, behind,
    });
    if (this.flushes.length > 600) this.flushes.shift();
    return behind;
  }

  private async deleteRetired(): Promise<void> {
    const due = this.sql.exec<{ name: string }>("SELECT name FROM segments WHERE retired_at IS NOT NULL AND retired_at < ? LIMIT 1000", Date.now() - RETIRE_AFTER_MS).toArray().map((r) => r.name);
    if (due.length === 0) return;
    await this.env.INDEX.delete(due);
    for (const name of due) this.sql.exec("DELETE FROM segments WHERE name = ?", name);
  }

  async status(brief = false): Promise<IndexerStatus> {
    const m = this.meta;
    return {
      graph: m?.graph ?? null, partitions: m?.partitions ?? 0, watermark: m?.watermark ?? 0,
      stalenessMs: m && m.watermark > 0 ? Date.now() - epochEndMs(m.watermark) : 0,
      buckets: Object.fromEntries([...this.buckets].map(([b, refs]) => [String(b), refs.length])),
      indexed: { txs: m?.txs ?? 0, facts: m?.facts ?? 0 },
      flushes: brief ? [] : this.flushes.slice(-120), errors: this.errors,
    };
  }
}
