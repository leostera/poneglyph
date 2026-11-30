// One partition of a graph: a short log of whole transactions (RFD0008, "Partitions").
//
// A write is stamped with a key and stored in one SQLite row with the other calls that arrived
// while the previous commit was in flight (group commit). The partition reads nothing to answer a
// write: client request tokens are looked up in memory, in a map rebuilt from the rows it still
// holds when it starts. Once the watermark has passed a row and the token window has too, the
// partition writes it to the graph's log in R2 (log.ts), and only then deletes it.
//
// While it holds rows the index has not reached, a partition checks every INDEX_CHECK_MS that the
// index shards run, and starts them: a shard stops when idle and may fail, and with no new writes
// nothing else would start it again.

import { DurableObject } from "cloudflare:workers";
import type { FactDraft } from "../domain/fact.js";
import type { FactValue } from "../domain/fact-value.js";
import { newTransactionId, type TransactionId } from "../domain/identifiers.js";
import { layoutOf, settings, shardStub, type StorageEnv } from "./environment.js";
import { BUCKETS, bucketOf, type StoredTx, type WireFact } from "./facts.js";
import { Histogram, type HistogramData } from "./histogram.js";
import { epochOf, stampTs, wallEpoch, type Key } from "./keys.js";
import { MAX_CHUNK_BYTES, writeLogChunk, type LogRows } from "./log.js";

const MAX_ROW_BYTES = 1_500_000; // under SQLite's 2 MB per value
const TRIM_EVERY_MS = 10_000;
const START_INDEXER_EVERY_MS = 60_000;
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
  facts: readonly FactDraft[];
  tokenHash: string | null;
  payloadHash: string;
  session: string;
  after: number;
  /** The request's size, to keep one SQLite row under 2 MB without serializing twice. */
  bytes: number;
}>;

/** `sameSession`: whether the session that made a replayed write is the caller's. */
export type AppendResult =
  | Readonly<{ kind: "stored"; txId: TransactionId; key: Key }>
  | Readonly<{ kind: "replayed"; txId: TransactionId; key: Key; sameSession: boolean }>
  | Readonly<{ kind: "conflict" }>;

/** `covered`: the highest epoch whose facts for the shard are all in `facts` (or were handed off before). */
export type Handoff = Readonly<{ closed: number; covered: number; txs: number; facts: WireFact[] }>;
export type Tail = Readonly<{ txs: StoredTx[]; floor: number }>;

type StoredEntry = StoredTx & Readonly<{ tokenHash: string | null; payloadHash: string; bytes: number }>;
type RowMeta = { seq: number; epochMax: number; createdAt: number; bytes: number; tokens: [hash: string, txId: TransactionId][] };
type TokenRecord = Readonly<{ txId: TransactionId; key: Key; payloadHash: string; session: string }>;
/** A row's `tokens` column: one entry per write that came with a client request token. */
type TokenEntry = readonly [hash: string, txId: TransactionId, ts: number, partition: number, offset: number, payloadHash: string, session: string];
type Waiting = { input: AppendInput; resolve: (r: AppendResult) => void; reject: (e: unknown) => void };

export type PartitionStats = Readonly<{
  partition: number; commits: number; txs: number; replays: number; conflicts: number; maxBatch: number;
  rows: number; tokens: number; closed: number; floor: number; indexed: number; archived: number; lastEpoch: number; pending: number; startedAt: number;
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
  private readonly inFlightTokens = new Map<string, Promise<AppendResult>>();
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
    this.graph = this.sql.exec<{ name: string }>("SELECT name FROM graph").toArray()[0]?.name ?? null;
    for (const row of this.sql.exec<{ name: string; value: number }>("SELECT name, value FROM state")) {
      if (row.name === "closed") this.closed = row.value;
      if (row.name === "floor") this.floor = row.value;
      if (row.name === "partition") this.partition = row.value;
      if (row.name === "boots") this.boots = row.value;
      if (row.name === "archived") this.archived = row.value;
    }
    this.boots++;
    this.setState("boots", this.boots);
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
    this.partition = partition;
    this.setState("partition", partition);
  }

  private rememberGraph(graph: string): void {
    if (this.graph === graph) return;
    if (this.graph !== null) throw new Error(`partition of ${this.graph} was called for ${graph}`);
    this.graph = graph;
    this.sql.exec("INSERT INTO graph (id, name) VALUES (1, ?)", graph);
  }

  /** Index shards keep themselves scheduled; partitions only start them, at most once a minute each. */
  private ensureIndexer(graph: string): Promise<unknown> {
    const now = Date.now();
    if (now - this.lastIndexerStart < START_INDEXER_EVERY_MS) return Promise.resolve();
    this.lastIndexerStart = now;
    const { partitions, shards } = layoutOf(this.env, graph);
    return Promise.allSettled(Array.from({ length: shards }, (_, shard) =>
      shardStub(this.env, graph, shard).start({ graph, partitions, shards, shard }).catch((error: unknown) => {
        this.lastIndexerStart = 0;
        console.error(JSON.stringify({ event: "partition.shard_start_failed", shard, error: String(error) }));
      })));
  }

  private scheduleCheck(): void {
    if (this.checkScheduled) return;
    this.checkScheduled = true;
    this.ctx.storage.setAlarm(Date.now() + settings(this.env).indexCheckMs).catch(() => (this.checkScheduled = false));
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
    if (this.rows.length > 0) this.scheduleCheck();
  }

  private setState(name: string, value: number): void {
    this.sql.exec("INSERT INTO state (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", name, value);
  }

  async append(input: AppendInput): Promise<AppendResult> {
    this.remember(input.partition);
    this.rememberGraph(input.graph);
    void this.ensureIndexer(input.graph);
    this.scheduleCheck();
    if (!this.coloAsked) {
      this.coloAsked = true;
      void fetch("https://cloudflare.com/cdn-cgi/trace").then((r) => r.text()).then((t) => (this.colo = /^colo=(\w+)$/m.exec(t)?.[1] ?? null)).catch(() => undefined);
    }
    if (input.tokenHash !== null) {
      const prior = this.tokens.get(input.tokenHash);
      if (prior) return this.replay(prior, input);
      const inFlight = this.inFlightTokens.get(input.tokenHash);
      if (inFlight) {
        const first = await inFlight;
        const record = this.tokens.get(input.tokenHash);
        if (first.kind === "conflict" || !record) return first;
        return this.replay(record, input);
      }
    }
    const arrived = Date.now();
    const result = new Promise<AppendResult>((resolve, reject) => {
      this.pending.push({ input, resolve: (r) => {
        this.service.record(Date.now() - arrived);
        resolve(r);
      }, reject });
      if (!this.flushing) void this.flush();
    });
    if (input.tokenHash !== null) {
      const hash = input.tokenHash;
      this.inFlightTokens.set(hash, result);
      void result.finally(() => this.inFlightTokens.delete(hash)).catch(() => {});
    }
    return result;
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

  /** Commits what is pending as one batch, waits until it is durable, then takes what arrived meanwhile. */
  private async flush(): Promise<void> {
    this.flushing = true;
    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.pending.length);
        const now = Date.now();
        const entries: StoredEntry[] = batch.map(({ input }) => {
          const ts = stampTs({ lastTs: this.lastTs, nowMs: now, after: input.after, closedEpoch: this.closed });
          this.lastTs = ts;
          return { txId: newTransactionId(), key: { ts, partition: this.partition, offset: this.nextOffset++ }, session: input.session, facts: input.facts, tokenHash: input.tokenHash, payloadHash: input.payloadHash, bytes: input.bytes };
        });
        try {
          for (const group of byRowSize(entries)) this.insertRow(group, now);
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

  private insertRow(group: StoredEntry[], now: number): void {
    const last = group[group.length - 1]!;
    const tokens = group.filter((e) => e.tokenHash !== null).map((e): TokenEntry => [e.tokenHash!, e.txId, e.key.ts, e.key.partition, e.key.offset, e.payloadHash, e.session]);
    const batch = group.map(({ txId, key, session, facts }) => ({ txId, key, session, facts }));
    const epochMax = epochOf(last.key.ts);
    const text = JSON.stringify(batch);
    const cursor = this.sql.exec<{ seq: number }>(
      "INSERT INTO log (epoch_max, ts_max, offset_max, created_at, tokens, batch) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
      epochMax, last.key.ts, last.key.offset, now, JSON.stringify(tokens), text);
    const seq = cursor.one().seq;
    this.rememberParsed(seq, batch);
    this.rows.push({ seq, epochMax, createdAt: now, bytes: text.length, tokens: tokens.map((t) => [t[0], t[1]]) });
    for (const entry of tokens) this.rememberToken(entry);
  }

  /**
   * Closes the epochs before the current one and hands an index shard the facts in its buckets
   * above `from`, whole epochs at a time, until it has read about `maxFacts` facts or handed about
   * `maxBytes` bytes of them: a shard that falls behind catches up in steps both sides can hold,
   * instead of asking for everything at once. The closed epoch is stored before it is reported (rule
   * closedEpochsStayClosed), and later writes are stamped above it.
   */
  async handoff(input: Readonly<{ partition: number; from: number; maxFacts: number; maxBytes: number; shard: number; shards: number }>): Promise<Handoff> {
    this.remember(input.partition);
    const closed = Math.max(this.closed, wallEpoch(Date.now()) - 1);
    if (closed > this.closed) {
      this.closed = closed;
      this.setState("closed", closed);
    }
    const facts: WireFact[] = [];
    let read = 0, bytes = 0, txs = 0, current = -1, covered = closed;
    for (const tx of this.txsAbove(input.from)) {
      const epoch = epochOf(tx.key.ts);
      if (epoch > closed) break;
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
    return { closed, covered, txs, facts };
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
      this.archived = last;
      this.setState("archived", last);
      i = j;
    }
    const gone = this.rows.splice(0, n);
    const last = gone[gone.length - 1]!;
    this.sql.exec("DELETE FROM log WHERE seq <= ?", last.seq);
    // A token reused after the window maps to a newer row; keep that mapping.
    for (const row of gone) {
      for (const [hash, txId] of row.tokens) if (this.tokens.get(hash)?.txId === txId) this.tokens.delete(hash);
      const held = this.parsed.get(row.seq);
      if (held) {
        this.parsed.delete(row.seq);
        this.parsedFacts -= factCount(held);
      }
    }
    this.floor = Math.max(this.floor, last.epochMax);
    this.setState("floor", this.floor);
  }

  async stats(): Promise<PartitionStats> {
    return {
      partition: this.partition, ...this.counters, rows: this.rows.length, tokens: this.tokens.size, closed: this.closed,
      floor: this.floor, indexed: this.indexed, archived: this.archived, lastEpoch: epochOf(this.lastTs), pending: this.pending.length, boots: this.boots, isolate: isolateId(), colo: this.colo, service: this.service.toData(),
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
