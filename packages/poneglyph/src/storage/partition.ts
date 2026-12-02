// One partition of a graph: a short log of whole transactions (RFD0008, "Partitions").
//
// A write is stamped with a key and stored in one SQLite row with the other calls that arrived
// while the previous commit was in flight (group commit). The partition reads nothing to answer a
// write: client request tokens are looked up in memory, in a map rebuilt from the rows it still
// holds when it starts. Once the watermark has passed a row and the token window has too, the
// partition writes it to the graph's log in R2 (log.ts), and only then deletes it.
//
// While it holds rows the index has not reached, a partition checks every INDEX_CHECK_MS that the
// index shards run, and has the root start them: a shard stops when idle and may fail, and with no
// new writes nothing else would start it again.
//
// A graph grows by adding partitions (RFD0011, specs/growing-partitions.ts). Every call that may be
// a partition's first carries the caller's layout, so a partition the layout added knows the epoch
// it starts at before it stamps or closes anything. A write with a client request token goes to the
// token's home; a home that the token moved to within the token window claims it from its earlier
// homes first, and a partition that knows a layout refuses tokens whose home it no longer is. Partition 0
// holds the layout before it is published, and caps the covered epoch of a shard that reads an
// older one.

import { DurableObject } from "cloudflare:workers";
import type { FactDraft } from "../domain/fact.js";
import type { FactValue } from "../domain/fact-value.js";
import { newTransactionId, type TransactionId } from "../domain/identifiers.js";
import { partitionStub, rootStub, settings, type StorageEnv } from "./environment.js";
import { BUCKETS, bucketOf, type StoredTx, type WireFact } from "./facts.js";
import { Histogram, type HistogramData } from "./histogram.js";
import { epochOf, hash32, stampTs, wallEpoch, type Key } from "./keys.js";
import { capFor, earlierHomes, floorOf, homeOf, newer, partitionCount, type PartitionLayout } from "./layout.js";
import { MAX_CHUNK_BYTES, writeLogChunk, type LogRows } from "./log.js";

const MAX_ROW_BYTES = 1_500_000; // under SQLite's 2 MB per value
const TRIM_EVERY_MS = 10_000;
const START_INDEXER_EVERY_MS = 60_000;
/** How far back the calls a partition reports for its graph's growth reach. */
const LOAD_WINDOW_MS = 5_000;
/** Clocks of the root and the partitions differ a little, and Workers cache layouts for 10 s: an era that ended this much past the token window is still claimed from. */
const CLOCK_SLACK_MS = 45_000;
/** Durable Objects in one isolate share its thread; partitions report this to show how they were packed. */
let isolate: string | undefined;
// Random values are not allowed at global scope, so the id is made on first use, inside a handler.
const isolateId = (): string => (isolate ??= crypto.randomUUID().slice(0, 8));
// Recent rows, parsed: every index shard reads them each second. Counted in facts, since one
// transaction holds up to 1,000 of them and the object has 128 MB.
const PARSED_CACHE_FACTS = 50_000;

export type AppendInput = Readonly<{
  graph: string;
  partition: number;
  /** The layout the Worker routed the write by. */
  layout: PartitionLayout;
  facts: readonly FactDraft[];
  tokenHash: string | null;
  payloadHash: string;
  session: string;
  after: number;
  /** The request's size, to keep one SQLite row under 2 MB without serializing twice. */
  bytes: number;
}>;

/** `sameSession`: whether the session that made a replayed write is the caller's. `moved`: the token's home is another partition in `layout`. */
export type AppendResult =
  | Readonly<{ kind: "stored"; txId: TransactionId; key: Key }>
  | Readonly<{ kind: "replayed"; txId: TransactionId; key: Key; sameSession: boolean }>
  | Readonly<{ kind: "conflict" }>
  | Readonly<{ kind: "moved"; layout: PartitionLayout }>;

export type HandoffInput = Readonly<{ partition: number; from: number; maxFacts: number; maxBytes: number; shard: number; shards: number; layout: PartitionLayout }>;

/**
 * `covered`: the highest epoch whose facts for the shard are all in `facts` (or were handed off
 * before). `layout`: the partition's, when newer than the shard's. `calls`: the writes it took in
 * the last few seconds, and `windowMs` how long that is.
 */
export type Handoff = Readonly<{ closed: number; covered: number; txs: number; facts: WireFact[]; layout: PartitionLayout | null; calls: number; windowMs: number; pending: number }>;
export type Claim = Readonly<{ record: TokenRecord | null }>;
export type Tail = Readonly<{ txs: StoredTx[]; floor: number }>;

type StoredEntry = StoredTx & Readonly<{ tokenHash: string | null; payloadHash: string; bytes: number }>;
type RowMeta = { seq: number; epochMax: number; createdAt: number; bytes: number; tokens: [hash: string, txId: TransactionId][] };
export type TokenRecord = Readonly<{ txId: TransactionId; key: Key; payloadHash: string; session: string }>;
/** A row's `tokens` column: one entry per write that came with a client request token. */
type TokenEntry = readonly [hash: string, txId: TransactionId, ts: number, partition: number, offset: number, payloadHash: string, session: string];
type Waiting = { input: AppendInput; resolve: (r: AppendResult) => void; reject: (e: unknown) => void };

export type PartitionStats = Readonly<{
  partition: number; commits: number; txs: number; replays: number; conflicts: number; maxBatch: number;
  rows: number; tokens: number; closed: number; floor: number; indexed: number; archived: number; lastEpoch: number; pending: number; startedAt: number;
  /** The layout version it knows, and the writes it took in the last few seconds. */
  layoutVersion: number; calls: number;
  /** How many times this partition has started, including this one. */
  boots: number;
  isolate: string;
  /** The data center this partition runs in, once it has looked. */
  colo: string | null;
  /** From an append's handler starting to its answer: the partition's own service time, queueing in it included. */
  service: HistogramData;
}>;

export class PartitionDO extends DurableObject<StorageEnv> {
  private readonly sql = this.ctx.storage.sql;
  private rows: RowMeta[] = [];
  private readonly tokens = new Map<string, TokenRecord>();
  /** Tokens a claim found in an earlier home, kept for the token window so retries are answered here. */
  private readonly claimed = new Map<string, { record: TokenRecord; at: number }>();
  private readonly inFlightTokens = new Map<string, Promise<AppendResult>>();
  private known: PartitionLayout | null = null;
  /** Writes taken, by second, for the last LOAD_WINDOW_MS. */
  private readonly calls = new Map<number, number>();
  private pending: Waiting[] = [];
  private flushing = false;
  private partition = -1;
  private lastTs = 0;
  private nextOffset = 0;
  private closed = 0;
  private floor = 0;
  private indexed = 0;
  /** The last row written to the graph's log in R2: rows up to it may be deleted. */
  private archived = 0;
  private trimming: Promise<void> | null = null;
  private lastTrim = 0;
  private lastIndexerStart = 0;
  private graph: string | null = null;
  /** Whether the index check is set. Kept here, as the root does: during an alarm, storage may still report the running one. */
  private checkScheduled = false;
  private boots = 0;
  private readonly parsed = new Map<number, readonly StoredTx[]>();
  private parsedFacts = 0;
  private readonly service = new Histogram();
  private colo: string | null = null;
  private coloAsked = false;
  private readonly counters = { commits: 0, txs: 0, replays: 0, conflicts: 0, maxBatch: 0, startedAt: Date.now() };

  constructor(ctx: DurableObjectState, env: StorageEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    // AUTOINCREMENT: a row number is never reused, even once every row has been deleted, since the
    // graph's log in R2 names its chunks by them.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, epoch_max INTEGER NOT NULL, ts_max INTEGER NOT NULL, offset_max INTEGER NOT NULL,
      created_at INTEGER NOT NULL, tokens TEXT NOT NULL, batch TEXT NOT NULL)`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS graph (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS layout (id INTEGER PRIMARY KEY CHECK (id = 1), layout TEXT NOT NULL)");
    this.graph = this.sql.exec<{ name: string }>("SELECT name FROM graph").toArray()[0]?.name ?? null;
    const layout = this.sql.exec<{ layout: string }>("SELECT layout FROM layout").toArray()[0];
    this.known = layout === undefined ? null : (JSON.parse(layout.layout) as PartitionLayout);
    for (const row of this.sql.exec<{ name: string; value: number }>("SELECT name, value FROM state")) {
      if (row.name === "closed") this.closed = row.value;
      if (row.name === "floor") this.floor = row.value;
      if (row.name === "partition") this.partition = row.value;
      if (row.name === "boots") this.boots = row.value;
      if (row.name === "archived") this.archived = row.value;
    }
    this.setState("boots", this.boots + 1);
    this.boots++;
    // Rebuild the token map from the rows' small `tokens` column; `batch` is not read.
    for (const row of this.sql.exec<{ seq: number; epoch_max: number; ts_max: number; offset_max: number; created_at: number; tokens: string; bytes: number }>(
      "SELECT seq, epoch_max, ts_max, offset_max, created_at, tokens, length(batch) AS bytes FROM log ORDER BY seq")) {
      // The partition wrote these rows itself, so their ids are its own TransactionIds.
      const entries = JSON.parse(row.tokens) as TokenEntry[];
      for (const entry of entries) this.rememberToken(entry);
      this.rows.push({ seq: row.seq, epochMax: row.epoch_max, createdAt: row.created_at, bytes: row.bytes, tokens: entries.map((e) => [e[0], e[1]]) });
      this.lastTs = Math.max(this.lastTs, row.ts_max);
      this.nextOffset = Math.max(this.nextOffset, row.offset_max + 1);
    }
  }

  private remember(partition: number): void {
    if (this.partition === partition) return;
    if (this.partition !== -1) throw new Error(`partition ${this.partition} was called as ${partition}`);
    this.setState("partition", partition);
    this.partition = partition;
  }

  private rememberGraph(graph: string): void {
    if (this.graph === graph) return;
    if (this.graph !== null) throw new Error(`partition of ${this.graph} was called for ${graph}`);
    this.sql.exec("INSERT INTO graph (id, name) VALUES (1, ?)", graph);
    this.graph = graph;
  }

  /**
   * Takes a newer layout, and keeps it before answering: a partition that knows a layout refuses
   * tokens whose home it is not (rule claimsFence). A partition the layout added closes the epochs
   * before its era (rule newPartitionsStartAtTheirEpoch).
   */
  private learn(layout: PartitionLayout): void {
    const next = this.known === null ? layout : newer(this.known, layout);
    if (next === this.known) return;
    const closed = Math.max(this.closed, floorOf(next, this.partition) - 1);
    // Stored together, and taken only once stored: partition 0 answers a repeated install from the
    // layout it knows, so a layout known but never stored would answer an era a restart forgets.
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO layout (id, layout) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET layout = excluded.layout", JSON.stringify(next));
      if (closed > this.closed) this.setState("closed", closed);
    });
    this.known = next;
    this.closed = closed;
  }

  /** Index shards keep themselves scheduled; partitions ask the root to start them and learn its published watermark. */
  private ensureIndexer(graph: string): Promise<void> {
    const now = Date.now();
    if (now - this.lastIndexerStart < START_INDEXER_EVERY_MS) return Promise.resolve();
    this.lastIndexerStart = now;
    return rootStub(this.env, graph).ensureIndexing({ graph }).then((answer) => {
      if (answer && typeof answer.watermark === "number") this.indexed = Math.max(this.indexed, answer.watermark);
    }).catch((error: unknown) => {
      this.lastIndexerStart = 0;
      console.error(JSON.stringify({ event: "partition.indexing_start_failed", partition: this.partition, error: String(error) }));
    });
  }

  private countCall(now: number): void {
    const second = Math.floor(now / 1_000);
    this.calls.set(second, (this.calls.get(second) ?? 0) + 1);
    if (this.calls.size > LOAD_WINDOW_MS / 1_000 + 1) {
      for (const at of this.calls.keys()) if (at <= second - LOAD_WINDOW_MS / 1_000) this.calls.delete(at);
    }
  }

  private callsIn(now: number): number {
    const second = Math.floor(now / 1_000);
    let n = 0;
    for (const [at, count] of this.calls) if (at > second - LOAD_WINDOW_MS / 1_000) n += count;
    return n;
  }

  private async scheduleCheck(): Promise<void> {
    if (this.checkScheduled) return;
    this.checkScheduled = true;
    try {
      await this.ctx.storage.setAlarm(Date.now() + settings(this.env).indexCheckMs);
    } catch (error) {
      this.checkScheduled = false;
      throw error;
    }
  }

  /** The index check: starts the shards if the index has not reached every row held, trims, and stays set while rows are held. */
  override async alarm(): Promise<void> {
    this.checkScheduled = false;
    if (this.graph === null || this.rows.length === 0) return;
    if (this.rows[this.rows.length - 1]!.epochMax > this.indexed) {
      this.lastIndexerStart = 0;
      await this.ensureIndexer(this.graph);
    }
    try {
      await this.trim(Date.now());
    } catch (error) {
      // The rows stay until a later trim archives them; the check must stay set to try again.
      console.error(JSON.stringify({ event: "partition.trim_failed", partition: this.partition, error: String(error) }));
    }
    if (this.rows.length > 0) await this.scheduleCheck();
  }

  private setState(name: string, value: number): void {
    this.sql.exec("INSERT INTO state (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", name, value);
  }

  async append(input: AppendInput): Promise<AppendResult> {
    this.remember(input.partition);
    this.rememberGraph(input.graph);
    this.learn(input.layout);
    void this.ensureIndexer(input.graph);
    void this.scheduleCheck().catch(() => undefined);
    if (!this.coloAsked) {
      this.coloAsked = true;
      void fetch("https://cloudflare.com/cdn-cgi/trace").then((r) => r.text()).then((t) => (this.colo = /^colo=(\w+)$/m.exec(t)?.[1] ?? null)).catch(() => undefined);
    }
    const now = Date.now();
    this.countCall(now);
    if (input.tokenHash === null) return this.enqueue(input, now);
    const hash = input.tokenHash;
    const prior = this.tokens.get(hash) ?? this.claimed.get(hash)?.record;
    if (prior) return this.replay(prior, input);
    const inFlight = this.inFlightTokens.get(hash);
    if (inFlight) {
      const first = await inFlight;
      const record = this.tokens.get(hash) ?? this.claimed.get(hash)?.record;
      if (first.kind === "conflict" || first.kind === "moved" || !record) return first;
      return this.replay(record, input);
    }
    const layout = this.known!;
    const seed = hash32(hash);
    if (homeOf(seed, partitionCount(layout)) !== this.partition) return { kind: "moved", layout };
    const earlier = earlierHomes(layout, seed, now, settings(this.env).tokenWindowMs + CLOCK_SLACK_MS);
    const result = earlier.length === 0 ? this.enqueue(input, now) : this.claimThenStore(input, earlier, now);
    this.inFlightTokens.set(hash, result);
    void result.finally(() => this.inFlightTokens.delete(hash)).catch(() => {});
    return result;
  }

  /** Stores the write with the next group commit. */
  private enqueue(input: AppendInput, arrived: number): Promise<AppendResult> {
    return new Promise<AppendResult>((resolve, reject) => {
      this.pending.push({ input, resolve: (r) => {
        this.service.record(Date.now() - arrived);
        resolve(r);
      }, reject });
      if (!this.flushing) void this.flush();
    });
  }

  /**
   * The token moved here within the token window: asks its earlier homes first (rule
   * movedTokensAreClaimed). One that holds it answers the write; otherwise none of them will store
   * it from now on, and it is stored here.
   */
  private async claimThenStore(input: AppendInput, earlier: readonly number[], arrived: number): Promise<AppendResult> {
    const hash = input.tokenHash!;
    const answers = await Promise.all(earlier.map((p) =>
      partitionStub(this.env, input.graph, p).claim({ graph: input.graph, partition: p, tokenHash: hash, layout: this.known! })));
    const found = answers.find((a) => a.record !== null)?.record;
    if (found) {
      this.claimed.set(hash, { record: found, at: Date.now() });
      return this.replay(found, input);
    }
    // If this partition learned a newer layout while awaiting claims, defer to the new home.
    const layout = this.known!;
    if (homeOf(hash32(hash), partitionCount(layout)) !== this.partition) return { kind: "moved", layout };
    return this.enqueue(input, arrived);
  }

  /**
   * Another partition, now the token's home, asks whether this one holds it. Keeps the asker's
   * layout first, so from now on this partition refuses the token (rule claimsFence), and waits for
   * a write of the token it is storing.
   */
  async claim(input: Readonly<{ graph: string; partition: number; tokenHash: string; layout: PartitionLayout }>): Promise<Claim> {
    this.remember(input.partition);
    this.rememberGraph(input.graph);
    this.learn(input.layout);
    const inFlight = this.inFlightTokens.get(input.tokenHash);
    if (inFlight) await inFlight.catch(() => undefined);
    return { record: this.tokens.get(input.tokenHash) ?? this.claimed.get(input.tokenHash)?.record ?? null };
  }

  /**
   * Partition 0 only: keeps a layout the root is about to publish, starting its newest era one past
   * the last epoch this partition closed (rule layoutThroughPartitionZero). No shard's watermark
   * is past that epoch, since every shard reads this partition on every flush. Called again with
   * the same version, as a root that restarted does, it answers the epoch it chose.
   */
  async install(input: Readonly<{ graph: string; partition: number; layout: PartitionLayout }>): Promise<Readonly<{ since: number; at: number }>> {
    this.remember(input.partition);
    this.rememberGraph(input.graph);
    if (this.partition !== 0) throw new Error(`partition ${this.partition} was asked to install a layout; only partition 0 is`);
    const era = input.layout.eras[input.layout.eras.length - 1]!;
    if (this.known !== null && this.known.version >= input.layout.version) {
      const held = this.known.eras.find((e) => e.version === era.version);
      if (held === undefined) throw new Error(`partition 0 knows layout ${this.known.version} and has no era of version ${era.version}`);
      return { since: held.since, at: held.at };
    }
    const since = this.closed + 1;
    this.learn({ version: input.layout.version, eras: input.layout.eras.map((e) => (e === era ? { ...e, since } : e)) });
    return { since, at: era.at };
  }

  /** The answer to a write whose client request token is already stored: the first write, or a conflict. */
  private replay(record: TokenRecord, input: AppendInput): AppendResult {
    if (record.payloadHash !== input.payloadHash) {
      this.counters.conflicts++;
      return { kind: "conflict" };
    }
    this.counters.replays++;
    return { kind: "replayed", txId: record.txId, key: record.key, sameSession: record.session === input.session };
  }

  private rememberToken([hash, txId, ts, partition, offset, payloadHash, session]: TokenEntry): void {
    this.tokens.set(hash, { txId, key: { ts, partition, offset }, payloadHash, session });
  }

  /** Commits what is pending as one atomic SQLite transaction, waits until durable, then takes what arrived meanwhile. */
  private async flush(): Promise<void> {
    this.flushing = true;
    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.pending.length);
        const now = Date.now();
        let lastTs = this.lastTs;
        let nextOffset = this.nextOffset;
        const entries: StoredEntry[] = batch.map(({ input }) => {
          const ts = stampTs({ lastTs, nowMs: now, after: input.after, closedEpoch: this.closed });
          lastTs = ts;
          return { txId: newTransactionId(), key: { ts, partition: this.partition, offset: nextOffset++ }, session: input.session, facts: input.facts, tokenHash: input.tokenHash, payloadHash: input.payloadHash, bytes: input.bytes };
        });
        const inserted: { seq: number; batch: readonly StoredTx[]; meta: RowMeta; tokens: TokenEntry[] }[] = [];
        try {
          // Commit every row of the batch together, and adopt into memory only after commit
          // (specs/partition-commit.spock).
          this.ctx.storage.transactionSync(() => {
            for (const group of byRowSize(entries)) inserted.push(this.insertRow(group, now));
          });
        } catch (error) {
          for (const w of batch) w.reject(error);
          continue;
        }
        this.lastTs = lastTs;
        this.nextOffset = nextOffset;
        for (const row of inserted) {
          this.rememberParsed(row.seq, row.batch);
          this.rows.push(row.meta);
          for (const entry of row.tokens) this.rememberToken(entry);
        }
        try {
          await this.ctx.storage.sync();
        } catch (error) {
          for (const w of batch) w.reject(error);
          continue;
        }
        this.counters.commits++;
        this.counters.txs += entries.length;
        this.counters.maxBatch = Math.max(this.counters.maxBatch, entries.length);
        batch.forEach((w, i) => w.resolve({ kind: "stored", txId: entries[i]!.txId, key: entries[i]!.key }));
      }
    } finally {
      this.flushing = false;
    }
  }

  private insertRow(group: StoredEntry[], now: number): { seq: number; batch: readonly StoredTx[]; meta: RowMeta; tokens: TokenEntry[] } {
    const last = group[group.length - 1]!;
    const tokens = group.filter((e) => e.tokenHash !== null).map((e): TokenEntry => [e.tokenHash!, e.txId, e.key.ts, e.key.partition, e.key.offset, e.payloadHash, e.session]);
    const batch = group.map(({ txId, key, session, facts }) => ({ txId, key, session, facts }));
    const epochMax = epochOf(last.key.ts);
    const text = JSON.stringify(batch);
    const cursor = this.sql.exec<{ seq: number }>(
      "INSERT INTO log (epoch_max, ts_max, offset_max, created_at, tokens, batch) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
      epochMax, last.key.ts, last.key.offset, now, JSON.stringify(tokens), text);
    const seq = cursor.one().seq;
    return { seq, batch, meta: { seq, epochMax, createdAt: now, bytes: text.length, tokens: tokens.map((t) => [t[0], t[1]]) }, tokens };
  }

  /**
   * Closes the epochs before the current one and hands an index shard the facts in its buckets
   * above `from`, whole epochs at a time, until it has read about `maxFacts` facts or handed about
   * `maxBytes` bytes of them: a shard that falls behind catches up in steps both sides can hold,
   * instead of asking for everything at once. The closed epoch is stored before it is reported (rule
   * closedEpochsStayClosed), and later writes are stamped above it.
   */
  async handoff(input: HandoffInput): Promise<Handoff> {
    this.remember(input.partition);
    this.learn(input.layout);
    const now = Date.now();
    const closed = Math.max(this.closed, wallEpoch(now) - 1);
    if (closed > this.closed) {
      this.setState("closed", closed);
      this.closed = closed;
    }
    // A shard that reads an older layout than partition 0 knows stays below the partitions it does not read yet.
    const limit = this.partition === 0 && this.known !== null ? Math.min(closed, capFor(this.known, input.layout.version)) : closed;
    const facts: WireFact[] = [];
    let read = 0, bytes = 0, txs = 0, current = -1, covered = limit;
    for (const tx of this.txsAbove(input.from)) {
      const epoch = epochOf(tx.key.ts);
      if (epoch > limit) break;
      if (epoch !== current) {
        // Whole epochs only, and always at least one, so a shard that is behind still moves.
        if (current !== -1 && (read >= input.maxFacts || bytes >= input.maxBytes)) {
          covered = current;
          break;
        }
        current = epoch;
      }
      txs++;
      read += tx.facts.length;
      tx.facts.forEach((f, index) => {
        if (bucketOf(f.field, BUCKETS) % input.shards !== input.shard) return;
        facts.push([tx.key.ts, tx.key.partition, tx.key.offset, index, f.source, f.entity, f.field, f.value, f.retraction ? 1 : 0]);
        bytes += factBytes(f);
      });
    }
    const layout = this.known !== null && this.known.version > input.layout.version ? this.known : null;
    return { closed, covered, txs, facts, layout, calls: this.callsIn(now), windowMs: LOAD_WINDOW_MS, pending: this.pending.length };
  }

  /** The session's transactions above the reader's watermark, and how far rows are deleted. (Not `tail`: Workers reserve that name for Tail Workers.) */
  async sessionTail(input: Readonly<{ session: string; watermark: number }>): Promise<Tail> {
    const txs: StoredTx[] = [];
    for (const tx of this.txsAbove(input.watermark)) if (tx.session === input.session) txs.push(tx);
    return { txs, floor: this.floor };
  }

  /** Transactions in epochs above `epoch`, in key order, parsing rows only as they are reached. */
  private *txsAbove(epoch: number): Generator<StoredTx> {
    // Stamps never go down, so rows are sorted by epochMax and transactions by key.
    let lo = 0, hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.rows[mid]!.epochMax > epoch) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < this.rows.length; i++) {
      const seq = this.rows[i]!.seq;
      let batch = this.parsed.get(seq);
      if (batch === undefined) {
        batch = JSON.parse(this.sql.exec<{ batch: string }>("SELECT batch FROM log WHERE seq = ?", seq).one().batch) as StoredTx[];
        this.rememberParsed(seq, batch);
      }
      for (const tx of batch) if (epochOf(tx.key.ts) > epoch) yield tx;
    }
  }

  private rememberParsed(seq: number, batch: readonly StoredTx[]): void {
    this.parsed.set(seq, batch);
    this.parsedFacts += factCount(batch);
    while (this.parsedFacts > PARSED_CACHE_FACTS && this.parsed.size > 1) {
      const [oldest, held] = this.parsed.entries().next().value!;
      this.parsed.delete(oldest);
      this.parsedFacts -= factCount(held);
    }
  }

  async watermark(input: Readonly<{ watermark: number }>): Promise<void> {
    this.indexed = Math.max(this.indexed, input.watermark);
    if (this.rows.length > 0) void this.scheduleCheck().catch(() => undefined);
    const now = Date.now();
    if (now - this.lastTrim >= TRIM_EVERY_MS) {
      this.lastTrim = now;
      // The root does not wait for the archive: a slow PUT must not hold up its next manifest.
      this.trim(now).catch((error: unknown) => console.error(JSON.stringify({ event: "partition.trim_failed", partition: this.partition, error: String(error) })));
    }
  }

  /** The rows above `after`, as the graph's log reader reads them, and how far rows are archived. */
  async logRows(input: Readonly<{ after: number; limit: number }>): Promise<LogRows> {
    const limit = Math.max(1, Math.min(256, Math.floor(input.limit)));
    const rows = this.sql.exec<{ seq: number; batch: string }>("SELECT seq, batch FROM log WHERE seq > ? ORDER BY seq LIMIT ?", input.after, limit)
      .toArray().map((row) => ({ seq: row.seq, txs: JSON.parse(row.batch) as StoredTx[] }));
    return { archived: this.archived, rows };
  }

  /**
   * The highest row whose transactions are all at or below `watermark`, so a backfill can anchor
   * live log tailing at `watermark` without scanning earlier history.
   */
  async logHead(input: Readonly<{ watermark: number }>): Promise<Readonly<{ seq: number; ts: number; offset: number; archived: number }>> {
    const row = this.sql.exec<{ seq: number; ts_max: number; offset_max: number }>(
      "SELECT seq, ts_max, offset_max FROM log WHERE epoch_max <= ? ORDER BY seq DESC LIMIT 1",
      input.watermark,
    ).toArray()[0];
    if (row !== undefined) return { seq: row.seq, ts: row.ts_max, offset: row.offset_max, archived: this.archived };
    // Every row <= watermark was already archived (or none exists yet): archived rows all had epochMax <= indexed.
    return { seq: this.archived, ts: 0, offset: 0, archived: this.archived };
  }

  /** One trim at a time: the index check and the root's watermark both start one. */
  private trim(now: number): Promise<void> {
    this.trimming ??= this.archiveAndTrim(now).finally(() => (this.trimming = null));
    return this.trimming;
  }

  /**
   * Writes the rows the index holds and the token window has passed to the graph's log, in chunks
   * of at most MAX_CHUNK_BYTES, then deletes them. A chunk starts after the last row archived,
   * which is stored only once its PUT succeeded: a retry after a crash writes the same key again,
   * with at least the rows it had, so chunks never overlap.
   */
  private async archiveAndTrim(now: number): Promise<void> {
    const graph = this.graph;
    if (graph === null) return;
    const cutoff = now - settings(this.env).tokenWindowMs;
    for (const [hash, held] of this.claimed) if (held.at < cutoff) this.claimed.delete(hash);
    let n = 0;
    while (n < this.rows.length && this.rows[n]!.epochMax <= this.indexed && this.rows[n]!.createdAt < cutoff) n++;
    if (n === 0) return;
    const due = this.rows.slice(0, n).filter((row) => row.seq > this.archived);
    for (let i = 0; i < due.length;) {
      let j = i + 1, bytes = due[i]!.bytes;
      while (j < due.length && bytes + due[j]!.bytes <= MAX_CHUNK_BYTES) bytes += due[j++]!.bytes;
      const first = due[i]!.seq, last = due[j - 1]!.seq;
      const batches = this.sql.exec<{ batch: string }>("SELECT batch FROM log WHERE seq >= ? AND seq <= ? ORDER BY seq", first, last).toArray().map((r) => r.batch);
      await writeLogChunk(this.env.INDEX, { graph, partition: this.partition, first, last, batches });
      this.setState("archived", last);
      this.archived = last;
      i = j;
    }
    // The rows go with the floor that marks them deleted: a floor below deleted rows would pass a
    // read whose tail lacks them as complete (rule trimmedTailsRestartReads).
    const last = this.rows[n - 1]!;
    const floor = Math.max(this.floor, last.epochMax);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM log WHERE seq <= ?", last.seq);
      this.setState("floor", floor);
    });
    const gone = this.rows.splice(0, n);
    this.floor = floor;
    // A token reused after the window maps to a newer row; keep that mapping.
    for (const row of gone) {
      for (const [hash, txId] of row.tokens) if (this.tokens.get(hash)?.txId === txId) this.tokens.delete(hash);
      const held = this.parsed.get(row.seq);
      if (held) {
        this.parsed.delete(row.seq);
        this.parsedFacts -= factCount(held);
      }
    }
  }

  async stats(): Promise<PartitionStats> {
    return {
      partition: this.partition, ...this.counters, rows: this.rows.length, tokens: this.tokens.size, closed: this.closed,
      floor: this.floor, indexed: this.indexed, archived: this.archived, lastEpoch: epochOf(this.lastTs), pending: this.pending.length, boots: this.boots, isolate: isolateId(), colo: this.colo, service: this.service.toData(),
      layoutVersion: this.known?.version ?? 0, calls: this.callsIn(Date.now()),
    };
  }
}

function byRowSize(entries: StoredEntry[]): StoredEntry[][] {
  const groups: StoredEntry[][] = [];
  let group: StoredEntry[] = [], bytes = 0;
  for (const e of entries) {
    const size = e.bytes + 200;
    if (group.length > 0 && bytes + size > MAX_ROW_BYTES) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(e);
    bytes += size;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** About how many bytes a fact takes as a WireFact in JSON: what bounds a handoff, and the shard's memory with it. */
export function factBytes(f: FactDraft): number {
  return 48 + f.source.length + f.entity.length + f.field.length + valueBytes(f.value);
}

function valueBytes(v: FactValue): number {
  switch (v.type) {
    case "null":
    case "boolean": return 24;
    case "bytes": return 24 + 4 * v.value.length;
    case "list":
    case "map": return JSON.stringify(v).length;
    default: return 24 + v.value.length;
  }
}

function factCount(batch: readonly StoredTx[]): number {
  let n = 0;
  for (const tx of batch) n += tx.facts.length;
  return n;
}
