// A graph's root: publishes the manifest (RFD0008, "Watermark").
//
// Index shards report their watermark and segments after every flush. At most once a second (the
// most R2 takes per key) the root writes the manifest: every shard's segments, and the graph's
// watermark, the lowest of the shards'. Then it tells the partitions, which may delete rows the
// watermark has passed once their token window is over too.

import { DurableObject } from "cloudflare:workers";
import { manifestKey, partitionStub, type StorageEnv } from "./environment.js";
import { epochEndMs } from "./keys.js";
import type { SegmentRef } from "./segment.js";
import type { Manifest } from "./manifest.js";

const MANIFEST_GAP_MS = 1_000;

export type ShardReport = Readonly<{
  graph: string; partitions: number; shards: number; shard: number;
  watermark: number; facts: number; buckets: Readonly<Record<string, readonly SegmentRef[]>>;
}>;

export type RootStatus = Readonly<{
  graph: string | null; partitions: number; shards: number;
  /** What the last manifest published. */
  watermark: number;
  stalenessMs: number;
  shardWatermarks: readonly number[];
  /** Facts the shards have indexed, as of their last reports. */
  indexed: Readonly<{ facts: number }>;
  manifests: number;
  lastManifestAt: number;
  /** How the root spends its time: reports taken, manifests written and how long, partition notification rounds. */
  counters: Readonly<{ reports: number; alarms: number; lastAlarmMs: number; maxAlarmMs: number; notifyRounds: number; lastNotifyMs: number; skippedNotifies: number }>;
  errors: readonly string[];
}>;

type ShardState = { watermark: number; facts: number; buckets: Readonly<Record<string, readonly SegmentRef[]>> };

export class GraphRootDO extends DurableObject<StorageEnv> {
  private readonly sql = this.ctx.storage.sql;
  private layout: { graph: string; partitions: number; shards: number } | null = null;
  private readonly shards = new Map<number, ShardState>();
  private published = 0;
  private notified = 0;
  private manifests = 0;
  private lastManifestAt = 0;
  /** Whether an alarm is set. Kept here, not read from storage: during an alarm, storage may still report the running one. */
  private scheduled = false;
  private notifying = false;
  private readonly counters = { reports: 0, alarms: 0, lastAlarmMs: 0, maxAlarmMs: 0, notifyRounds: 0, lastNotifyMs: 0, skippedNotifies: 0 };
  private readonly errors: string[] = [];

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS layout (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, partitions INTEGER NOT NULL, shards INTEGER NOT NULL, published INTEGER NOT NULL)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS shards (shard INTEGER PRIMARY KEY, watermark INTEGER NOT NULL, facts INTEGER NOT NULL, buckets TEXT NOT NULL)");
      const layout = this.sql.exec<{ graph: string; partitions: number; shards: number; published: number }>("SELECT graph, partitions, shards, published FROM layout").toArray()[0];
      if (layout) {
        this.layout = { graph: layout.graph, partitions: layout.partitions, shards: layout.shards };
        this.published = layout.published;
      }
      for (const row of this.sql.exec<{ shard: number; watermark: number; facts: number; buckets: string }>("SELECT shard, watermark, facts, buckets FROM shards")) {
        this.shards.set(row.shard, { watermark: row.watermark, facts: row.facts, buckets: JSON.parse(row.buckets) });
      }
    });
  }

  async report(input: ShardReport): Promise<Readonly<{ watermark: number }>> {
    if (this.layout === null) {
      this.layout = { graph: input.graph, partitions: input.partitions, shards: input.shards };
      this.sql.exec("INSERT INTO layout (id, graph, partitions, shards, published) VALUES (1, ?, ?, ?, 0)", input.graph, input.partitions, input.shards);
    } else if (this.layout.graph !== input.graph || this.layout.partitions !== input.partitions || this.layout.shards !== input.shards) {
      throw new Error(`root of ${this.layout.graph} was reported to as ${input.graph} with ${input.partitions} partitions and ${input.shards} shards`);
    }
    const prior = this.shards.get(input.shard);
    if (prior && prior.watermark > input.watermark) return { watermark: this.graphWatermark() }; // a late, older report
    this.shards.set(input.shard, { watermark: input.watermark, facts: input.facts, buckets: input.buckets });
    this.sql.exec("INSERT INTO shards (shard, watermark, facts, buckets) VALUES (?, ?, ?, ?) ON CONFLICT (shard) DO UPDATE SET watermark = excluded.watermark, facts = excluded.facts, buckets = excluded.buckets",
      input.shard, input.watermark, input.facts, JSON.stringify(input.buckets));
    this.counters.reports++;
    if (!this.scheduled) {
      this.scheduled = true;
      await this.ctx.storage.setAlarm(Math.max(Date.now(), this.lastManifestAt + MANIFEST_GAP_MS));
    }
    return { watermark: this.graphWatermark() };
  }

  /** The lowest shard watermark, once every shard has reported. */
  private graphWatermark(): number {
    if (this.layout === null || this.shards.size < this.layout.shards) return 0;
    return Math.min(...[...this.shards.values()].map((s) => s.watermark));
  }

  override async alarm(): Promise<void> {
    // Reports from here on schedule the next manifest; this one writes what has been reported so far.
    this.scheduled = false;
    const layout = this.layout;
    if (layout === null) return;
    const started = Date.now();
    this.counters.alarms++;
    // R2 takes one write a second to a key; a report during the last alarm may have scheduled this one early.
    const wait = this.lastManifestAt + MANIFEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const watermark = this.graphWatermark();
    try {
      const buckets: Record<string, readonly SegmentRef[]> = {};
      for (const s of this.shards.values()) Object.assign(buckets, s.buckets);
      const manifest: Manifest = {
        graph: layout.graph, partitions: layout.partitions, shards: layout.shards, watermark,
        shardWatermarks: Array.from({ length: layout.shards }, (_, k) => this.shards.get(k)?.watermark ?? 0), buckets, updatedAt: Date.now(),
      };
      await this.env.INDEX.put(manifestKey(layout.graph), JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
      this.lastManifestAt = Date.now();
      this.manifests++;
      if (watermark > this.published) {
        this.published = watermark;
        this.sql.exec("UPDATE layout SET published = ? WHERE id = 1", watermark);
      }
    } catch (error) {
      this.errors.push(`${new Date().toISOString()} ${String(error)}`);
      if (this.errors.length > 20) this.errors.shift();
      if (!this.scheduled) {
        this.scheduled = true;
        await this.ctx.storage.setAlarm(Date.now() + MANIFEST_GAP_MS);
      }
      return;
    } finally {
      this.counters.lastAlarmMs = Date.now() - started;
      this.counters.maxAlarmMs = Math.max(this.counters.maxAlarmMs, this.counters.lastAlarmMs);
    }
    // Partitions only need the watermark to trim, so a slow partition must not hold up the next manifest.
    if (this.published > this.notified) {
      if (this.notifying) {
        this.counters.skippedNotifies++;
        return;
      }
      const w = this.published;
      this.notifying = true;
      const t0 = Date.now();
      void Promise.allSettled(Array.from({ length: layout.partitions }, (_, p) => partitionStub(this.env, layout.graph, p).watermark({ watermark: w })))
        .then(() => {
          this.notified = Math.max(this.notified, w);
          this.counters.notifyRounds++;
          this.counters.lastNotifyMs = Date.now() - t0;
        })
        .finally(() => (this.notifying = false));
    }
  }

  async status(): Promise<RootStatus> {
    const l = this.layout;
    return {
      graph: l?.graph ?? null, partitions: l?.partitions ?? 0, shards: l?.shards ?? 0, watermark: this.published,
      stalenessMs: this.published > 0 ? Date.now() - epochEndMs(this.published) : 0,
      shardWatermarks: Array.from({ length: l?.shards ?? 0 }, (_, k) => this.shards.get(k)?.watermark ?? 0),
      indexed: { facts: [...this.shards.values()].reduce((n, s) => n + s.facts, 0) },
      manifests: this.manifests, lastManifestAt: this.lastManifestAt, counters: { ...this.counters }, errors: this.errors,
    };
  }
}
