// The load generator: its own Worker, so its CPU never shares an isolate with a partition.
//
//   POST /points        a PointConfig → NDJSON: progress lines, then { kind: "result", ... }
//   GET  /runs/:key     a stored result
//   PUT  /pools/:name   a pool of queries with their expected answers, for points with queryPool
//
// Drivers are Durable Objects placed by LOCATION_HINT next to the partitions. Each runs open loops:
// write i is due at startAt + i / writeRate, query j at startAt + j / readRate, whether or not
// earlier calls have answered, so a slow target cannot slow the offered load (no coordinated
// omission). Latency runs from the moment a call was due to its answer; `lag` is how late the
// driver sent it. Calls go through the PoneglyphApi entrypoint of the API Worker, the same code its
// HTTP routes run.
//
// Clock: Date.now() inside Workers advances only across I/O. Each latency spans an awaited RPC,
// so it is meaningful to about 1 ms; CPU between calls is not visible to it.

import { DurableObject } from "cloudflare:workers";
import { accessConfig, authenticate, isCrossSiteWrite, isRefusal, refusal, type AccessEnv } from "./access.ts";
import { Histogram, latencyOf, type HistogramData } from "../../poneglyph/src/storage/histogram.ts";
import { epochOf } from "../../poneglyph/src/storage/keys.ts";
import type {
  GraphStatus, QueryAnswer, QueryBody, ServedQueryMetrics as QueryMetrics, TransactBody, TransactReceipt,
} from "../../poneglyph/src/storage/operations.ts";
import type { RootStatus } from "../../poneglyph/src/storage/root.ts";
import type { ApiResult, PoneglyphApi } from "./index.ts";
import { parseQueryPool, POOL_NAME, rowsDigest, type QueryPool } from "./rows.ts";

export interface BenchEnv extends AccessEnv {
  API: Service<PoneglyphApi>;
  DRIVERS: DurableObjectNamespace<LoadDriverDO>;
  RESULTS: R2Bucket;
  LOCATION_HINT: string;
  GIT_COMMIT: string;
  VERSION: WorkerVersionMetadata;
}

export const QUERY_KINDS = ["entity", "value", "join", "scan"] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];

export type PointConfig = Readonly<{
  /** Names the point's graph and drivers; fresh for every point, so points never share state. */
  point: string;
  /** Query this existing graph instead of writing a fresh one (read points after a seeding point). */
  graph: string | null;
  partitions: number;
  /** Index shards; 0 picks the graph's default. */
  shards: number;
  /** Writes a second offered to the graph, across every driver. */
  rate: number;
  /** Queries a second, at the default consistency and without a read token. */
  readRate: number;
  /** Shares of entity, value, join and whole-field scan queries, in that order. */
  queryMix: readonly number[];
  /**
   * Draw queries uniformly from this stored pool instead, and check every answer against the one the
   * pool expects: a wrong answer under load counts as such, apart from errors.
   */
  queryPool: string | null;
  warmupS: number;
  durationS: number;
  factsPerCall: number;
  valueBytes: number;
  /** Distinct text values `v:<n>`; 0 for random text of valueBytes. */
  values: number;
  fields: number;
  entities: number;
  /** Share of writes carrying a client request token. */
  tokenShare: number;
  /** Share of writes followed by a query for what they wrote, with their read token. */
  readShare: number;
  /** Writes a second one driver offers; more drivers if the rates need them. */
  perDriver: number;
  /**
   * Queries a second one driver offers. A service binding runs the API Worker on its caller's
   * thread, so a driver's thread also evaluates its queries: keep this low.
   */
  perDriverReads: number;
  /** A driver sends no more than this many calls without answers; later calls are counted as shed. */
  maxInFlight: number;
}>;

const LIMITS = {
  partitions: [1, 512], shards: [0, 32], rate: [0, 200_000], readRate: [0, 50_000], warmupS: [0, 60], durationS: [1, 300], factsPerCall: [1, 1_000],
  valueBytes: [1, 4_096], values: [0, 10_000_000], fields: [1, 1_000], entities: [1, 100_000_000], perDriver: [10, 5_000], perDriverReads: [1, 1_000], maxInFlight: [1, 10_000],
} as const;

export function parsePointConfig(input: unknown): PointConfig {
  if (typeof input !== "object" || input === null) throw new RangeError("a point is a JSON object");
  const raw = input as Record<string, unknown>;
  const point = raw.point;
  if (typeof point !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(point)) throw new RangeError("point must be 1-41 lowercase letters, digits and hyphens");
  const num = (name: keyof typeof LIMITS, fallback: number): number => {
    const value = raw[name] ?? fallback;
    const [lo, hi] = LIMITS[name];
    if (typeof value !== "number" || !Number.isFinite(value) || value < lo || value > hi) throw new RangeError(`${name} must be a number from ${lo} to ${hi}`);
    return value;
  };
  const share = (name: "tokenShare" | "readShare"): number => {
    const value = raw[name] ?? 0;
    if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new RangeError(`${name} must be from 0 to 1`);
    return value;
  };
  const graph = raw.graph ?? null;
  if (graph !== null && (typeof graph !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(graph))) throw new RangeError("graph must be a graph id");
  const pool = raw.queryPool ?? null;
  if (pool !== null && (typeof pool !== "string" || !POOL_NAME.test(pool))) throw new RangeError("queryPool must be a pool name");
  const mix = raw.queryMix ?? [0.5, 0.3, 0.2, 0];
  if (!Array.isArray(mix) || mix.length !== QUERY_KINDS.length || !mix.every((x) => typeof x === "number" && x >= 0) || mix.reduce((a, b) => a + b, 0) <= 0) {
    throw new RangeError(`queryMix must be ${QUERY_KINDS.length} non-negative shares`);
  }
  const config: PointConfig = {
    point, graph: graph as string | null, partitions: Math.round(num("partitions", 1)), shards: Math.round(num("shards", 0)),
    rate: num("rate", 100), readRate: num("readRate", 0), queryMix: mix as number[], queryPool: pool as string | null,
    warmupS: Math.round(num("warmupS", 10)), durationS: Math.round(num("durationS", 30)),
    factsPerCall: Math.round(num("factsPerCall", 2)), valueBytes: Math.round(num("valueBytes", 32)), values: Math.round(num("values", 0)),
    fields: Math.round(num("fields", 64)), entities: Math.round(num("entities", 1_000_000)), tokenShare: share("tokenShare"), readShare: share("readShare"),
    perDriver: num("perDriver", 400), perDriverReads: num("perDriverReads", 25), maxInFlight: Math.round(num("maxInFlight", 400)),
  };
  if (config.rate + config.readRate <= 0) throw new RangeError("a point offers writes, queries, or both");
  if (config.readRate > 0 && config.queryPool === null && config.values === 0 && (config.queryMix[1]! > 0 || config.queryMix[2]! > 0)) throw new RangeError("value and join queries need values > 0");
  return config;
}

export function graphOf(config: PointConfig): string {
  if (config.graph !== null) return config.graph;
  return config.shards === 0 ? `${config.point}-p${config.partitions}` : `${config.point}-p${config.partitions}-s${config.shards}`;
}

/** The index shards a point's graph is made with: as asked, or a power of two near one per 25 partitions, as graph ids once gave. */
export function shardsOf(config: PointConfig): number {
  return config.shards !== 0 ? config.shards : 2 ** Math.ceil(Math.log2(Math.ceil(config.partitions / 25)));
}

/** One second of one driver. `second` counts from the start of the warm-up. */
export type SecondStats = {
  second: number;
  due: number; sent: number; shed: number; ok: number; replayed: number;
  errors: Record<string, number>;
  write: HistogramData;
  lagMaxMs: number;
  /** Read-backs: a write's own read, with its token. */
  reads: number; readErrors: number;
  /** Read-backs that did not see the write they followed: a broken read-your-writes promise. */
  rywMisses: number;
  read: HistogramData;
  /** Queries of the read workload. */
  queries: number; queryErrors: number; queryShed: number;
  query: HistogramData;
};

/**
 * `checked`: answers compared with a pool's expected ones, warm-up included; `wrong`: those that
 * differed. `latency` is the driver's (from when the query was due to its answer); `server` is the
 * API's own time for the same queries (`metrics.totalMs`), so a slow driver shows apart from a slow API.
 */
export type KindStats = {
  n: number; checked: number; wrong: number; errors: Record<string, number>; rows: number; r2Gets: number; edgeHits: number; blocksRead: number;
  cacheHits: number; tuplesRead: number; scans: number; segmentsTouched: number; segmentsSkipped: number; latency: HistogramData; server: HistogramData;
};

/** One of a driver's slowest measured queries, with what the API said it spent (its caches are in apiIsolates). */
export type SlowQuery = Readonly<{ kind: string; id: string | null; latencyMs: number; error: string | null; metrics: Omit<QueryMetrics, "cache"> | null }>;

/** An API isolate as the queries it answered saw it: how many, and its caches at the last one. */
export type ApiIsolate = { queries: number; cache: QueryMetrics["cache"] | null };

export type DriverResult = Readonly<{
  driver: number; colo: string | null; isolate: string; seconds: SecondStats[]; kinds: Record<string, KindStats>;
  errorSamples: string[]; acked: number; ackedFacts: number; unknown: number; maxAckedTs: number;
  /** Measured queries only. */
  queryLatency: HistogramData; slowest: SlowQuery[]; apiIsolates: Record<string, ApiIsolate>;
}>;

type DriverInput = PointConfig & Readonly<{ graphId: string; driver: number; drivers: number; startAt: number; writeRate: number; queryRate: number }>;

/** The API's entrypoint as its methods are declared; RPC's mapped types lose the narrowing of ApiResult. */
type Api = {
  transact(graph: string, body: TransactBody): Promise<ApiResult<TransactReceipt>>;
  query(graph: string, body: QueryBody): Promise<ApiResult<QueryAnswer>>;
  status(graph: string): Promise<ApiResult<GraphStatus>>;
  root(graph: string): Promise<ApiResult<RootStatus>>;
  create(graph: string, body: Readonly<{ partitions: number; shards: number }>): Promise<ApiResult<Readonly<{ graph: string; created: boolean; partitions: number; shards: number }>>>;
  version(): Promise<Readonly<{ id: string; tag: string; commit: string }>>;
};

function apiOf(env: BenchEnv): Api {
  return env.API as unknown as Api;
}

export function queryFor(kind: QueryKind, random: () => number, config: Pick<PointConfig, "fields" | "entities" | "values">): string {
  const field = () => `bench:f:${Math.floor(random() * config.fields)}`;
  const value = () => `v:${Math.floor(random() * config.values)}`;
  switch (kind) {
    case "entity": return `'${field()}'("bench:e:${Math.floor(random() * config.entities)}", X)`;
    case "value": return `'${field()}'(E, "${value()}")`;
    case "join": return `'${field()}'(E, "${value()}"), '${field()}'(E, X)`;
    case "scan": return `'${field()}'(E, X)`;
  }
}

/** Durable Objects in one isolate share its thread: drivers report this to show how they were packed. */
let isolate: string | undefined;
// Random values are not allowed at global scope, so the id is made on first use, inside a handler.
const isolateId = (): string => (isolate ??= crypto.randomUUID().slice(0, 8));

/** Pools never change under a name once a run uses it, so an isolate keeps what it read. */
const pools = new Map<string, Promise<QueryPool>>();

function poolOf(env: BenchEnv, name: string): Promise<QueryPool> {
  let pool = pools.get(name);
  if (pool === undefined) {
    pool = env.RESULTS.get(`pools/${name}.json`).then(async (object) => {
      if (object === null) throw new Error(`no pool named ${name}`);
      return parseQueryPool(await object.json());
    });
    pools.set(name, pool);
    pool.catch(() => pools.delete(name));
  }
  return pool;
}

export class LoadDriverDO extends DurableObject<BenchEnv> {
  async run(input: DriverInput): Promise<DriverResult> {
    const colo = await coloOf();
    const pool = input.queryPool === null ? null : await poolOf(this.env, input.queryPool);
    const wait = input.startAt - Date.now();
    if (wait > 0) await sleep(wait);
    const totalS = input.warmupS + input.durationS;
    const endAt = input.startAt + totalS * 1_000;
    const empty = (): HistogramData => ({ buckets: [], maxMs: 0 });
    const seconds: SecondStats[] = Array.from({ length: totalS }, (_, second) => ({
      second, due: 0, sent: 0, shed: 0, ok: 0, replayed: 0, errors: {}, write: empty(), lagMaxMs: 0,
      reads: 0, readErrors: 0, rywMisses: 0, read: empty(), queries: 0, queryErrors: 0, queryShed: 0, query: empty(),
    }));
    const writeHist = seconds.map(() => new Histogram());
    const readHist = seconds.map(() => new Histogram());
    const queryHist = seconds.map(() => new Histogram());
    const kinds = new Map<string, KindStats & { hist: Histogram; serverHist: Histogram }>();
    const measuredQueries = new Histogram();
    const slowest: SlowQuery[] = [];
    const apiIsolates: Record<string, ApiIsolate> = {};
    const noteSlow = (q: SlowQuery) => {
      if (slowest.length >= 10 && q.latencyMs <= slowest[slowest.length - 1]!.latencyMs) return;
      slowest.push(q);
      slowest.sort((a, b) => b.latencyMs - a.latencyMs);
      if (slowest.length > 10) slowest.pop();
    };
    const errorSamples: string[] = [];
    const inFlight = new Set<Promise<void>>();
    let acked = 0, ackedFacts = 0, unknown = 0, maxAckedTs = 0;
    const random = rng(hashSeed(`${input.point}/${input.driver}`));
    const api = apiOf(this.env);
    const mixTotal = input.queryMix.reduce((a, b) => a + b, 0);
    const sample = (text: string) => {
      if (errorSamples.length < 20) errorSamples.push(text.slice(0, 300));
    };

    // Everything random is drawn before the first await, in issue order, so a point's workload is
    // the same on every run.
    const write = async (seq: number, dueAt: number, s: SecondStats, w: Histogram, r: Histogram): Promise<void> => {
      const facts = Array.from({ length: input.factsPerCall }, () => ({
        source: `bench:s:${input.driver}`,
        entity: `bench:e:${Math.floor(random() * input.entities)}`,
        field: `bench:f:${Math.floor(random() * input.fields)}`,
        value: { type: "text", value: input.values > 0 ? `v:${Math.floor(random() * input.values)}` : randomText(random, input.valueBytes) },
      }));
      const token = random() < input.tokenShare ? `${input.point}.${input.driver}.${seq}` : undefined;
      const readsBack = random() < input.readShare;
      const result = await api.transact(input.graphId, { facts, ...(token === undefined ? {} : { clientRequestToken: token }) });
      const done = Date.now();
      if (!result.ok) {
        const kind = String(result.status);
        s.errors[kind] = (s.errors[kind] ?? 0) + 1;
        if (result.status >= 500) unknown++;
        sample(`${result.status} ${result.error}`);
        return;
      }
      s.ok++;
      acked++;
      if (!result.value.replayed) ackedFacts += facts.length;
      maxAckedTs = Math.max(maxAckedTs, result.value.key.ts);
      if (result.value.replayed) s.replayed++;
      w.record(done - dueAt);
      if (!readsBack) return;
      const first = facts[0]!;
      const readStarted = Date.now();
      const read = await api.query(input.graphId, { query: `'${first.field}'("${first.entity}", V)`, readToken: result.value.readToken });
      s.reads++;
      if (!read.ok) {
        s.readErrors++;
        sample(`read ${read.status} ${read.error}`);
        return;
      }
      r.record(Date.now() - readStarted);
      // The writes are text, and a row holds the fact's value as stored.
      if (!read.value.rows.some((row) => row.V?.type === "text" && first.value.type === "text" && row.V.value === first.value.value)) s.rywMisses++;
    };

    const query = async (dueAt: number, s: SecondStats, q: Histogram, measured: boolean): Promise<void> => {
      let kind: string = "entity", text: string;
      const expected = pool === null ? null : pool.queries[Math.floor(random() * pool.queries.length)]!;
      if (expected !== null) {
        kind = expected.kind;
        text = expected.query;
      } else {
        let pick = random() * mixTotal;
        for (const [i, k] of QUERY_KINDS.entries()) {
          pick -= input.queryMix[i]!;
          if (pick < 0) {
            kind = k;
            break;
          }
        }
        text = queryFor(kind as QueryKind, random, input);
      }
      const result = await api.query(input.graphId, { query: text });
      const latency = Date.now() - dueAt;
      s.queries++;
      const stats = kinds.get(kind) ?? {
        n: 0, checked: 0, wrong: 0, errors: {}, rows: 0, r2Gets: 0, edgeHits: 0, blocksRead: 0, cacheHits: 0, tuplesRead: 0, scans: 0,
        segmentsTouched: 0, segmentsSkipped: 0, latency: empty(), server: empty(), hist: new Histogram(), serverHist: new Histogram(),
      };
      kinds.set(kind, stats);
      if (!result.ok) {
        s.queryErrors++;
        if (measured) {
          stats.errors[String(result.status)] = (stats.errors[String(result.status)] ?? 0) + 1;
          noteSlow({ kind, id: expected?.id ?? null, latencyMs: latency, error: `${result.status} ${result.error}`, metrics: null });
        }
        sample(`query ${kind} ${expected?.id ?? ""} ${result.status} ${result.error}`);
        return;
      }
      q.record(latency);
      const isolateSeen = result.value.metrics.isolate;
      if (isolateSeen !== undefined) {
        const seen = (apiIsolates[isolateSeen] ??= { queries: 0, cache: null });
        seen.queries++;
        seen.cache = result.value.metrics.cache ?? null;
      }
      // Checked during the warm-up too: a wrong answer is wrong whenever it comes.
      if (expected !== null) stats.checked++;
      if (expected !== null && (result.value.rows.length !== expected.rows || rowsDigest(result.value.rows) !== expected.digest)) {
        stats.wrong++;
        sample(`wrong ${expected.id}: ${result.value.rows.length} rows (digest ${rowsDigest(result.value.rows)}), expected ${expected.rows} (${expected.digest})`);
      }
      if (!measured) return;
      const m = result.value.metrics.source;
      stats.n++;
      stats.rows += result.value.rows.length;
      stats.hist.record(latency);
      stats.serverHist.record(result.value.metrics.totalMs);
      measuredQueries.record(latency);
      const { cache: _cache, ...spent } = result.value.metrics;
      noteSlow({ kind, id: expected?.id ?? null, latencyMs: latency, error: null, metrics: spent });
      if (m) {
        stats.edgeHits += m.edgeHits;
        stats.r2Gets += m.r2Gets;
        stats.blocksRead += m.blocksRead;
        stats.cacheHits += m.cacheHits;
        stats.tuplesRead += m.tuplesRead;
        stats.scans += m.scans;
        stats.segmentsTouched += m.segmentsTouched;
        stats.segmentsSkipped += m.segmentsSkipped ?? 0;
      }
    };

    const writeInterval = input.writeRate > 0 ? 1_000 / input.writeRate : Infinity;
    const queryInterval = input.queryRate > 0 ? 1_000 / input.queryRate : Infinity;
    const writesTotal = Math.floor((totalS * 1_000) / writeInterval);
    const queriesTotal = Math.floor((totalS * 1_000) / queryInterval);
    let writes = 0, queries = 0;
    const launch = (run: () => Promise<void>, onError: () => void) => {
      const p = run().catch((error: unknown) => {
        onError();
        unknown++;
        sample(String(error));
      }).finally(() => inFlight.delete(p));
      inFlight.add(p);
    };
    while (Date.now() < endAt) {
      const now = Date.now();
      const elapsed = now - input.startAt;
      const dueWrites = Math.min(Math.floor(elapsed / writeInterval) + 1, writesTotal);
      while (writes < dueWrites) {
        const dueAt = input.startAt + writes * writeInterval;
        const second = Math.min(totalS - 1, Math.floor((dueAt - input.startAt) / 1_000));
        const s = seconds[second]!;
        s.due++;
        s.lagMaxMs = Math.max(s.lagMaxMs, now - dueAt);
        if (inFlight.size >= input.maxInFlight) s.shed++;
        else {
          s.sent++;
          const seq = writes;
          launch(() => write(seq, dueAt, s, writeHist[second]!, readHist[second]!), () => (s.errors.exception = (s.errors.exception ?? 0) + 1));
        }
        writes++;
      }
      const dueQueries = Math.min(Math.floor(elapsed / queryInterval) + 1, queriesTotal);
      while (queries < dueQueries) {
        const dueAt = input.startAt + queries * queryInterval;
        const second = Math.min(totalS - 1, Math.floor((dueAt - input.startAt) / 1_000));
        const s = seconds[second]!;
        s.lagMaxMs = Math.max(s.lagMaxMs, now - dueAt);
        if (inFlight.size >= input.maxInFlight) s.queryShed++;
        else launch(() => query(dueAt, s, queryHist[second]!, second >= input.warmupS), () => s.queryErrors++);
        queries++;
      }
      await sleep(Math.max(1, Math.min(5, writeInterval / 2, queryInterval / 2)));
    }
    await Promise.race([Promise.allSettled([...inFlight]), sleep(30_000)]);
    seconds.forEach((s, i) => {
      s.write = writeHist[i]!.toData();
      s.read = readHist[i]!.toData();
      s.query = queryHist[i]!.toData();
    });
    const kindsOut = Object.fromEntries([...kinds].map(([k, { hist, serverHist, ...rest }]) => [k, { ...rest, latency: hist.toData(), server: serverHist.toData() }]));
    return {
      driver: input.driver, colo, isolate: isolateId(), seconds, kinds: kindsOut, errorSamples, acked, ackedFacts, unknown, maxAckedTs,
      queryLatency: measuredQueries.toData(), slowest, apiIsolates,
    };
  }
}

type Progress = Readonly<Record<string, unknown>>;

export default {
  async fetch(request, env): Promise<Response> {
    const viewer = await authenticate(request, accessConfig(env));
    if (isRefusal(viewer)) return refusal(viewer);
    if (isCrossSiteWrite(request)) return refusal({ status: 403, reason: "Cross-site writes are refused" });
    const url = new URL(request.url);
    const poolPath = /^\/pools\/([a-z0-9][a-z0-9-]{0,62})$/.exec(url.pathname);
    if (poolPath && request.method === "PUT") {
      let pool: QueryPool;
      try {
        pool = parseQueryPool(await request.json());
      } catch (error) {
        return new Response(`${String(error)}\n`, { status: 400 });
      }
      if (pool.name !== poolPath[1]) return new Response("the pool's name differs from the path\n", { status: 400 });
      await env.RESULTS.put(`pools/${pool.name}.json`, JSON.stringify(pool));
      return Response.json({ name: pool.name, queries: pool.queries.length });
    }
    if (url.pathname === "/version" && request.method === "GET") {
      return Response.json({ bench: { id: env.VERSION.id, commit: env.GIT_COMMIT }, api: await apiOf(env).version() });
    }
    const stored = /^\/runs\/(.+)$/.exec(url.pathname);
    if (stored && request.method === "GET") {
      const object = await env.RESULTS.get(`points/${stored[1]}`);
      return object === null ? new Response("not found\n", { status: 404 }) : new Response(object.body, { headers: { "content-type": "application/json" } });
    }
    if (url.pathname !== "/points" || request.method !== "POST") return new Response("not found\n", { status: 404 });
    let config: PointConfig;
    try {
      config = parsePointConfig(await request.json());
    } catch (error) {
      return new Response(`${String(error)}\n`, { status: 400 });
    }
    const stream = new TransformStream<string, string>();
    const writer = stream.writable.getWriter();
    const send = (line: Progress) => writer.write(`${JSON.stringify(line)}\n`);
    void runPoint(env, config, send).then(
      (result) => send({ kind: "result", ...result }),
      (error: unknown) => send({ kind: "error", error: String(error) }),
    ).finally(() => writer.close());
    return new Response(stream.readable.pipeThrough(new TextEncoderStream()), { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  },
} satisfies ExportedHandler<BenchEnv>;

async function runPoint(env: BenchEnv, config: PointConfig, send: (line: Progress) => Promise<void>) {
  const api = apiOf(env);
  const graphId = graphOf(config);
  // Read-backs are queries too, and a driver's thread evaluates them.
  const drivers = Math.ceil(config.rate / config.perDriver + (config.readRate + config.rate * config.readShare) / config.perDriverReads);
  const writeRate = config.rate / drivers, queryRate = config.readRate / drivers;
  const startAt = Date.now() + 3_000 + drivers * 5;
  const totalS = config.warmupS + config.durationS;
  const endAt = startAt + totalS * 1_000;
  if (config.graph === null) {
    // A fresh point makes its graph with the layout it measures; a point that names a graph reads it as it is.
    const made = await api.create(graphId, { partitions: config.partitions, shards: shardsOf(config) });
    if (!made.ok) throw new Error(`could not make ${graphId}: ${made.error}`);
    if (made.value.partitions !== config.partitions || made.value.shards !== shardsOf(config)) {
      throw new Error(`${graphId} exists with ${made.value.partitions} partitions and ${made.value.shards} shards`);
    }
  }
  await send({ kind: "start", graph: graphId, drivers, writeRate, queryRate, startAt, totalS });

  const watermarks: { at: number; watermark: number; stalenessMs: number; shardWatermarks: Readonly<Record<string, number>> }[] = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sleep(2_000);
      const s = await api.root(graphId).catch(() => null);
      if (s?.ok) {
        const sample = { at: Date.now(), watermark: s.value.watermark, stalenessMs: s.value.stalenessMs, shardWatermarks: s.value.shardWatermarks };
        watermarks.push(sample);
        await send({ kind: "progress", elapsedS: Math.round((Date.now() - startAt) / 1_000), watermark: sample.watermark, stalenessMs: sample.stalenessMs });
      }
    }
  })();
  const ns = env.DRIVERS;
  const hint = env.LOCATION_HINT as DurableObjectLocationHint;
  const settled = await Promise.allSettled(Array.from({ length: drivers }, (_, driver) =>
    ns.get(ns.idFromName(`${config.point}/driver/${driver}`), { locationHint: hint }).run({ ...config, graphId, driver, drivers, startAt, writeRate, queryRate })));
  sampling = false;
  await sampler;
  // A driver that failed took its counts with it: the point says so rather than disappearing.
  const results = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  const failedDrivers = settled.flatMap((s, driver) => (s.status === "rejected" ? [{ driver, error: String(s.reason).slice(0, 300) }] : []));
  if (failedDrivers.length > 0) await send({ kind: "drivers_failed", failedDrivers });
  if (results.length === 0) throw new Error(`every driver failed: ${failedDrivers[0]?.error}`);

  // Verification: every acknowledged write reaches the index, once the watermark has passed the
  // last one acknowledged (by the partition's clock, which stamped it).
  const acked = results.reduce((n, r) => n + r.acked, 0);
  const ackedFacts = results.reduce((n, r) => n + r.ackedFacts, 0);
  const unknown = results.reduce((n, r) => n + r.unknown, 0);
  const needs = Math.max(0, ...results.map((r) => epochOf(r.maxAckedTs)));
  const verifyStarted = Date.now();
  let root = await retried("root status", () => api.root(graphId));
  while (config.rate > 0 && root.ok && root.value.watermark < needs && Date.now() - verifyStarted < 180_000) {
    await send({ kind: "verifying", watermark: root.value.watermark, needs });
    await sleep(2_000);
    root = await retried("root status", () => api.root(graphId));
  }
  const indexedFacts = root.ok ? root.value.indexed.facts : null;
  const reached = root.ok && root.value.watermark >= needs;
  const verification = config.graph !== null ? null : {
    acked, ackedFacts, unknown, indexedFacts, needs, waitedMs: Date.now() - verifyStarted, failedDrivers: failedDrivers.length,
    reachedWatermark: reached,
    // Writes carry no repeated tokens here, so indexed = acknowledged + the unknown ones that were stored.
    // With a failed driver its acknowledged writes are unknown here, so loss cannot be computed.
    // Below the watermark every acknowledged fact must be indexed; short of it, the rest may be on the way.
    lostFacts: indexedFacts === null || failedDrivers.length > 0 || !reached ? null : Math.max(0, ackedFacts - indexedFacts),
    notYetIndexedFacts: indexedFacts === null || reached ? null : Math.max(0, ackedFacts - indexedFacts),
    storedUnackedFacts: indexedFacts === null ? null : Math.max(0, indexedFacts - ackedFacts),
  };

  const summary = summarize(config, results);
  const status = await retried("graph status", () => api.status(graphId));
  const partitions = status.ok ? status.value.partitions : [];
  const commits = partitions.reduce((n, p) => n + p.commits, 0);
  const txs = partitions.reduce((n, p) => n + p.txs, 0);
  const record = {
    schemaVersion: 2, generatedAt: new Date().toISOString(), graph: graphId, config, drivers, writeRate, queryRate, startAt, endAt,
    bench: { versionId: env.VERSION.id, commit: env.GIT_COMMIT, locationHint: env.LOCATION_HINT },
    api: await at("api version", api.version()),
    colos: countBy(results.map((r) => r.colo ?? "unknown")),
    // How many drivers, and partitions, shared an isolate (and so a thread): the most, and how many isolates.
    packing: { drivers: packing(results.map((r) => r.isolate)), partitions: packing(partitions.map((p) => p.isolate)) },
    partitionColos: countBy(partitions.map((p) => p.colo ?? "unknown")),
    summary, verification,
    storage: {
      commits, txs, callsPerCommit: commits === 0 ? null : txs / commits,
      maxBatch: Math.max(0, ...partitions.map((p) => p.maxBatch)),
      restarts: partitions.reduce((n, p) => n + Math.max(0, p.boots - 1), 0),
      root: root.ok ? { counters: root.value.counters, manifests: root.value.manifests, errors: root.value.errors } : null,
      // Every partition's own service time over the whole point, warm-up included.
      serviceMs: latencyOf(mergeHistograms(partitions.map((p) => p.service))),
      shards: status.ok ? status.value.shards.map(({ flushes: _f, ...s }) => s) : [],
      partitions: partitions.map(({ partition, commits, txs, maxBatch, rows, tokens, boots, isolate, colo, service }) => ({ partition, commits, txs, maxBatch, rows, tokens, boots, isolate, colo, serviceMs: latencyOf(service) })),
    },
    watermarks,
    shardFlushes: status.ok ? status.value.shards.map((s) => ({ shard: s.shard, flushes: s.flushes })) : [],
    failedDrivers,
    // Where the query tail is: each driver's measured queries, the API isolates that answered them, and the slowest ones.
    queryDrivers: results.filter((r) => r.queryLatency).map((r) => ({ driver: r.driver, colo: r.colo, isolate: r.isolate, latencyMs: latencyOf(r.queryLatency) })),
    apiIsolates: mergeIsolates(results.map((r) => r.apiIsolates ?? {})),
    slowestQueries: results.flatMap((r) => r.slowest ?? []).sort((a, b) => b.latencyMs - a.latencyMs).slice(0, 20),
    errorSamples: results.flatMap((r) => r.errorSamples).slice(0, 40),
    drivers_raw: results.map((r) => ({ driver: r.driver, colo: r.colo, seconds: r.seconds })),
  };
  const key = `${config.point}.json`;
  await at("saving the point", env.RESULTS.put(`points/${key}`, JSON.stringify(record)));
  const { drivers_raw: _raw, shardFlushes, ...brief } = record;
  return {
    key, ...brief, storage: { ...record.storage, partitions: undefined },
    indexing: summarizeFlushes(shardFlushes.flatMap((s) => s.flushes), startAt, endAt),
  };
}

function mergeIsolates(all: readonly Record<string, ApiIsolate>[]): Record<string, ApiIsolate> {
  const out: Record<string, ApiIsolate> = {};
  for (const one of all) {
    for (const [id, seen] of Object.entries(one)) {
      const merged = (out[id] ??= { queries: 0, cache: null });
      merged.queries += seen.queries;
      merged.cache = seen.cache;
    }
  }
  return out;
}

/** Aggregates over the measured seconds only (after the warm-up). */
function summarize(config: PointConfig, results: readonly DriverResult[]) {
  const write = new Histogram(), read = new Histogram(), query = new Histogram();
  const perSecond: { second: number; due: number; ok: number; errors: number; p50: number; p99: number; queries: number; queryP99: number; lagMaxMs: number }[] = [];
  let due = 0, sent = 0, shed = 0, ok = 0, replayed = 0, reads = 0, readErrors = 0, rywMisses = 0, lagMaxMs = 0, queries = 0, queryErrors = 0, queryShed = 0;
  const errors: Record<string, number> = {};
  const totalS = config.warmupS + config.durationS;
  for (let second = 0; second < totalS; second++) {
    const h = new Histogram(), hq = new Histogram();
    let sDue = 0, sOk = 0, sErr = 0, sLag = 0, sQ = 0;
    for (const r of results) {
      const s = r.seconds[second]!;
      h.merge(s.write);
      hq.merge(s.query);
      sDue += s.due; sOk += s.ok; sLag = Math.max(sLag, s.lagMaxMs); sQ += s.queries;
      sErr += Object.values(s.errors).reduce((a, b) => a + b, 0);
      if (second < config.warmupS) continue;
      write.merge(s.write); read.merge(s.read); query.merge(s.query);
      due += s.due; sent += s.sent; shed += s.shed; ok += s.ok; replayed += s.replayed; reads += s.reads; readErrors += s.readErrors; rywMisses += s.rywMisses;
      queries += s.queries; queryErrors += s.queryErrors; queryShed += s.queryShed;
      lagMaxMs = Math.max(lagMaxMs, s.lagMaxMs);
      for (const [k, v] of Object.entries(s.errors)) errors[k] = (errors[k] ?? 0) + v;
    }
    const l = latencyOf(h.toData()), lq = latencyOf(hq.toData());
    perSecond.push({ second, due: sDue, ok: sOk, errors: sErr, p50: l.p50, p99: l.p99, queries: sQ, queryP99: lq.p99, lagMaxMs: sLag });
  }
  const byKind: Record<string, Omit<KindStats, "latency" | "server"> & {
    latencyMs: ReturnType<typeof latencyOf>; serverMs: ReturnType<typeof latencyOf>; rowsPerQuery: number; r2GetsPerQuery: number; edgeHitsPerQuery: number; tuplesPerQuery: number;
    segmentsTouchedPerQuery: number; segmentsSkippedPerQuery: number;
  }> = {};
  const kindNames = [...new Set(results.flatMap((r) => Object.keys(r.kinds)))].sort();
  for (const kind of kindNames) {
    const parts = results.map((r) => r.kinds[kind]).filter((k): k is KindStats => k !== undefined);
    if (parts.length === 0) continue;
    const h = new Histogram(), server = new Histogram();
    const sum = { n: 0, checked: 0, wrong: 0, errors: {} as Record<string, number>, rows: 0, r2Gets: 0, edgeHits: 0, blocksRead: 0, cacheHits: 0, tuplesRead: 0, scans: 0, segmentsTouched: 0, segmentsSkipped: 0 };
    for (const p of parts) {
      h.merge(p.latency);
      if (p.server) server.merge(p.server);
      sum.n += p.n; sum.checked += p.checked ?? 0; sum.wrong += p.wrong ?? 0; sum.rows += p.rows; sum.r2Gets += p.r2Gets; sum.edgeHits += p.edgeHits; sum.blocksRead += p.blocksRead; sum.cacheHits += p.cacheHits; sum.tuplesRead += p.tuplesRead; sum.scans += p.scans;
      sum.segmentsTouched += p.segmentsTouched ?? 0; sum.segmentsSkipped += p.segmentsSkipped ?? 0;
      for (const [k, v] of Object.entries(p.errors)) sum.errors[k] = (sum.errors[k] ?? 0) + v;
    }
    const per = (x: number) => (sum.n === 0 ? 0 : x / sum.n);
    byKind[kind] = {
      ...sum, latencyMs: latencyOf(h.toData()), serverMs: latencyOf(server.toData()), rowsPerQuery: per(sum.rows), r2GetsPerQuery: per(sum.r2Gets), edgeHitsPerQuery: per(sum.edgeHits),
      tuplesPerQuery: per(sum.tuplesRead), segmentsTouchedPerQuery: per(sum.segmentsTouched), segmentsSkippedPerQuery: per(sum.segmentsSkipped),
    };
  }
  return {
    measuredS: config.durationS, offeredPerS: due / config.durationS, okPerS: ok / config.durationS,
    due, sent, shed, ok, replayed, errors, writeLatencyMs: latencyOf(write.toData()),
    reads, readErrors, rywMisses, readLatencyMs: latencyOf(read.toData()),
    queries, queriesPerS: queries / config.durationS, queryErrors, queryShed, queryLatencyMs: latencyOf(query.toData()), byKind,
    lagMaxMs, perSecond,
  };
}

type Flush = Readonly<{ at: number; stalenessMs: number; facts: number; totalMs: number }>;

function summarizeFlushes(flushes: readonly Flush[], startAt: number, endAt: number) {
  const during = flushes.filter((f) => f.at >= startAt && f.at <= endAt + 5_000);
  const staleness = during.map((f) => f.stalenessMs).sort((a, b) => a - b);
  const at = (p: number) => (staleness.length === 0 ? null : staleness[Math.min(staleness.length - 1, Math.floor(p * staleness.length))]!);
  return { flushes: during.length, facts: during.reduce((n, f) => n + f.facts, 0), shardStalenessMs: { p50: at(0.5), p99: at(0.99), max: staleness.at(-1) ?? null } };
}

/** Status calls right after a heavy point can fail while partitions drain: try a few times before giving up. */
async function retried<T>(stage: string, call: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  let last: ApiResult<T> | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    last = await call().catch((error: unknown) => ({ ok: false as const, status: 0, error: String(error), retryable: true }));
    if (last.ok) return last;
    await sleep(1_000 * 2 ** Math.min(attempt, 3));
  }
  console.error(JSON.stringify({ event: "bench.status_failed", stage, error: last && !last.ok ? last.error : null }));
  return last!;
}

/** Names the step a failure came from: the runtime's "internal error" says nothing else. */
async function at<T>(stage: string, promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw new Error(`${stage}: ${String(error)}`);
  }
}

function mergeHistograms(parts: readonly HistogramData[]): HistogramData {
  const h = new Histogram();
  for (const p of parts) h.merge(p);
  return h.toData();
}

function packing(isolates: readonly string[]) {
  const counts = Object.values(countBy(isolates));
  return { isolates: counts.length, most: Math.max(0, ...counts) };
}

function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

async function coloOf(): Promise<string | null> {
  try {
    const text = await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text();
    return /^colo=(\w+)$/m.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** mulberry32: a seeded generator, so a point's workload is the same on every run. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomText(random: () => number, bytes: number): string {
  let out = "";
  for (let i = 0; i < bytes; i++) out += ALPHABET[Math.floor(random() * ALPHABET.length)];
  return out;
}

