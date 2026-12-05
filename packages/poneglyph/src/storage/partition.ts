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
import {
  partitionStub, rootStub, settings, traceSpock,
  type AppendInput, type AppendResult, type Claim, type Handoff, type HandoffInput,
  type PartitionRpc, type PartitionStats, type StorageEnv, type Tail, type TokenRecord,
} from "./environment.js";
import { BUCKETS, bucketOf, type StoredTx, type WireFact } from "./facts.js";
import { Histogram, type HistogramData } from "../domain/histogram.js";
import { epochOf, hash32, stampTs, wallEpoch, type Key } from "./keys.js";
import { capFor, earlierHomes, floorOf, homeOf, newer, partitionCount, type PartitionLayout } from "./layout.js";
import { MAX_CHUNK_BYTES, writeLogChunk, type LogRows } from "./log.js";

const MAX_ROW_BYTES = 1_500_000; // under SQLite's 2 MB per value
const TRIM_EVERY_MS = 10_000;
/** Coalesce small indexed log chunks up to this size/count or age backstop before writing an R2 archive object. */
const MIN_ARCHIVE_BYTES = 1 * 2 ** 20;
const MIN_ARCHIVE_ROWS = 128;
const ARCHIVE_COALESCE_MS = 5 * 60_000;
const START_INDEXER_EVERY_MS = 5_000;
const IMMEDIATE_INDEXER_EVERY_MS = 1_000;
/** Unindexed fact/byte thresholds that trigger an immediate flush even under lazy flushMs (e.g. 60–300 s). */
const EARLY_FLUSH_FACTS = 500;
const EARLY_FLUSH_BYTES = 256 * 1024;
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

export type {
  AppendInput, AppendResult, Claim, Handoff, HandoffInput, PartitionStats, Tail, TokenRecord,
} from "./environment.js";

type StoredEntry = StoredTx & Readonly<{ tokenHash: string | null; payloadHash: string; bytes: number }>;
type RowMeta = { seq: number; epochMax: number; createdAt: number; bytes: number; tokens: [hash: string, txId: TransactionId][] };
/** A row's `tokens` column: one entry per write that came with a client request token. */
type TokenEntry = readonly [hash: string, txId: TransactionId, ts: number, partition: number, offset: number, payloadHash: string, session: string];
type Waiting = { input: AppendInput; resolve: (r: AppendResult) => void; reject: (e: unknown) => void };

function isPartitionLayout(v: unknown): v is PartitionLayout {
  return typeof v === "object" && v !== null && "version" in v && "eras" in v && Array.isArray(v.eras);
}

function parsePartitionLayout(raw: string): PartitionLayout {
  const parsed: unknown = JSON.parse(raw);
  if (!isPartitionLayout(parsed)) throw new Error("stored partition layout is invalid");
  return parsed;
}

function isTokenEntryArray(v: unknown): v is TokenEntry[] {
  return Array.isArray(v);
}

function parseTokenEntries(raw: string): TokenEntry[] {
  const parsed: unknown = JSON.parse(raw);
  if (!isTokenEntryArray(parsed)) throw new Error("stored partition tokens are invalid");
  return parsed;
}

function isStoredTxArray(v: unknown): v is StoredTx[] {
  return Array.isArray(v);
}

function parseStoredTxs(raw: string): StoredTx[] {
  const parsed: unknown = JSON.parse(raw);
  if (!isStoredTxArray(parsed)) throw new Error("stored partition batch is invalid");
  return parsed;
}

export class PartitionDO extends DurableObject<StorageEnv> implements PartitionRpc {
  private readonly sql = this.ctx.storage.sql;
  private rows: RowMeta[] = [];
  private known: PartitionLayout | null = null;
  private lastIndexerStart = 0;
  private lastImmediateStart = 0;
  private readonly state: {
    partition: number;
    graph: string | null;
    lastTs: number;
    nextOffset: number;
    closed: number;
    floor: number;
    indexed: number;
    unindexedFacts: number;
    unindexedBytes: number;
    archived: number;
    boots: number;
    parsed: Map<number, readonly StoredTx[]>;
    parsedFacts: number;
    colo: string | null;
    coloAsked: boolean;
  } = {
    partition: -1,
    graph: null,
    lastTs: 0,
    nextOffset: 0,
    closed: 0,
    floor: 0,
    indexed: 0,
    unindexedFacts: 0,
    unindexedBytes: 0,
    archived: 0,
    boots: 0,
    parsed: new Map(),
    parsedFacts: 0,
    colo: null,
    coloAsked: false,
  };
  private readonly work: {
    tokens: Map<string, TokenRecord>;
    claimed: Map<string, { record: TokenRecord; at: number }>;
    inFlightTokens: Map<string, Promise<AppendResult>>;
    calls: Map<number, number>;
    pending: Waiting[];
    flushing: boolean;
    lingerTimer: ReturnType<typeof setTimeout> | null;
    trimming: Promise<void> | null;
    lastTrim: number;
    checkScheduled: boolean;
  } = {
    tokens: new Map(),
    claimed: new Map(),
    inFlightTokens: new Map(),
    calls: new Map(),
    pending: [],
    flushing: false,
    lingerTimer: null,
    trimming: null,
    lastTrim: 0,
    checkScheduled: false,
  };
  private readonly service = new Histogram();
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
    this.state.graph = this.sql.exec<{ name: string }>("SELECT name FROM graph").toArray()[0]?.name ?? null;
    const layout = this.sql.exec<{ layout: string }>("SELECT layout FROM layout").toArray()[0];
    this.known = layout === undefined ? null : parsePartitionLayout(layout.layout);
    for (const row of this.sql.exec<{ name: string; value: number }>("SELECT name, value FROM state")) {
      if (row.name === "closed") this.state.closed = row.value;
      if (row.name === "floor") this.state.floor = row.value;
      if (row.name === "partition") this.state.partition = row.value;
      if (row.name === "boots") this.state.boots = row.value;
      if (row.name === "archived") this.state.archived = row.value;
    }
    this.state.boots++;
    // Rebuild the token map from the rows' small `tokens` column; `batch` is not read.
    for (const row of this.sql.exec<{ seq: number; epoch_max: number; ts_max: number; offset_max: number; created_at: number; tokens: string; bytes: number }>(
      "SELECT seq, epoch_max, ts_max, offset_max, created_at, tokens, length(batch) AS bytes FROM log ORDER BY seq")) {
      // The partition wrote these rows itself, so their ids are its own TransactionIds.
      const entries = parseTokenEntries(row.tokens);
      for (const entry of entries) this.rememberToken(entry);
      this.rows.push({ seq: row.seq, epochMax: row.epoch_max, createdAt: row.created_at, bytes: row.bytes, tokens: entries.map((e) => [e[0], e[1]]) });
      this.state.lastTs = Math.max(this.state.lastTs, row.ts_max);
      this.state.nextOffset = Math.max(this.state.nextOffset, row.offset_max + 1);
    }
  }

  private remember(partition: number): void {
    if (this.state.partition === partition) return;
    if (this.state.partition !== -1) throw new Error(`partition ${this.state.partition} was called as ${partition}`);
    this.setState("partition", partition);
    this.state.partition = partition;
  }

  private rememberGraph(graph: string): void {
    if (this.state.graph === graph) return;
    if (this.state.graph !== null) throw new Error(`partition of ${this.state.graph} was called for ${graph}`);
    this.sql.exec("INSERT INTO graph (id, name) VALUES (1, ?)", graph);
    this.state.graph = graph;
  }

  /**
   * Takes a newer layout, and keeps it before answering: a partition that knows a layout refuses
   * tokens whose home it is not (rule claimsFence). A partition the layout added closes the epochs
   * before its era (rule newPartitionsStartAtTheirEpoch).
   */
  private learn(layout: PartitionLayout): void {
    const next = this.known === null ? layout : newer(this.known, layout);
    if (next === this.known) return;
    const closed = Math.max(this.state.closed, floorOf(next, this.state.partition) - 1);
    // Stored together, and taken only once stored: partition 0 answers a repeated install from the
    // layout it knows, so a layout known but never stored would answer an era a restart forgets.
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO layout (id, layout) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET layout = excluded.layout", JSON.stringify(next));
      if (closed > this.state.closed) this.setState("closed", closed);
    });
    this.known = next;
    this.state.closed = closed;
  }

  /** Index shards keep themselves scheduled; partitions ask the root to start them and learn its published watermark. */
  private ensureIndexer(graph: string, options: Readonly<{ force?: boolean; forceRoot?: boolean; immediate?: boolean }> = {}): Promise<void> {
    const now = Date.now();
    const immediate = options.immediate === true;
    if (immediate) {
      if (now - this.lastImmediateStart < IMMEDIATE_INDEXER_EVERY_MS) return Promise.resolve();
      this.lastImmediateStart = now;
      this.lastIndexerStart = now;
    } else if (!options.force && now - this.lastIndexerStart < START_INDEXER_EVERY_MS) {
      return Promise.resolve();
    } else {
      this.lastIndexerStart = now;
    }
    return rootStub(this.env, graph).ensureIndexing({
      graph,
      ...(immediate ? { immediate: true } : {}),
      ...(options.forceRoot ? { force: true } : {}),
    }).then((answer) => {
      if (answer && typeof answer.watermark === "number") this.noteIndexed(answer.watermark);
    }).catch((error: unknown) => {
      this.lastIndexerStart = 0;
      if (immediate) this.lastImmediateStart = 0;
      console.error(JSON.stringify({ event: "partition.indexing_start_failed", partition: this.state.partition, error: String(error) }));
    });
  }

  private noteIndexed(watermark: number): void {
    if (watermark <= this.state.indexed) return;
    this.state.indexed = watermark;
    const lastRow = this.rows[this.rows.length - 1];
    if (lastRow === undefined || lastRow.epochMax <= this.state.indexed) {
      this.state.unindexedFacts = 0;
      this.state.unindexedBytes = 0;
    }
  }

  private countCall(now: number): void {
    const second = Math.floor(now / 1_000);
    this.work.calls.set(second, (this.work.calls.get(second) ?? 0) + 1);
    if (this.work.calls.size > LOAD_WINDOW_MS / 1_000 + 1) {
      for (const at of this.work.calls.keys()) if (at <= second - LOAD_WINDOW_MS / 1_000) this.work.calls.delete(at);
    }
  }

  private callsIn(now: number): number {
    const second = Math.floor(now / 1_000);
    let n = 0;
    for (const [at, count] of this.work.calls) if (at > second - LOAD_WINDOW_MS / 1_000) n += count;
    return n;
  }

  private async scheduleCheck(): Promise<void> {
    if (this.work.checkScheduled) return;
    this.work.checkScheduled = true;
    try {
      await this.ctx.storage.setAlarm(Date.now() + settings(this.env).indexCheckMs);
    } catch (error) {
      this.work.checkScheduled = false;
      throw error;
    }
  }

  /** The index check: starts the shards if the index has not reached every row held, trims, and stays set while rows are held. */
  override async alarm(): Promise<void> {
    this.work.checkScheduled = false;
    const lastRow = this.rows[this.rows.length - 1];
    if (this.state.graph === null || lastRow === undefined) return;
    if (lastRow.epochMax > this.state.indexed) {
      this.lastIndexerStart = 0;
      await this.ensureIndexer(this.state.graph, { force: true, forceRoot: true });
    }
    try {
      await this.trim(Date.now());
    } catch (error) {
      // The rows stay until a later trim archives them; the check must stay set to try again.
      console.error(JSON.stringify({ event: "partition.trim_failed", partition: this.state.partition, error: String(error) }));
    }
    if (this.rows.length > 0) await this.scheduleCheck();
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, this.state.graph, "partition.alarm", {
        partition: this.state.partition,
        hasRows: this.rows.length > 0,
        indexed: this.state.indexed,
        alarmSet: this.work.checkScheduled,
      });
    }
  }

  private setState(name: string, value: number): void {
    this.sql.exec("INSERT INTO state (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", name, value);
  }

  async append(input: AppendInput): Promise<AppendResult> {
    this.remember(input.partition);
    this.rememberGraph(input.graph);
    this.learn(input.layout);
    const lastRow = this.rows[this.rows.length - 1];
    const wasIdle = lastRow === undefined || lastRow.epochMax <= this.state.indexed;
    this.ctx.waitUntil(this.ensureIndexer(input.graph, { force: wasIdle }));
    this.ctx.waitUntil(this.scheduleCheck().catch(() => undefined));
    if (!this.state.coloAsked) {
      this.state.coloAsked = true;
      void fetch("https://cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(3_000) }).then((r) => r.text()).then((t) => (this.state.colo = /^colo=(\w+)$/m.exec(t)?.[1] ?? null)).catch(() => undefined);
    }
    const now = Date.now();
    this.countCall(now);
    if (input.tokenHash === null) return this.enqueue(input, now);
    const hash = input.tokenHash;
    const prior = this.work.tokens.get(hash) ?? this.work.claimed.get(hash)?.record;
    if (prior) return this.replay(prior, input);
    const inFlight = this.work.inFlightTokens.get(hash);
    if (inFlight) {
      const first = await inFlight;
      const record = this.work.tokens.get(hash) ?? this.work.claimed.get(hash)?.record;
      if (first.kind === "conflict" || first.kind === "moved" || !record) return first;
      return this.replay(record, input);
    }
    const layout = this.known ?? input.layout;
    const seed = hash32(hash);
    if (homeOf(seed, partitionCount(layout)) !== this.state.partition) return { kind: "moved", layout };
    const earlier = earlierHomes(layout, seed, now, settings(this.env).tokenWindowMs + CLOCK_SLACK_MS);
    const result = earlier.length === 0 ? this.enqueue(input, now) : this.claimThenStore(input, earlier, now);
    this.work.inFlightTokens.set(hash, result);
    void result.finally(() => this.work.inFlightTokens.delete(hash)).catch(() => {});
    return result;
  }

  /** Stores the write with the next group commit, briefly coalescing under sustained load to cut SQLite row writes. */
  private enqueue(input: AppendInput, arrived: number): Promise<AppendResult> {
    return new Promise<AppendResult>((resolve, reject) => {
      this.work.pending.push({ input, resolve: (r) => {
        this.service.record(Date.now() - arrived);
        resolve(r);
      }, reject });
      if (this.work.flushing) return;
      const lingerMs = settings(this.env).commitLingerMs;
      // Engage adaptive linger above 10 writes/s (50 calls in LOAD_WINDOW_MS = 5 s), leaving low-rate writes at 0 ms.
      const shouldLinger = lingerMs > 0 && this.work.pending.length < 64 && this.callsIn(arrived) >= 50;
      if (shouldLinger) {
        if (this.work.lingerTimer === null) {
          this.work.lingerTimer = setTimeout(() => {
            this.work.lingerTimer = null;
            if (!this.work.flushing && this.work.pending.length > 0) void this.flush();
          }, lingerMs);
        }
        return;
      }
      if (this.work.lingerTimer !== null) {
        clearTimeout(this.work.lingerTimer);
        this.work.lingerTimer = null;
      }
      void this.flush();
    });
  }

  /**
   * The token moved here within the token window: asks its earlier homes first (rule
   * movedTokensAreClaimed). One that holds it answers the write; otherwise none of them will store
   * it from now on, and it is stored here.
   */
  private async claimThenStore(input: AppendInput, earlier: readonly number[], arrived: number): Promise<AppendResult> {
    const hash = input.tokenHash;
    if (hash === null) return this.enqueue(input, arrived);
    const currentLayout = this.known ?? input.layout;
    const answers = await Promise.all(earlier.map((p) =>
      partitionStub(this.env, input.graph, p).claim({ graph: input.graph, partition: p, tokenHash: hash, layout: currentLayout })));
    const found = answers.find((a) => a.record !== null)?.record;
    if (found) {
      this.work.claimed.set(hash, { record: found, at: Date.now() });
      return this.replay(found, input);
    }
    // If this partition learned a newer layout while awaiting claims, defer to the new home.
    const layout = this.known ?? currentLayout;
    if (homeOf(hash32(hash), partitionCount(layout)) !== this.state.partition) return { kind: "moved", layout };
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
    const inFlight = this.work.inFlightTokens.get(input.tokenHash);
    if (inFlight) await inFlight.catch(() => undefined);
    const record = this.work.tokens.get(input.tokenHash) ?? this.work.claimed.get(input.tokenHash)?.record ?? null;
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "partition.claim", {
        partition: this.state.partition,
        found: record !== null,
        fenced: record === null,
      });
    }
    return { record };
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
    if (this.state.partition !== 0) throw new Error(`partition ${this.state.partition} was asked to install a layout; only partition 0 is`);
    const era = input.layout.eras[input.layout.eras.length - 1];
    if (era === undefined) throw new Error("layout has no eras");
    if (this.known !== null && this.known.version >= input.layout.version) {
      const held = this.known.eras.find((e) => e.version === era.version);
      if (held === undefined) throw new Error(`partition 0 knows layout ${this.known.version} and has no era of version ${era.version}`);
      return { since: held.since, at: held.at };
    }
    const since = this.state.closed + 1;
    this.learn({ version: input.layout.version, eras: input.layout.eras.map((e) => (e === era ? { ...e, since } : e)) });
    if (this.env.SPOCK_TRACE !== undefined) {
      await traceSpock(this.env, input.graph, "partition.install", {
        version: input.layout.version,
        since,
        at: era.at,
      });
    }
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
    this.work.tokens.set(hash, { txId, key: { ts, partition, offset }, payloadHash, session });
  }

  /** Commits what is pending as one atomic SQLite transaction, waits until durable, then takes what arrived meanwhile. */
  private async flush(): Promise<void> {
    this.work.flushing = true;
    try {
      while (this.work.pending.length > 0) {
        const batch = this.work.pending.splice(0, this.work.pending.length);
        const now = Date.now();
        let lastTs = this.state.lastTs;
        let nextOffset = this.state.nextOffset;
        const entries: StoredEntry[] = batch.map(({ input }) => {
          const ts = stampTs({ lastTs, nowMs: now, after: input.after, closedEpoch: this.state.closed });
          lastTs = ts;
          return { txId: newTransactionId(), key: { ts, partition: this.state.partition, offset: nextOffset++ }, session: input.session, facts: input.facts, tokenHash: input.tokenHash, payloadHash: input.payloadHash, bytes: input.bytes };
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
        this.state.lastTs = lastTs;
        this.state.nextOffset = nextOffset;
        let addedFacts = 0;
        let addedBytes = 0;
        for (const row of inserted) {
          this.rememberParsed(row.seq, row.batch);
          this.rows.push(row.meta);
          addedBytes += row.meta.bytes;
          for (const tx of row.batch) addedFacts += tx.facts.length;
          for (const entry of row.tokens) this.rememberToken(entry);
        }
        this.state.unindexedFacts += addedFacts;
        this.state.unindexedBytes += addedBytes;
        if (this.state.graph !== null && (this.state.unindexedFacts >= EARLY_FLUSH_FACTS || this.state.unindexedBytes >= EARLY_FLUSH_BYTES)) {
          this.ctx.waitUntil(this.ensureIndexer(this.state.graph, { immediate: true }));
        }
        try {
          await this.ctx.storage.sync();
        } catch (error) {
          for (const w of batch) w.reject(error);
          for (const w of this.work.pending.splice(0)) w.reject(error);
          // In-memory state already includes this batch; abort the DO so uncommitted state cannot survive.
          this.ctx.abort("storage.sync failed");
          return;
        }
        this.counters.commits++;
        this.counters.txs += entries.length;
        this.counters.maxBatch = Math.max(this.counters.maxBatch, entries.length);
        batch.forEach((w, i) => {
          const entry = entries[i];
          if (entry !== undefined) w.resolve({ kind: "stored", txId: entry.txId, key: entry.key });
        });
      }
    } finally {
      this.work.flushing = false;
    }
    if (this.env.SPOCK_TRACE !== undefined && this.state.graph !== null) {
      const last = this.rows[this.rows.length - 1];
      await traceSpock(this.env, this.state.graph, "partition.commit", {
        partition: this.state.partition,
        rows: this.rows.length,
        commits: this.counters.commits,
        txs: this.counters.txs,
        lastEpoch: last?.epochMax ?? 0,
        lastSeq: last?.seq ?? 0,
      });
    }
  }

  private insertRow(group: StoredEntry[], now: number): { seq: number; batch: readonly StoredTx[]; meta: RowMeta; tokens: TokenEntry[] } {
    const last = group[group.length - 1];
    if (last === undefined) throw new Error("insertRow called with empty group");
    const tokens: TokenEntry[] = [];
    for (const e of group) {
      if (e.tokenHash !== null) tokens.push([e.tokenHash, e.txId, e.key.ts, e.key.partition, e.key.offset, e.payloadHash, e.session]);
    }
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
    const lastRow = this.rows[this.rows.length - 1];
    const hasUnindexed = lastRow !== undefined && lastRow.epochMax > input.from;
    const layout = this.known !== null && this.known.version > input.layout.version ? this.known : null;
    const shouldClose = hasUnindexed || input.forceClose !== false;
    const closed = shouldClose ? Math.max(this.state.closed, wallEpoch(now) - 1) : this.state.closed;
    if (shouldClose && closed > this.state.closed) {
      this.setState("closed", closed);
      this.state.closed = closed;
    }
    // A shard that reads an older layout than partition 0 knows stays below the partitions it does not read yet.
    const limit = this.state.partition === 0 && this.known !== null ? Math.min(closed, capFor(this.known, input.layout.version)) : closed;
    const facts: WireFact[] = [];
    let read = 0, bytes = 0, txs = 0, current = -1, covered = limit;
    if (hasUnindexed) {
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
    }
    const open = lastRow !== undefined && lastRow.epochMax > covered;
    if (this.env.SPOCK_TRACE !== undefined && this.state.graph !== null) {
      await traceSpock(this.env, this.state.graph, "partition.handoff", {
        partition: this.state.partition,
        from: input.from,
        closed,
        covered,
        txs,
        layoutVersion: layout?.version ?? input.layout.version,
        open,
      });
    }
    return { closed, covered, txs, facts, layout, calls: this.callsIn(now), windowMs: LOAD_WINDOW_MS, pending: this.work.pending.length, ...(open ? { open: true } : {}) };
  }

  /** The session's transactions above the reader's watermark, and how far rows are deleted. (Not `tail`: Workers reserve that name for Tail Workers.) */
  async sessionTail(input: Readonly<{ session: string; watermark: number }>): Promise<Tail> {
    const txs: StoredTx[] = [];
    for (const tx of this.txsAbove(input.watermark)) if (tx.session === input.session) txs.push(tx);
    return { txs, floor: this.state.floor };
  }

  /** Transactions in epochs above `epoch`, in key order, parsing rows only as they are reached. */
  private *txsAbove(epoch: number): Generator<StoredTx> {
    // Stamps never go down, so rows are sorted by epochMax and transactions by key.
    let lo = 0, hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const row = this.rows[mid];
      if (row !== undefined && row.epochMax > epoch) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < this.rows.length; i++) {
      const row = this.rows[i];
      if (row === undefined) continue;
      const seq = row.seq;
      let batch = this.state.parsed.get(seq);
      if (batch === undefined) {
        batch = parseStoredTxs(this.sql.exec<{ batch: string }>("SELECT batch FROM log WHERE seq = ?", seq).one().batch);
        this.rememberParsed(seq, batch);
      }
      for (const tx of batch) if (epochOf(tx.key.ts) > epoch) yield tx;
    }
  }

  private rememberParsed(seq: number, batch: readonly StoredTx[]): void {
    this.state.parsed.set(seq, batch);
    this.state.parsedFacts += factCount(batch);
    while (this.state.parsedFacts > PARSED_CACHE_FACTS && this.state.parsed.size > 1) {
      const first = this.state.parsed.entries().next();
      if (first.done) break;
      const [oldest, held] = first.value;
      this.state.parsed.delete(oldest);
      this.state.parsedFacts -= factCount(held);
    }
  }

  async watermark(input: Readonly<{ watermark: number }>): Promise<void> {
    this.noteIndexed(input.watermark);
    if (this.rows.length > 0) this.ctx.waitUntil(this.scheduleCheck().catch(() => undefined));
    const now = Date.now();
    if (now - this.work.lastTrim >= TRIM_EVERY_MS) {
      this.work.lastTrim = now;
      // The root does not wait for the archive: a slow PUT must not hold up its next manifest.
      this.ctx.waitUntil(this.trim(now).catch((error: unknown) => console.error(JSON.stringify({ event: "partition.trim_failed", partition: this.state.partition, error: String(error) }))));
    }
  }

  /** The rows above `after`, as the graph's log reader reads them, and how far rows are archived. */
  async logRows(input: Readonly<{ after: number; limit: number }>): Promise<LogRows> {
    const limit = Math.max(1, Math.min(256, Math.floor(input.limit)));
    const rows = this.sql.exec<{ seq: number; batch: string }>("SELECT seq, batch FROM log WHERE seq > ? ORDER BY seq LIMIT ?", input.after, limit)
      .toArray().map((row) => ({ seq: row.seq, txs: parseStoredTxs(row.batch) }));
    return { archived: this.state.archived, rows };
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
    if (row !== undefined) return { seq: row.seq, ts: row.ts_max, offset: row.offset_max, archived: this.state.archived };
    // Every row <= watermark was already archived (or none exists yet): archived rows all had epochMax <= indexed.
    return { seq: this.state.archived, ts: 0, offset: 0, archived: this.state.archived };
  }

  /** One trim at a time: the index check and the root's watermark both start one. */
  private trim(now: number): Promise<void> {
    this.work.trimming ??= this.archiveAndTrim(now).finally(() => (this.work.trimming = null));
    return this.work.trimming;
  }

  /**
   * Writes the rows the index holds and the token window has passed to the graph's log, in chunks
   * of at most MAX_CHUNK_BYTES, then deletes them. Small chunks coalesce until MIN_ARCHIVE_BYTES,
   * MIN_ARCHIVE_ROWS, or the coalesce age backstop to avoid tiny R2 Class A PUTs. A chunk starts
   * after the last row archived, which is stored only once its PUT succeeded: a retry after a
   * crash writes the same key again, with at least the rows it had, so chunks never overlap.
   */
  private async archiveAndTrim(now: number): Promise<void> {
    const graph = this.state.graph;
    if (graph === null) return;
    const tokenWindowMs = settings(this.env).tokenWindowMs;
    const cutoff = now - tokenWindowMs;
    for (const [hash, held] of this.work.claimed) if (held.at < cutoff) this.work.claimed.delete(hash);
    let n = 0;
    let dueBytes = 0;
    while (n < this.rows.length) {
      const row = this.rows[n];
      if (row === undefined || row.epochMax > this.state.indexed || row.createdAt >= cutoff) break;
      dueBytes += row.bytes;
      n++;
    }
    if (n === 0) return;
    const oldest = this.rows[0];
    // Coalesce small archive chunks in production (tokenWindowMs >= 60 s) until MIN_ARCHIVE_BYTES,
    // MIN_ARCHIVE_ROWS, or an extra ARCHIVE_COALESCE_MS window passes.
    const coalesceLimit = tokenWindowMs + (tokenWindowMs >= 60_000 ? ARCHIVE_COALESCE_MS : 0);
    if (dueBytes < MIN_ARCHIVE_BYTES && n < MIN_ARCHIVE_ROWS && oldest !== undefined && now - oldest.createdAt < coalesceLimit) {
      return;
    }
    const due = this.rows.slice(0, n).filter((row) => row.seq > this.state.archived);
    for (let i = 0; i < due.length;) {
      const firstRow = due[i];
      if (firstRow === undefined) break;
      let j = i + 1, bytes = firstRow.bytes;
      while (j < due.length) {
        const nextRow = due[j];
        if (nextRow === undefined || bytes + nextRow.bytes > MAX_CHUNK_BYTES) break;
        bytes += nextRow.bytes;
        j++;
      }
      const lastRow = due[j - 1] ?? firstRow;
      const first = firstRow.seq, last = lastRow.seq;
      const batches = this.sql.exec<{ batch: string }>("SELECT batch FROM log WHERE seq >= ? AND seq <= ? ORDER BY seq", first, last).toArray().map((r) => r.batch);
      await writeLogChunk(this.env.INDEX, { graph, partition: this.state.partition, first, last, batches });
      this.setState("archived", last);
      this.state.archived = last;
      i = j;
    }
    // The rows go with the floor that marks them deleted: a floor below deleted rows would pass a
    // read whose tail lacks them as complete (rule trimmedTailsRestartReads).
    const last = this.rows[n - 1];
    if (last === undefined) return;
    const floor = Math.max(this.state.floor, last.epochMax);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM log WHERE seq <= ?", last.seq);
      this.setState("floor", floor);
    });
    const gone = this.rows.splice(0, n);
    this.state.floor = floor;
    // A token reused after the window maps to a newer row; keep that mapping.
    for (const row of gone) {
      for (const [hash, txId] of row.tokens) if (this.work.tokens.get(hash)?.txId === txId) this.work.tokens.delete(hash);
      const held = this.state.parsed.get(row.seq);
      if (held) {
        this.state.parsed.delete(row.seq);
        this.state.parsedFacts -= factCount(held);
      }
    }
    if (this.env.SPOCK_TRACE !== undefined && this.state.graph !== null) {
      await traceSpock(this.env, this.state.graph, "partition.trim", {
        partition: this.state.partition,
        archived: this.state.archived,
        floor: this.state.floor,
        remainingRows: this.rows.length,
      });
    }
  }

  async stats(): Promise<PartitionStats> {
    return {
      partition: this.state.partition, ...this.counters, rows: this.rows.length, tokens: this.work.tokens.size, closed: this.state.closed,
      floor: this.state.floor, indexed: this.state.indexed, archived: this.state.archived, lastEpoch: epochOf(this.state.lastTs), pending: this.work.pending.length, boots: this.state.boots, isolate: isolateId(), colo: this.state.colo, service: this.service.toData(),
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
