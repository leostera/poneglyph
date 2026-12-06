// A graph's root: keeps its layout and publishes its manifest (RFD0008, "Watermark"; RFD0011).
//
// The layout. The root makes a graph's first layout when it is first asked for it, and serves it
// to the Workers that route writes, which cache it. It grows the graph when the partitions' calls
// outgrow them, or the Workers report partitions refusing calls: it installs the new layout in
// partition 0 first, which chooses the epoch the new partitions start at, and publishes it after
// (rule layoutThroughPartitionZero). It splits an index shard that cannot keep up when the shard
// asks. One change at a time: a split waits for a growth to be published.
//
// The manifest. Index shards report their watermark and segments after every flush. At most once
// a second (the most R2 takes per key) the root writes the manifest: each bucket's segments, from
// the shard that owns the bucket, or from the shard it was split from until the new one reports,
// and the graph's watermark, the lowest of its shards'. Then it tells the partitions, which may
// delete rows the watermark has passed once their token window is over too.

import { DurableObject } from "cloudflare:workers";
import { projectionMatchesGraph, readProjectionsConfig } from "../domain/projection.js";
import {
  manifestKey, MAX_PARTITIONS, partitionStub, projectionStub, settings, shardStub, traceSpock,
  type Load, type ReportAnswer, type RootRpc, type RootStatus, type ShardReport, type StorageEnv,
} from "./environment.js";
import { BUCKETS } from "./facts.js";
import { epochEndMs } from "./keys.js";
import {
  initialLayout, isShardCount, isLeaf, MAX_DEPTH, ownerOf, owns, partitionCount, partitionLayout, withEra, withSplit, type Layout, type Leaf,
} from "./layout.js";
import type { SegmentRef } from "./segment.js";
import type { Manifest } from "./manifest.js";

const MANIFEST_GAP_MS = 1_000;
const NOTIFY_GAP_MS = 2_000;
const NOTIFY_BATCH = 128;
/** A graph grows at most every ten seconds, judging partition load over a five-second window. */
const GROW_EVERY_MS = 10_000;
const LOAD_WINDOW_MS = 5_000;
/** Overloaded partitions the Workers report within the load window that make a graph grow, whatever its calls. */
const GROW_ON_OVERLOADS = 3;
/** A shard splits at most this often. */
const SPLIT_EVERY_MS = 10_000;
const START_SHARDS_EVERY_MS = 5_000;
const IMMEDIATE_START_EVERY_MS = 500;

export type { Load, ReportAnswer, RootStatus, ShardReport } from "./environment.js";

type ShardState = { depth: number; watermark: number; facts: number; seq: number; buckets: Readonly<Record<string, readonly SegmentRef[]>> };

/**
 * The partitions a graph should grow to, or null to stay: when its calls average more than
 * `growAboveCalls` a partition, or partitions refuse calls as overloaded, at least double, and
 * enough for the calls to average half the threshold.
 */
function isLayout(v: unknown): v is Layout {
  return typeof v === "object" && v !== null && "version" in v && "eras" in v && "shards" in v && Array.isArray(v.eras) && Array.isArray(v.shards);
}

function parseStoredLayout(raw: string): Layout {
  const parsed: unknown = JSON.parse(raw);
  if (!isLayout(parsed)) throw new Error("stored root layout is invalid");
  return parsed;
}

export function growthTarget(input: Readonly<{ partitions: number; callsPerSecond: number | null; overloaded: boolean; growAboveCalls: number }>): number | null {
  const { partitions: n, callsPerSecond: rate, overloaded, growAboveCalls: above } = input;
  if (n >= MAX_PARTITIONS) return null;
  if (!overloaded && (rate === null || rate <= above * n)) return null;
  return Math.min(MAX_PARTITIONS, Math.max(2 * n, rate === null ? 0 : Math.ceil(rate / (above / 2))));
}

export class GraphRootDO extends DurableObject<StorageEnv> implements RootRpc {
  private readonly sql = this.ctx.storage.sql;
  private graph: string | null = null;
  private current: Layout | null = null;
  private readonly shards = new Map<number, ShardState>();
  private readonly publish: {
    manifestedSeq: Map<number, number>;
    published: number;
    r2Synced: boolean;
    notified: number;
    projectionNotified: Map<string, number>;
    lastNotifyAt: number;
    manifests: number;
    lastManifestAt: number;
    scheduled: boolean;
    running: { reported: boolean } | null;
    notifying: boolean;
  } = {
    manifestedSeq: new Map(),
    published: 0,
    r2Synced: false,
    notified: 0,
    projectionNotified: new Map(),
    lastNotifyAt: 0,
    manifests: 0,
    lastManifestAt: 0,
    scheduled: false,
    running: null,
    notifying: false,
  };
  private readonly scaling: {
    pending: Layout | null;
    installing: Promise<Layout> | null;
    lastGrewAt: number;
    lastStartAt: number;
    callsPerSecond: number | null;
    overloads: number[];
    splitAt: Map<number, number>;
  } = {
    pending: null,
    installing: null,
    lastGrewAt: 0,
    lastStartAt: 0,
    callsPerSecond: null,
    overloads: [],
    splitAt: new Map(),
  };
  private readonly counters = { reports: 0, alarms: 0, lastAlarmMs: 0, maxAlarmMs: 0, notifyRounds: 0, lastNotifyMs: 0, skippedNotifies: 0 };
  private readonly errors: string[] = [];
  /** Why this root cannot take calls: a layout of 0.1 that no layout here can hold. */
  private unreadable: string | null = null;

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS root (id INTEGER PRIMARY KEY CHECK (id = 1), graph TEXT NOT NULL, layout TEXT NOT NULL, pending TEXT, published INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS shard_reports (prefix INTEGER PRIMARY KEY, depth INTEGER NOT NULL, watermark INTEGER NOT NULL, facts INTEGER NOT NULL, buckets TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0)");
    const reportCols = new Set(this.sql.exec<{ name: string }>("PRAGMA table_info(shard_reports)").toArray().map((c) => c.name));
    if (!reportCols.has("seq")) this.sql.exec("ALTER TABLE shard_reports ADD COLUMN seq INTEGER NOT NULL DEFAULT 0");
    this.adoptFixedLayout();
    const row = this.sql.exec<{ graph: string; layout: string; pending: string | null; published: number }>("SELECT graph, layout, pending, published FROM root").toArray()[0];
    if (row) {
      this.graph = row.graph;
      this.current = parseStoredLayout(row.layout);
      this.scaling.pending = row.pending === null ? null : parseStoredLayout(row.pending);
      this.publish.published = row.published;
    }
    for (const r of this.sql.exec<{ prefix: number; depth: number; watermark: number; facts: number; seq: number; buckets: string }>("SELECT prefix, depth, watermark, facts, seq, buckets FROM shard_reports")) {
      this.shards.set(r.prefix, { depth: r.depth, watermark: r.watermark, facts: r.facts, seq: r.seq, buckets: JSON.parse(r.buckets) });
    }
  }

  /**
   * A root written before layouts could change kept a fixed one, `layout`, and its shards' reports
   * by shard number, `shards`: their layout is the first of the graph's, and their shards the
   * leaves of a full tree (layout.ts), so the graph keeps its data.
   */
  private adoptFixedLayout(): void {
    const tables = new Set(this.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name));
    if (!tables.has("layout")) return;
    this.ctx.storage.transactionSync(() => {
      const old = this.sql.exec<{ graph: string; partitions: number; shards: number; published: number }>("SELECT graph, partitions, shards, published FROM layout").toArray()[0];
      if (old && !isShardCount(old.shards)) {
        // 0.1 gave a shard the buckets b with b % shards === shard; only a power of two is a tree of them.
        this.unreadable = `graph ${old.graph} was laid out by FateDB 0.1 with ${old.shards} index shards; 0.2 adopts only a power of two, so the graph can be read but not written`;
        return;
      }
      if (old) {
        const layout = initialLayout(old.partitions, old.shards, 0);
        this.sql.exec("INSERT INTO root (id, graph, layout, pending, published) VALUES (1, ?, ?, NULL, ?)", old.graph, JSON.stringify(layout), old.published);
        const depth = layout.shards[0]?.depth ?? 0;
        if (tables.has("shards")) {
          for (const r of this.sql.exec<{ shard: number; watermark: number; facts: number; buckets: string }>("SELECT shard, watermark, facts, buckets FROM shards").toArray()) {
            this.sql.exec("INSERT INTO shard_reports (prefix, depth, watermark, facts, buckets) VALUES (?, ?, ?, ?, ?)", r.shard, depth, r.watermark, r.facts, r.buckets);
          }
        }
      }
      this.sql.exec("DROP TABLE layout");
      if (tables.has("shards")) this.sql.exec("DROP TABLE shards");
    });
  }

  private remember(graph: string): void {
    if (this.unreadable !== null) throw new Error(this.unreadable);
    if (this.graph === graph) return;
    if (this.graph !== null) throw new Error(`root of ${this.graph} was called for ${graph}`);
    this.graph = graph;
  }

  /**
   * Stores the root's state with these changes, then takes them: what the root acts on is always
   * what it stored, so a write storage refuses changes nothing a restart would undo.
   */
  private requireGraph(): string {
    if (this.graph === null) throw new Error("root graph is not initialized");
    return this.graph;
  }

  private requireLayout(): Layout {
    if (this.current === null) throw new Error("root layout is not initialized");
    return this.current;
  }

  private store(changes: Readonly<{ current?: Layout; pending?: Layout | null }>): Layout {
    const current = changes.current ?? this.requireLayout();
    const pending = changes.pending === undefined ? this.scaling.pending : changes.pending;
    this.sql.exec(
      "INSERT INTO root (id, graph, layout, pending, published) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET graph = excluded.graph, layout = excluded.layout, pending = excluded.pending, published = excluded.published",
      this.graph, JSON.stringify(current), pending === null ? null : JSON.stringify(pending), this.publish.published);
    this.current = current;
    this.scaling.pending = pending;
    return current;
  }

  /** The graph's layout, made on first use with the instance's initial partitions and one index shard, or the counts given. */
  async layout(input: Readonly<{ graph: string; partitions?: number; shards?: number }>): Promise<Layout> {
    this.remember(input.graph);
    let current = this.current;
    if (current === null) {
      const partitions = input.partitions ?? settings(this.env).initialPartitions;
      if (!Number.isSafeInteger(partitions) || partitions < 1 || partitions > MAX_PARTITIONS) throw new RangeError(`a graph has 1 to ${MAX_PARTITIONS} partitions`);
      current = this.store({ current: initialLayout(partitions, input.shards ?? 1, Date.now()) });
    }
    if (this.scaling.pending !== null && this.scaling.installing === null) this.ctx.waitUntil(this.publishGrowth().catch((error: unknown) => this.fail("grow", error)));
    return current;
  }

  /**
   * Makes the graph's layout, and an empty manifest so the graph is listed before its first write.
   * An operator who knows the load to come may give it more partitions or shards to start with.
   */
  async create(input: Readonly<{ graph: string; partitions?: number; shards?: number }>): Promise<Readonly<{ layout: Layout; created: boolean }>> {
    const created = this.current === null;
    const layout = await this.layout(input);
    // Only bootstrap an empty manifest when nothing has been published yet, using a conditional
    // R2 PUT so a concurrent alarm() manifest publish is never overwritten (specs/root-create-manifest-clobber.spock).
    if (this.publish.published === 0 && (await this.env.INDEX.head(manifestKey(input.graph))) === null && this.publish.published === 0) {
      await this.putManifest(this.requireLayout(), 0, true);
    }
    return { layout, created };
  }

  async report(input: ShardReport): Promise<ReportAnswer> {
    this.remember(input.graph);
    const layout = this.current;
    if (layout === null) throw new Error(`root of ${input.graph} was reported to before it had a layout`);
    const versionBefore = layout.version;
    const prior = this.shards.get(input.leaf.prefix);
    const seq = input.seq ?? 0;
    // A late report: from before a split, or older than the last.
    const late = prior !== undefined && (prior.depth > input.leaf.depth || prior.watermark > input.watermark || (prior.depth === input.leaf.depth && prior.watermark === input.watermark && prior.seq > seq));
    const unchanged = prior !== undefined
      && prior.depth === input.leaf.depth
      && prior.watermark === input.watermark
      && prior.facts === input.facts
      && prior.seq === seq;
    if (!late && !unchanged) {
      // Persist before taking in memory so a refused SQL write never leaks unpersisted shard state into manifests.
      this.sql.exec("INSERT INTO shard_reports (prefix, depth, watermark, facts, seq, buckets) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (prefix) DO UPDATE SET depth = excluded.depth, watermark = excluded.watermark, facts = excluded.facts, seq = excluded.seq, buckets = excluded.buckets",
        input.leaf.prefix, input.leaf.depth, input.watermark, input.facts, seq, JSON.stringify(input.buckets));
      this.shards.set(input.leaf.prefix, { depth: input.leaf.depth, watermark: input.watermark, facts: input.facts, seq, buckets: input.buckets });
    }
    this.counters.reports++;
    if (input.load !== undefined) this.considerGrowth(input.load);
    if (input.split === true) this.considerSplit(input.leaf);
    const latestLayout = this.requireLayout();
    const layoutChanged = latestLayout.version !== versionBefore;
    const needsPublish = !unchanged
      || layoutChanged
      || this.publish.manifests === 0
      || (this.publish.manifestedSeq.get(input.leaf.prefix) ?? 0) < seq
      || this.graphWatermark(latestLayout) > this.publish.published;
    if (needsPublish) {
      if (this.publish.running !== null) this.publish.running.reported = true;
      else if (!this.publish.scheduled) await this.schedule(Math.max(Date.now(), this.publish.lastManifestAt + MANIFEST_GAP_MS));
    }
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "root.report", {
        shard: input.leaf.prefix,
        depth: input.leaf.depth,
        watermark: input.watermark,
        seq,
        published: this.publish.published,
        scheduled: this.publish.scheduled,
      });
    }
    return { watermark: this.publish.published, layout: this.requireLayout(), publishedSeq: this.publish.manifestedSeq.get(input.leaf.prefix) ?? 0 };
  }

  /**
   * Sets the alarm that writes the next manifest. It counts as set from the call on, so reports
   * meanwhile do not set it again, and is forgotten if storage refuses it: a report or an alarm
   * retry sets it again, instead of every later report taking it as set.
   */
  private async schedule(at: number): Promise<void> {
    this.publish.scheduled = true;
    try {
      await this.ctx.storage.setAlarm(at);
    } catch (error) {
      this.publish.scheduled = false;
      throw error;
    }
  }

  /** A Worker saw a partition refuse a call because it was overloaded. */
  async overloaded(input: Readonly<{ graph: string }>): Promise<void> {
    this.remember(input.graph);
    const now = Date.now();
    this.scaling.overloads = [...this.scaling.overloads.filter((at) => now - at < LOAD_WINDOW_MS), now];
    if (this.scaling.overloads.length >= GROW_ON_OVERLOADS) this.considerGrowth(null);
  }

  /**
   * Starts the index shards and answers the published watermark so restarted partitions can trim.
   * Publishing a manifest clears the start throttle (specs/shard-idle-wake.spock), so a write
   * arriving right after a shard stops on a clean confirm tick immediately wakes it.
   */
  async ensureIndexing(input: Readonly<{ graph: string; immediate?: boolean; force?: boolean }>): Promise<Readonly<{ watermark: number }>> {
    this.remember(input.graph);
    const now = Date.now();
    const immediate = input.immediate === true;
    const publishedSinceStart = this.publish.lastManifestAt > this.scaling.lastStartAt;
    const elapsed = now - this.scaling.lastStartAt;
    const due = input.force === true
      ? true
      : immediate
        ? elapsed >= IMMEDIATE_START_EVERY_MS || publishedSinceStart
        : elapsed >= START_SHARDS_EVERY_MS || publishedSinceStart;
    if (this.current !== null && due) {
      this.scaling.lastStartAt = now;
      await this.startShards(this.current, immediate);
    }
    return { watermark: this.publish.published };
  }

  private async startShards(layout: Layout, immediate = false): Promise<void> {
    const graph = this.requireGraph();
    await Promise.allSettled(layout.shards.map((leaf) => shardStub(this.env, graph, leaf.prefix).start({
      graph, leaf, layout, ...(immediate ? { immediate: true } : {}),
    }).catch((error: unknown) => {
      this.scaling.lastStartAt = 0;
      console.error(JSON.stringify({ event: "root.shard_start_failed", shard: leaf.prefix, error: String(error) }));
    })));
  }

  /** Grows the graph to `partitions` now, as its load would. For operators and tests. */
  async resize(input: Readonly<{ graph: string; partitions: number }>): Promise<Layout> {
    await this.layout({ graph: input.graph });
    if (!Number.isSafeInteger(input.partitions) || input.partitions > MAX_PARTITIONS) throw new RangeError(`a graph has at most ${MAX_PARTITIONS} partitions`);
    if (this.scaling.pending !== null) await this.publishGrowth();
    const current = this.requireLayout();
    if (input.partitions <= partitionCount(current)) return current;
    return this.grow(input.partitions);
  }

  /** Splits an index shard now, as its asking would. For operators and tests. */
  async split(input: Readonly<{ graph: string; prefix: number }>): Promise<Layout> {
    await this.layout({ graph: input.graph });
    if (this.scaling.pending !== null) await this.publishGrowth();
    const current = this.requireLayout();
    const leaf = current.shards.find((l) => l.prefix === input.prefix);
    if (leaf === undefined) throw new RangeError(`the graph has no index shard ${input.prefix}`);
    // Its half is made from what it hands over, so it must exist: a shard that never reported may never have started.
    if (!this.shards.has(leaf.prefix)) throw new RangeError(`index shard ${input.prefix} has not reported yet`);
    const split = this.store({ current: withSplit(current, leaf) });
    this.scaling.splitAt.set(leaf.prefix, Date.now());
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "root.split", {
        version: split.version,
        shards: split.shards.length,
        prefix: leaf.prefix,
      });
    }
    await this.startShards(split);
    return split;
  }

  private considerGrowth(load: Load | null): void {
    const layout = this.current;
    if (layout === null || this.scaling.installing !== null || this.scaling.pending !== null) return;
    const now = Date.now();
    const n = partitionCount(layout);
    const rate = load === null ? null : load.calls / Math.max(1, load.windowMs / 1_000);
    if (rate !== null) this.scaling.callsPerSecond = rate;
    if (now - this.scaling.lastGrewAt < GROW_EVERY_MS) return;
    const overloaded = this.scaling.overloads.filter((at) => now - at < LOAD_WINDOW_MS).length >= GROW_ON_OVERLOADS;
    const target = growthTarget({ partitions: n, callsPerSecond: rate, overloaded, growAboveCalls: settings(this.env).growAboveCalls });
    if (target === null) return;
    this.scaling.lastGrewAt = now;
    console.info(JSON.stringify({ event: "root.grow", graph: this.graph, from: n, to: target, callsPerSecond: rate, overloads: this.scaling.overloads.length }));
    this.ctx.waitUntil(this.grow(target).catch((error: unknown) => this.fail("grow", error)));
  }

  private considerSplit(leaf: Leaf): void {
    const layout = this.current;
    if (layout === null || this.scaling.installing !== null || this.scaling.pending !== null || !isLeaf(layout, leaf) || leaf.depth >= MAX_DEPTH) return;
    const now = Date.now();
    if (now - (this.scaling.splitAt.get(leaf.prefix) ?? 0) < SPLIT_EVERY_MS) return;
    this.store({ current: withSplit(layout, leaf) });
    this.scaling.splitAt.set(leaf.prefix, now);
    console.info(JSON.stringify({ event: "root.split", graph: this.graph, shard: leaf.prefix, depth: leaf.depth }));
  }

  /** Installs a layout with more partitions in partition 0, then publishes it with the epoch partition 0 chose. */
  private async grow(partitions: number): Promise<Layout> {
    this.store({ pending: withEra(this.requireLayout(), partitions, Date.now()) });
    return this.publishGrowth();
  }

  private publishGrowth(): Promise<Layout> {
    this.scaling.installing ??= (async () => {
      const next = this.scaling.pending;
      if (next === null) throw new Error("publishGrowth called without a pending layout");
      const graph = this.requireGraph();
      // Stamp `at` when installing/publishing, so earlierHomes covers the full token window from publish time
      // and partition 0 and the root hold the exact same era record.
      const attemptAt = Date.now();
      const stamped = { ...next, eras: next.eras.map((era, i) => (i === next.eras.length - 1 ? { ...era, at: attemptAt } : era)) };
      const { since, at } = await partitionStub(this.env, graph, 0).install({ graph, partition: 0, layout: partitionLayout(stamped) });
      const eras = next.eras.map((era, i) => (i === next.eras.length - 1 ? { ...era, since, at } : era));
      // A split never lands while a growth is pending, so the shards are the current layout's.
      const grown = this.store({ current: { ...this.requireLayout(), version: next.version, eras }, pending: null });
      this.scaling.lastGrewAt = Date.now();
      if (this.env.SPOCK_TRACE !== undefined) {
        await traceSpock(this.env, graph, "root.grow", {
          version: grown.version,
          partitions: partitionCount(grown),
          shards: grown.shards.length,
          since,
          at,
        });
      }
      this.ctx.waitUntil(this.startShards(grown).catch(() => undefined));
      return grown;
    })().finally(() => (this.scaling.installing = null));
    return this.scaling.installing;
  }

  private fail(what: string, error: unknown): void {
    this.errors.push(`${new Date().toISOString()} ${what}: ${String(error)}`);
    if (this.errors.length > 20) this.errors.shift();
    console.error(JSON.stringify({ event: `root.${what}_failed`, graph: this.graph, error: String(error) }));
  }

  /** The lowest watermark of the layout's shards, once each has reported; until then, what was published. */
  private graphWatermark(layout: Layout): number {
    let lowest = Infinity;
    for (const leaf of layout.shards) {
      const state = this.shards.get(leaf.prefix);
      if (state === undefined) return this.publish.published;
      lowest = Math.min(lowest, state.watermark);
    }
    return Math.max(this.publish.published, lowest === Infinity ? 0 : lowest);
  }

  /**
   * Each bucket's segments, from the shard that owns it, or from the deepest ancestor that still
   * owns it when the new half has never reported yet. Once the owning shard has reported, its
   * bucket list is authoritative (an omitted bucket was compacted to empty and must not fall back).
   */
  private manifestBuckets(layout: Layout): Record<string, readonly SegmentRef[]> {
    const buckets: Record<string, readonly SegmentRef[]> = {};
    for (let b = 0; b < BUCKETS; b++) {
      const owner = ownerOf(layout, b);
      const ownerState = this.shards.get(owner.prefix);
      let refs = ownerState?.buckets[b];
      if (ownerState === undefined) {
        let bestDepth = -1;
        for (const [prefix, state] of this.shards) {
          if (state.depth <= bestDepth || !owns({ depth: state.depth, prefix }, b)) continue;
          const held = state.buckets[b];
          if (held !== undefined) {
            bestDepth = state.depth;
            refs = held;
          }
        }
      }
      if (refs !== undefined) buckets[b] = refs;
    }
    return buckets;
  }

  private async putManifest(layout: Layout, watermark: number, onlyIfAbsent = false): Promise<void> {
    if (watermark < this.publish.published) return;
    const included = new Map<number, number>();
    for (const leaf of layout.shards) {
      const state = this.shards.get(leaf.prefix);
      if (state !== undefined) included.set(leaf.prefix, state.seq);
    }
    const graph = this.requireGraph();
    const manifest: Manifest = {
      graph, partitions: partitionCount(layout), shards: layout.shards.length, watermark,
      buckets: this.manifestBuckets(layout), updatedAt: Date.now(),
    };
    const putResult = await this.env.INDEX.put(manifestKey(graph), JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json" },
      ...(onlyIfAbsent ? { onlyIf: { etagDoesNotMatch: "*" } } : {}),
    });
    if (putResult === null) return;
    for (const [prefix, seq] of included) {
      this.publish.manifestedSeq.set(prefix, Math.max(this.publish.manifestedSeq.get(prefix) ?? 0, seq));
    }
  }

  /**
   * Syncs `published` from R2 once after boot or a failed SQL update so a restart or split never
   * overwrites R2's manifest with a lower watermark.
   */
  private async syncPublishedFromR2(): Promise<void> {
    if (this.publish.r2Synced || this.graph === null) return;
    const object = await this.env.INDEX.get(manifestKey(this.graph));
    if (object !== null) {
      const existing: unknown = await object.json();
      const wm = typeof existing === "object" && existing !== null && "watermark" in existing ? existing.watermark : undefined;
      if (typeof wm === "number" && Number.isSafeInteger(wm) && wm > this.publish.published) {
        this.sql.exec("UPDATE root SET published = ? WHERE id = 1", wm);
        this.publish.published = wm;
      }
    }
    this.publish.r2Synced = true;
  }

  override async alarm(): Promise<void> {
    // Writes what has been reported so far, then sets the next alarm if a shard reported meanwhile.
    this.publish.scheduled = false;
    const layout = this.current;
    if (layout === null || this.graph === null) return;
    if (this.scaling.pending !== null && this.scaling.installing === null) this.ctx.waitUntil(this.publishGrowth().catch((error: unknown) => this.fail("grow", error)));
    const started = Date.now();
    this.counters.alarms++;
    const run = { reported: false };
    this.publish.running = run;
    let putDone = false;
    let publishedLayout: Layout = layout;
    try {
      await this.syncPublishedFromR2();
      // Re-read this.current after async R2 I/O so concurrent publishGrowth()/split() commits
      // are never overwritten by a stale manifest (specs/root-alarm-fresh-layout.spock).
      const freshLayout = this.current;
      if (freshLayout === null || this.graph === null) return;
      publishedLayout = freshLayout;
      const watermark = this.graphWatermark(publishedLayout);
      await this.putManifest(publishedLayout, watermark);
      putDone = true;
      this.publish.lastManifestAt = Date.now();
      this.publish.manifests++;
      if (watermark > this.publish.published) {
        this.sql.exec("UPDATE root SET published = ? WHERE id = 1", watermark);
        this.publish.published = watermark;
      }
      if (this.env.SPOCK_TRACE !== undefined && this.graph !== null) {
        await traceSpock(this.env, this.graph, "root.manifest", {
          watermark: this.publish.published,
          layoutVersion: publishedLayout.version,
          shards: publishedLayout.shards.length,
          manifests: this.publish.manifests,
        });
      }
    } catch (error) {
      if (putDone) this.publish.r2Synced = false;
      this.fail("manifest", error);
      await this.schedule(Date.now() + MANIFEST_GAP_MS);
      return;
    } finally {
      this.publish.running = null;
      this.counters.lastAlarmMs = Date.now() - started;
      this.counters.maxAlarmMs = Math.max(this.counters.maxAlarmMs, this.counters.lastAlarmMs);
    }
    // Wake every configured projection for this graph; retry via the root alarm if any wake fails.
    const projectionRetry = await this.notifyProjections(publishedLayout);
    // R2 takes one write a second to a key, so the next manifest waits that long after this one.
    if ((run.reported || projectionRetry) && !this.publish.scheduled) {
      await this.schedule(Math.max(Date.now() + 100, this.publish.lastManifestAt + MANIFEST_GAP_MS));
    }
    this.notifyPartitions(publishedLayout);
  }

  /**
   * Wakes every configured projection matching this graph once the manifest passes what it was last
   * woken for. Returns whether any wake failed so the root schedules a retry alarm (RFD0016,
   * specs/projection-delivery.spock).
   */
  private async notifyProjections(layout: Layout): Promise<boolean> {
    if (this.env.PROJECTIONS === undefined || this.publish.published === 0 || this.graph === null) return false;
    const graph = this.graph;
    const matching = readProjectionsConfig(this.env.PROJECTIONS_CONFIG).filter((c) => projectionMatchesGraph(c, graph));
    if (matching.length === 0) return false;
    const w = this.publish.published;
    const partitions = partitionCount(layout);
    let anyFailed = false;
    await Promise.all(matching.map(async (config) => {
      if ((this.publish.projectionNotified.get(config.name) ?? 0) >= w) return;
      try {
        await projectionStub(this.env, graph, config.name).wake({ graph, projection: config.name, watermark: w, partitions });
        this.publish.projectionNotified.set(config.name, Math.max(this.publish.projectionNotified.get(config.name) ?? 0, w));
        if (this.env.SPOCK_TRACE !== undefined) {
          await traceSpock(this.env, graph, "root.wake_projection", { projection: config.name, watermark: w, ok: true });
        }
      } catch (error) {
        anyFailed = true;
        if (this.env.SPOCK_TRACE !== undefined) {
          await traceSpock(this.env, graph, "root.wake_projection", { projection: config.name, watermark: w, ok: false });
        }
        this.fail(`projection:${config.name}`, error);
      }
    }));
    return anyFailed;
  }

  /** Partitions only need the watermark to trim, so a slow partition must not hold up the next manifest. */
  private notifyPartitions(layout: Layout): void {
    if (this.publish.published <= this.publish.notified || Date.now() - this.publish.lastNotifyAt < NOTIFY_GAP_MS) return;
    if (this.publish.notifying) {
      this.counters.skippedNotifies++;
      return;
    }
    const w = this.publish.published, graph = this.requireGraph(), n = partitionCount(layout);
    this.publish.notifying = true;
    this.publish.lastNotifyAt = Date.now();
    const t0 = Date.now();
    this.ctx.waitUntil((async () => {
      let allOk = true;
      for (let from = 0; from < n; from += NOTIFY_BATCH) {
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(NOTIFY_BATCH, n - from) }, (_, i) => partitionStub(this.env, graph, from + i).watermark({ watermark: w })),
        );
        if (results.some((r) => r.status === "rejected")) allOk = false;
      }
      // Only advance `notified` when every partition received `w` so failed notifications retry (specs/root-notify-partitions-partial-failure.spock).
      if (allOk) this.publish.notified = Math.max(this.publish.notified, w);
      this.counters.notifyRounds++;
      this.counters.lastNotifyMs = Date.now() - t0;
    })().finally(() => (this.publish.notifying = false)));
  }

  async status(): Promise<RootStatus> {
    const l = this.current;
    return {
      graph: this.graph, layout: l, partitions: l === null ? 0 : partitionCount(l), shards: l?.shards.length ?? 0, watermark: this.publish.published,
      stalenessMs: this.publish.published > 0 ? Date.now() - epochEndMs(this.publish.published) : 0,
      shardWatermarks: Object.fromEntries((l?.shards ?? []).map((leaf) => [String(leaf.prefix), this.shards.get(leaf.prefix)?.watermark ?? 0])),
      indexed: { facts: (l?.shards ?? []).reduce((n, leaf) => n + (this.shards.get(leaf.prefix)?.facts ?? 0), 0) },
      manifests: this.publish.manifests, lastManifestAt: this.publish.lastManifestAt,
      growth: { installing: this.scaling.installing !== null || this.scaling.pending !== null, lastGrewAt: this.scaling.lastGrewAt, callsPerSecond: this.scaling.callsPerSecond, overloads: this.scaling.overloads.length },
      counters: { ...this.counters }, errors: this.errors,
    };
  }
}
