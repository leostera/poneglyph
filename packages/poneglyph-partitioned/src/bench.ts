// The load generator: its own Worker, so its CPU never shares an isolate with a partition.
//
//   POST /points  a PointConfig → NDJSON: progress lines, then { kind: "result", ... }
//   GET  /runs/:key  a stored result
//
// Drivers are Durable Objects placed by LOCATION_HINT next to the partitions. Each runs an open loop:
// call i is due at startAt + i / rate, whether or not earlier calls have answered, so a slow
// target cannot slow the offered load (no coordinated omission). Latency runs from the moment a
// call was due to its answer; `lag` is how late the driver sent it. Calls go through the
// PoneglyphApi entrypoint of the API Worker, the same code its HTTP routes run.
//
// Clock: Date.now() inside Workers advances only across I/O. Each latency spans an awaited RPC,
// so it is meaningful to about 1 ms; CPU between calls is not visible to it.

import { DurableObject } from "cloudflare:workers";
import { accessConfig, authenticate, isCrossSiteWrite, isRefusal, refusal, type AccessEnv } from "./access.ts";
import { Histogram, latencyOf, type HistogramData } from "./histogram.ts";
import type { GraphStatus, QueryAnswer, TransactBody, QueryBody, TransactReceipt } from "./api.ts";
import type { ApiResult, PoneglyphApi } from "./index.ts";
import type { IndexerStatus } from "./indexer.ts";
import { wallEpoch } from "./keys.ts";

export interface BenchEnv extends AccessEnv {
  API: Service<PoneglyphApi>;
  DRIVERS: DurableObjectNamespace<LoadDriverDO>;
  RESULTS: R2Bucket;
  LOCATION_HINT: string;
  GIT_COMMIT: string;
  VERSION: WorkerVersionMetadata;
}

export type PointConfig = Readonly<{
  /** Names the point's graph and drivers; fresh for every point, so points never share state. */
  point: string;
  partitions: number;
  /** Calls a second offered to the graph, across every driver. */
  rate: number;
  warmupS: number;
  durationS: number;
  factsPerCall: number;
  valueBytes: number;
  fields: number;
  entities: number;
  /** Share of writes carrying a client request token. */
  tokenShare: number;
  /** Share of writes followed by a query for what they wrote, with their read token. */
  readShare: number;
  /** Calls a second one driver offers; more drivers if the rate needs them. */
  perDriver: number;
  /** A driver sends no more than this many calls without answers; later calls are counted as shed. */
  maxInFlight: number;
}>;

const LIMITS = {
  partitions: [1, 512], rate: [1, 200_000], warmupS: [0, 60], durationS: [1, 300], factsPerCall: [1, 1_000], valueBytes: [1, 4_096],
  fields: [1, 1_000], entities: [1, 100_000_000], perDriver: [10, 5_000], maxInFlight: [1, 10_000],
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
  return {
    point, partitions: Math.round(num("partitions", 1)), rate: num("rate", 100), warmupS: Math.round(num("warmupS", 10)), durationS: Math.round(num("durationS", 30)),
    factsPerCall: Math.round(num("factsPerCall", 2)), valueBytes: Math.round(num("valueBytes", 32)), fields: Math.round(num("fields", 8)),
    entities: Math.round(num("entities", 1_000_000)), tokenShare: share("tokenShare"), readShare: share("readShare"),
    perDriver: num("perDriver", 400), maxInFlight: Math.round(num("maxInFlight", 400)),
  };
}

export function graphOf(config: PointConfig): string {
  return `${config.point}-p${config.partitions}`;
}

/** One second of one driver. `second` counts from the start of the warm-up. */
export type SecondStats = {
  second: number;
  due: number;
  sent: number;
  shed: number;
  ok: number;
  replayed: number;
  errors: Record<string, number>;
  write: HistogramData;
  lagMaxMs: number;
  reads: number;
  readErrors: number;
  /** Reads that did not see the write they followed: a broken read-your-writes promise. */
  rywMisses: number;
  read: HistogramData;
};

export type DriverResult = Readonly<{ driver: number; colo: string | null; seconds: SecondStats[]; errorSamples: string[]; acked: number; unknown: number }>;

/** The API's entrypoint as its methods are declared; RPC's mapped types lose the narrowing of ApiResult. */
type Api = {
  transact(graph: string, body: TransactBody): Promise<ApiResult<TransactReceipt>>;
  query(graph: string, body: QueryBody): Promise<ApiResult<QueryAnswer>>;
  status(graph: string): Promise<ApiResult<GraphStatus>>;
  indexer(graph: string): Promise<ApiResult<IndexerStatus>>;
  version(): Promise<Readonly<{ id: string; tag: string; commit: string }>>;
};

function apiOf(env: BenchEnv): Api {
  return env.API as unknown as Api;
}

type DriverInput = PointConfig & Readonly<{ graph: string; driver: number; drivers: number; startAt: number; driverRate: number }>;

export class LoadDriverDO extends DurableObject<BenchEnv> {
  async run(input: DriverInput): Promise<DriverResult> {
    const colo = await coloOf();
    const wait = input.startAt - Date.now();
    if (wait > 0) await sleep(wait);
    const totalS = input.warmupS + input.durationS;
    const endAt = input.startAt + totalS * 1_000;
    const interval = 1_000 / input.driverRate;
    const seconds: SecondStats[] = Array.from({ length: totalS }, (_, second) => ({
      second, due: 0, sent: 0, shed: 0, ok: 0, replayed: 0, errors: {}, write: emptyHistogram(), lagMaxMs: 0, reads: 0, readErrors: 0, rywMisses: 0, read: emptyHistogram(),
    }));
    const writeHist = seconds.map(() => new Histogram());
    const readHist = seconds.map(() => new Histogram());
    const errorSamples: string[] = [];
    const inFlight = new Set<Promise<void>>();
    let acked = 0, unknown = 0;
    let issued = 0;
    const random = rng(hashSeed(`${input.point}/${input.driver}`));

    // Everything random is drawn before the first await, in issue order, so a point's workload is
    // the same on every run.
    const call = async (seq: number, dueAt: number, s: SecondStats, w: Histogram, r: Histogram): Promise<void> => {
      const facts = Array.from({ length: input.factsPerCall }, () => ({
        source: `bench:s:${input.driver}`,
        entity: `bench:e:${Math.floor(random() * input.entities)}`,
        field: `bench:f:${Math.floor(random() * input.fields)}`,
        value: { type: "text", value: randomText(random, input.valueBytes) },
      }));
      const token = random() < input.tokenShare ? `${input.point}.${input.driver}.${seq}` : undefined;
      const readsBack = random() < input.readShare;
      const result = await apiOf(this.env).transact(input.graph, { facts, ...(token === undefined ? {} : { clientRequestToken: token }) });
      const done = Date.now();
      if (!result.ok) {
        const kind = String(result.status);
        s.errors[kind] = (s.errors[kind] ?? 0) + 1;
        if (result.status >= 500) unknown++;
        if (errorSamples.length < 20) errorSamples.push(`${result.status} ${result.error}`.slice(0, 300));
        return;
      }
      s.ok++;
      acked++;
      if (result.value.replayed) s.replayed++;
      w.record(done - dueAt);
      if (!readsBack) return;
      const first = facts[0]!;
      const readStarted = Date.now();
      const read = await apiOf(this.env).query(input.graph, { query: `'${first.field}'("${first.entity}", V)`, readToken: result.value.readToken });
      s.reads++;
      if (!read.ok) {
        s.readErrors++;
        if (errorSamples.length < 20) errorSamples.push(`read ${read.status} ${read.error}`.slice(0, 300));
        return;
      }
      r.record(Date.now() - readStarted);
      if (!read.value.rows.some((row) => row.V?.value === first.value.value)) s.rywMisses++;
    };

    while (Date.now() < endAt) {
      const now = Date.now();
      const due = Math.min(Math.floor((now - input.startAt) / interval) + 1, Math.floor(totalS * 1_000 / interval));
      while (issued < due) {
        const dueAt = input.startAt + issued * interval;
        const second = Math.min(totalS - 1, Math.floor((dueAt - input.startAt) / 1_000));
        const s = seconds[second]!;
        s.due++;
        s.lagMaxMs = Math.max(s.lagMaxMs, now - dueAt);
        if (inFlight.size >= input.maxInFlight) {
          s.shed++;
        } else {
          s.sent++;
          const p = call(issued, dueAt, s, writeHist[second]!, readHist[second]!).catch((error: unknown) => {
            s.errors.exception = (s.errors.exception ?? 0) + 1;
            unknown++;
            if (errorSamples.length < 20) errorSamples.push(String(error).slice(0, 300));
          }).finally(() => inFlight.delete(p));
          inFlight.add(p);
        }
        issued++;
      }
      await sleep(Math.max(1, Math.min(5, interval / 2)));
    }
    await Promise.race([Promise.allSettled([...inFlight]), sleep(30_000)]);
    seconds.forEach((s, i) => {
      s.write = writeHist[i]!.toData();
      s.read = readHist[i]!.toData();
    });
    return { driver: input.driver, colo, seconds, errorSamples, acked, unknown };
  }
}

type Progress = Readonly<Record<string, unknown>>;

export default {
  async fetch(request, env): Promise<Response> {
    const viewer = await authenticate(request, accessConfig(env));
    if (isRefusal(viewer)) return refusal(viewer);
    if (isCrossSiteWrite(request)) return refusal({ status: 403, reason: "Cross-site writes are refused" });
    const url = new URL(request.url);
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
  const graph = graphOf(config);
  const drivers = Math.ceil(config.rate / config.perDriver);
  const driverRate = config.rate / drivers;
  const startAt = Date.now() + 3_000 + drivers * 5;
  const totalS = config.warmupS + config.durationS;
  const endAt = startAt + totalS * 1_000;
  await send({ kind: "start", graph, drivers, driverRate, startAt, totalS });

  const watermarks: { at: number; watermark: number; stalenessMs: number }[] = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sleep(2_000);
      const s = await api.indexer(graph).catch(() => null);
      if (s?.ok) {
        const sample = { at: Date.now(), watermark: s.value.watermark, stalenessMs: s.value.stalenessMs };
        watermarks.push(sample);
        await send({ kind: "progress", elapsedS: Math.round((Date.now() - startAt) / 1_000), ...sample });
      }
    }
  })();
  const ns = env.DRIVERS;
  const hint = env.LOCATION_HINT as DurableObjectLocationHint;
  const results = await Promise.all(Array.from({ length: drivers }, (_, driver) =>
    ns.get(ns.idFromName(`${config.point}/driver/${driver}`), { locationHint: hint }).run({ ...config, graph, driver, drivers, startAt, driverRate })));
  sampling = false;
  await sampler;

  // Verification: every acknowledged write reaches the index exactly once.
  const runEndEpoch = wallEpoch(endAt) + 1;
  const verifyStarted = Date.now();
  let status = await api.status(graph);
  while (status.ok && status.value.indexer.watermark < runEndEpoch && Date.now() - verifyStarted < 120_000) {
    await send({ kind: "verifying", watermark: status.value.indexer.watermark, needs: runEndEpoch });
    await sleep(2_000);
    status = await api.status(graph);
  }
  const acked = results.reduce((n, r) => n + r.acked, 0);
  const unknown = results.reduce((n, r) => n + r.unknown, 0);
  const indexed = status.ok ? status.value.indexer.indexed : null;
  const verification = {
    acked, unknown, indexedTxs: indexed?.txs ?? null, waitedMs: Date.now() - verifyStarted,
    reachedWatermark: status.ok && status.value.indexer.watermark >= runEndEpoch,
    // Writes are unique (no retries here), so indexed = acked + the unknown ones that were stored.
    lost: indexed === null ? null : Math.max(0, acked - indexed.txs),
    storedUnacked: indexed === null ? null : Math.max(0, indexed.txs - acked),
  };

  const summary = summarize(config, results);
  const partitions = status.ok ? status.value.partitions : [];
  const commits = partitions.reduce((n, p) => n + p.commits, 0);
  const txs = partitions.reduce((n, p) => n + p.txs, 0);
  const record = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), graph, config, drivers, driverRate, startAt, endAt,
    bench: { versionId: env.VERSION.id, commit: env.GIT_COMMIT, locationHint: env.LOCATION_HINT },
    api: await api.version(),
    colos: countBy(results.map((r) => r.colo ?? "unknown")),
    summary, verification,
    storage: {
      commits, txs, callsPerCommit: commits === 0 ? null : txs / commits,
      maxBatch: Math.max(0, ...partitions.map((p) => p.maxBatch)), restartsSeen: partitions.filter((p) => p.startedAt > startAt).length,
      partitions: partitions.map(({ partition, commits, txs, maxBatch, rows, tokens, startedAt }) => ({ partition, commits, txs, maxBatch, rows, tokens, startedAt })),
    },
    watermarks,
    indexerFlushes: status.ok ? status.value.indexer.flushes : [],
    errorSamples: results.flatMap((r) => r.errorSamples).slice(0, 40),
    drivers_raw: results.map((r) => ({ driver: r.driver, colo: r.colo, seconds: r.seconds })),
  };
  const key = `${config.point}.json`;
  await env.RESULTS.put(`points/${key}`, JSON.stringify(record));
  const { drivers_raw: _raw, indexerFlushes: _flushes, ...brief } = record;
  return { key, ...brief, storage: { ...record.storage, partitions: undefined } };
}

/** Aggregates over the measured seconds only (after the warm-up). */
function summarize(config: PointConfig, results: readonly DriverResult[]) {
  const write = new Histogram(), read = new Histogram();
  const perSecond: { second: number; due: number; ok: number; errors: number; p50: number; p99: number; lagMaxMs: number }[] = [];
  let due = 0, sent = 0, shed = 0, ok = 0, replayed = 0, reads = 0, readErrors = 0, rywMisses = 0, lagMaxMs = 0;
  const errors: Record<string, number> = {};
  const totalS = config.warmupS + config.durationS;
  for (let second = 0; second < totalS; second++) {
    const h = new Histogram();
    let sDue = 0, sOk = 0, sErr = 0, sLag = 0;
    for (const r of results) {
      const s = r.seconds[second]!;
      h.merge(s.write);
      sDue += s.due; sOk += s.ok; sLag = Math.max(sLag, s.lagMaxMs);
      const e = Object.values(s.errors).reduce((a, b) => a + b, 0);
      sErr += e;
      if (second < config.warmupS) continue;
      write.merge(s.write); read.merge(s.read);
      due += s.due; sent += s.sent; shed += s.shed; ok += s.ok; replayed += s.replayed; reads += s.reads; readErrors += s.readErrors; rywMisses += s.rywMisses;
      lagMaxMs = Math.max(lagMaxMs, s.lagMaxMs);
      for (const [k, v] of Object.entries(s.errors)) errors[k] = (errors[k] ?? 0) + v;
    }
    const l = latencyOf(h.toData());
    perSecond.push({ second, due: sDue, ok: sOk, errors: sErr, p50: l.p50, p99: l.p99, lagMaxMs: sLag });
  }
  return {
    measuredS: config.durationS, offeredPerS: due / config.durationS, okPerS: ok / config.durationS,
    due, sent, shed, ok, replayed, errors, writeLatencyMs: latencyOf(write.toData()),
    reads, readErrors, rywMisses, readLatencyMs: latencyOf(read.toData()), lagMaxMs, perSecond,
  };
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

function emptyHistogram(): HistogramData {
  return { buckets: [], maxMs: 0 };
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

