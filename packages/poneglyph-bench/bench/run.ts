// Runs load points on the deployed prototype and saves every point as it finishes.
//
//   bun bench/run.ts <suite> [--warmup 10] [--duration 30] [--from 0] [--reuse <graph>] [--probe 20] [--set key=value ...] [--name label]
//
// Suites:
//   smoke      1 partition at 50 calls/s for 5 s: the harness and the target work
//   partition  1 partition, 100 → 2,000 calls/s: one partition's ceiling at p99 < 100 ms
//   graph      16, 64 and 200 partitions at 500 calls/s each (8,000 → 100,000 calls/s)
//   wide       400 partitions at 250 calls/s each (100,000 calls/s)
//   tokens     16 partitions at 8,000 calls/s, every call with a client request token
//   ryw        16 partitions at 2,000 calls/s, a quarter of writes read back with their read token
//   reads      seeds a 16-partition graph (about 320,000 facts), then queries it at 500 → 5,000/s
//              (entity, value and join lookups), then queries it while writing at 4,000/s
//   facts      16 partitions at 2,000 calls/s, 1 → 100 facts a call
//   onepiece   queries from a verified pool on the One Piece corpus graph, 250 → 8,000/s, every
//              answer checked: --graph <id> --pool <name> (see bench/onepiece.ts)
//
// A point stops a suite's ramp when its p99 is over 100 ms, or more than 1% of calls fail or are
// shed. Results: bench/results/<stamp>-<suite>.json; each point's raw per-driver seconds stay in
// the bench Worker's R2 bucket under points/<point>.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rowsDigest, type QueryPool, type Row } from "../src/rows.ts";
import { accessHeaders, API_ORIGIN, BENCH_ORIGIN, ENVIRONMENT, provenance, RESULTS_DIR, save, stamp, versions } from "./harness.ts";

type Point = Record<string, number | string>;

const args = process.argv.slice(2);
const suite = args[0] ?? "smoke";
const flag = (name: string, fallback: number): number => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : Number(args[i + 1]);
};
const warmupS = flag("warmup", 10);
const durationS = flag("duration", 30);
/** Skips the suite's first points (not for suites whose later points read an earlier point's graph). */
const from = flag("from", 0);
/** Calls a second this machine sends during each point's measured window, through the public hostname. */
const probeRate = flag("probe", 0);
/** Overrides for every point of the suite, such as --set perDriver=200. */
const overrides: Record<string, number> = {};
args.forEach((a, i) => {
  if (a !== "--set") return;
  const [key, value] = (args[i + 1] ?? "").split("=");
  if (!key || value === undefined || !Number.isFinite(Number(value))) throw new Error(`--set needs key=number, not ${args[i + 1]}`);
  overrides[key] = Number(value);
});
const text = (name: string): string | null => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : String(args[i + 1]);
};
const label = text("name") === null ? "" : `-${text("name")}`;
/** The corpus graph and the pool of verified queries the onepiece suite reads. */
const corpusGraph = text("graph"), poolName = text("pool");

// A read point names the graph a seeding point wrote: "@0" is the graph of this run's first point.
const READ_DATA = { values: 1_000, entities: 10_000, fields: 64 };
const SUITES: Record<string, { ramp: boolean; points: Point[] }> = {
  smoke: { ramp: false, points: [{ partitions: 1, rate: 50, warmupS: 1, durationS: 5, readShare: 0.2, tokenShare: 0.5, readRate: 20, values: 50, entities: 100 }] },
  partition: { ramp: true, points: [100, 250, 500, 750, 1_000, 1_500, 2_000].map((rate) => ({ partitions: 1, rate })) },
  graph: { ramp: true, points: [16, 64, 200].map((partitions) => ({ partitions, rate: partitions * 500 })) },
  // The same 100,000 calls/s on twice the partitions: a partition packed three to an isolate then sees 750 calls/s on its thread, not 1,500.
  wide: { ramp: false, points: [{ partitions: 400, rate: 100_000 }] },
  tokens: { ramp: false, points: [{ partitions: 16, rate: 8_000, tokenShare: 1 }] },
  ryw: { ramp: false, points: [{ partitions: 16, rate: 2_000, readShare: 0.25 }] },
  reads: {
    ramp: true,
    points: [
      { partitions: 16, rate: 4_000, ...READ_DATA },
      ...[500, 2_000, 5_000].map((readRate) => ({ graph: "@0", partitions: 16, rate: 0, readRate, ...READ_DATA })),
      { graph: "@0", partitions: 16, rate: 4_000, readRate: 2_000, ...READ_DATA },
    ],
  },
  // 100 facts a call is 200,000 facts a second: more index shards than the default one for 16 partitions.
  facts: { ramp: true, points: [[1, 1], [10, 1], [100, 8]].map(([factsPerCall, shards]) => ({ partitions: 16, rate: 2_000, factsPerCall, shards })) },
  onepiece: {
    ramp: true,
    points: [
      ...[250, 500, 1_000, 2_000, 4_000, 8_000].map((readRate) => ({ graph: corpusGraph ?? "", queryPool: poolName ?? "", rate: 0, readRate })),
      // Queries while the graph takes writes, in fields of their own, so the pool's answers stay right.
      { graph: corpusGraph ?? "", queryPool: poolName ?? "", rate: 2_000, readRate: 2_000 },
    ],
  },
  // Past the onepiece ladder, until something breaks: 25 queries a second a driver, so 32,000 is 1,280 drivers.
  "onepiece-max": {
    ramp: true,
    points: [16_000, 32_000, 48_000].map((readRate) => ({ graph: corpusGraph ?? "", queryPool: poolName ?? "", rate: 0, readRate })),
  },
};
if (args[0]?.startsWith("onepiece") && (corpusGraph === null || poolName === null)) throw new Error(`${args[0]} needs --graph <id> and --pool <name>`);

const chosen = SUITES[suite];
if (!chosen) throw new Error(`unknown suite ${suite}; one of ${Object.keys(SUITES).join(", ")}`);
const run = `${stamp()}-${suite}${label}`;
const file = `${RESULTS_DIR}/${run}.json`;
const record = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  run, suite, ...provenance(),
  environment: ENVIRONMENT,
  versions: await versions(),
  config: { warmupS, durationS, overrides, points: chosen.points },
  notes: [
    "Open-loop load: call i of a driver is due at startAt + i / rate whatever earlier calls did; latency runs from when a call was due to its answer.",
    "Drivers are Durable Objects of a separate Worker, created with the same locationHint as the partitions (advisory). Calls go driver → PoneglyphApi entrypoint (service binding RPC) → partition.",
    "Latency uses Date.now() inside Workers, which advances only across I/O: each sample spans an awaited RPC, to about 1 ms.",
    "Every point writes to a fresh graph. verification.lost counts acknowledged writes missing from the index once the watermark passed the end of the point.",
    "Index shards own field buckets (bucket = hash(field) mod 64, shard = bucket mod shards); a graph's shards default to ceil(partitions / 25). Reads use the default consistency (the watermark) unless noted; read-backs carry the write's read token.",
    "The probe (--probe) runs on the machine that started the run, over HTTPS to the public hostname through Access: its latency includes the network to the nearest Cloudflare location.",
    "Queries read sorted R2 segments by byte range: an entity lookup reads the EAV blocks under (field, entity), a value lookup the AVE blocks under (field, value); headers and blocks are cached per isolate.",
  ],
  points: [] as unknown[],
};
save(file, record);

// --reuse <graph> stands for this run's first point, so read points can run on a graph seeded before.
const graphs: string[] = [];
{
  const i = args.indexOf("--reuse");
  if (i !== -1) graphs.push(String(args[i + 1]));
}
for (const [i, point] of chosen.points.entries()) {
  if (i < from) continue;
  const config: Record<string, unknown> = { warmupS, durationS, ...point, ...overrides, point: `${run.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24)}-${i}`.replace(/^-+/, "") };
  if (typeof config.graph === "string" && config.graph.startsWith("@")) config.graph = graphs[Number(config.graph.slice(1))];
  console.log(`\n▶ point ${i + 1}/${chosen.points.length} ${JSON.stringify(point)}`);
  const probe: ProbeSample[] = [];
  const result = await measure(config, probe);
  const probeQueries = probe.filter((p) => p.kind === "query");
  const probeSummary = probeRate > 0 ? summarizeProbe(probe) : null;
  record.points.push({ config, result, probe: probeSummary === null ? null : { rate: probeRate, ...probeSummary, samples: probe } });
  if (probeSummary && probeQueries.length > 0) console.log(`  probe from here: queries p50 ${probeSummary.query.p50} ms p99 ${probeSummary.query.p99} ms max ${probeSummary.query.max} ms (n ${probeSummary.query.n}, errors ${probeSummary.query.errors}, wrong ${probeSummary.wrong})`);
  else if (probeSummary) console.log(`  probe from here: writes p50 ${probeSummary.write.p50} ms p99 ${probeSummary.write.p99} ms max ${probeSummary.write.max} ms (n ${probeSummary.write.n}, errors ${probeSummary.write.errors})  own-write reads p50 ${probeSummary.read.p50} ms p99 ${probeSummary.read.p99} ms (misses ${probeSummary.rywMisses})`);
  save(file, record);
  if (result === null) break;
  graphs.push(String(result.graph));
  type Latency = { p50: number; p95: number; p99: number; max: number };
  const s = result.summary as {
    writeLatencyMs: Latency; okPerS: number; due: number; ok: number; shed: number; errors: Record<string, number>; rywMisses: number; reads: number; readLatencyMs: Latency; lagMaxMs: number;
    queries: number; queriesPerS: number; queryErrors: number; queryShed: number; queryLatencyMs: Latency;
    byKind: Record<string, {
      n: number; checked?: number; wrong?: number; latencyMs: Latency; serverMs?: Latency; rowsPerQuery: number; r2GetsPerQuery: number; edgeHitsPerQuery: number; tuplesPerQuery: number;
      segmentsTouchedPerQuery?: number; segmentsSkippedPerQuery?: number; errors: Record<string, number>;
    }>;
  };
  const v = result.verification as { lostFacts: number | null; notYetIndexedFacts?: number | null; storedUnackedFacts: number | null; reachedWatermark: boolean } | null;
  const st = result.storage as { callsPerCommit: number | null; maxBatch: number; restarts: number };
  const ix = result.indexing as { shardStalenessMs: { p50: number | null; p99: number | null } };
  const failed = Object.values(s.errors).reduce((a, b) => a + b, 0);
  if (s.due > 0) {
    console.log(`  writes ${s.okPerS.toFixed(0)}/s  p50 ${s.writeLatencyMs.p50} ms  p95 ${s.writeLatencyMs.p95} ms  p99 ${s.writeLatencyMs.p99} ms  max ${s.writeLatencyMs.max} ms  errors ${failed}  shed ${s.shed}  lag ${s.lagMaxMs} ms`);
    console.log(`  driver colos ${JSON.stringify(result.colos)}  partition colos ${JSON.stringify(result.partitionColos)}  partition service ${JSON.stringify((result.storage as { serviceMs: unknown }).serviceMs)}`);
    console.log(`  calls/commit ${st.callsPerCommit?.toFixed(2)}  max batch ${st.maxBatch}  restarts ${st.restarts}  index lag p50 ${ix.shardStalenessMs.p50} ms p99 ${ix.shardStalenessMs.p99} ms` + (v ? `  lost facts ${v.lostFacts}  stored-unacked ${v.storedUnackedFacts}${probeSummary ? ` (the probe's own writes: ${probeSummary.write.n})` : ""}  watermark reached ${v.reachedWatermark}${v.notYetIndexedFacts ? `  not yet indexed ${v.notYetIndexedFacts}` : ""}` : ""));
  }
  if (s.reads > 0) console.log(`  read-backs ${s.reads}  p50 ${s.readLatencyMs.p50} ms  p99 ${s.readLatencyMs.p99} ms  ryw misses ${s.rywMisses}`);
  if (s.queries > 0) {
    console.log(`  queries ${s.queriesPerS.toFixed(0)}/s  p50 ${s.queryLatencyMs.p50} ms  p95 ${s.queryLatencyMs.p95} ms  p99 ${s.queryLatencyMs.p99} ms  max ${s.queryLatencyMs.max} ms  errors ${s.queryErrors}  shed ${s.queryShed}`);
    for (const [kind, k] of Object.entries(s.byKind)) {
      const server = k.serverMs ? `  (API p50 ${k.serverMs.p50} p99 ${k.serverMs.p99})` : "";
      const segments = k.segmentsTouchedPerQuery === undefined ? "" : `  segments/q ${k.segmentsTouchedPerQuery.toFixed(1)} (+${(k.segmentsSkippedPerQuery ?? 0).toFixed(1)} skipped)`;
      console.log(`    ${kind.padEnd(20)} n ${String(k.n).padStart(6)}  p50 ${k.latencyMs.p50} ms  p99 ${k.latencyMs.p99} ms${server}  rows/q ${k.rowsPerQuery.toFixed(1)}  tuples/q ${k.tuplesPerQuery.toFixed(0)}${segments}  R2 GETs/q ${k.r2GetsPerQuery.toFixed(2)}  edge hits/q ${k.edgeHitsPerQuery.toFixed(2)}  errors ${JSON.stringify(k.errors)}${k.checked ? `  checked ${k.checked} wrong ${k.wrong}` : ""}`);
    }
    // Where the tail is: per driver, per API isolate, and the slowest queries with what the API spent on them.
    const drivers = (result.queryDrivers ?? []) as { driver: number; colo: string | null; latencyMs: Latency }[];
    if (drivers.length > 0) {
      const p99s = drivers.map((d) => d.latencyMs.p99).sort((a, b) => a - b);
      console.log(`  per driver p99: min ${p99s[0]} median ${p99s[Math.floor(p99s.length / 2)]} max ${p99s[p99s.length - 1]} ms (${drivers.length} drivers)`);
    }
    const isolates = Object.values((result.apiIsolates ?? {}) as Record<string, { queries: number; cache: { blocks: { bytes: number; evictions: number } } | null }>);
    if (isolates.length > 0) console.log(`  API isolates ${isolates.length}, queries each ${isolates.map((x) => x.queries).sort((a, b) => b - a).slice(0, 8).join(" ")}…, block cache evictions ${isolates.reduce((n, x) => n + (x.cache?.blocks.evictions ?? 0), 0)}`);
    const slow = (result.slowestQueries ?? []) as { kind: string; id: string | null; latencyMs: number; error: string | null; metrics: { totalMs: number; manifestMs: number; tailMs: number; evaluationMs: number; isolate?: string } | null }[];
    for (const q of slow.slice(0, 5)) {
      console.log(`    slow ${q.kind} ${q.id ?? ""} ${q.latencyMs} ms: ${q.error ?? `API ${q.metrics?.totalMs} ms (manifest ${q.metrics?.manifestMs}, tail ${q.metrics?.tailMs}, evaluation ${q.metrics?.evaluationMs}) on ${q.metrics?.isolate}`}`);
    }
  }
  const writeBroke = s.due > 0 && (s.writeLatencyMs.p99 > 100 || (failed + s.shed) > 0.01 * s.due);
  // A wrong answer breaks a point whatever the rest says.
  const wrong = Object.values(s.byKind).reduce((n, k) => n + (k.wrong ?? 0), 0);
  if (wrong > 0) console.log(`  ✗ ${wrong} wrong answers`);
  const readBroke = s.queries > 0 && ((s.queryErrors + s.queryShed) > 0.01 * s.queries || wrong > 0);
  // A point that only seeds a graph for reads does not stop the ramp on its write latency.
  const seeding = chosen.points.slice(i + 1).some((p) => p.graph === `@${i}`);
  // So does a point whose writes the index could not take within the verification wait.
  const indexBehind = v !== null && s.due > 0 && !v.reachedWatermark;
  const broke = (writeBroke && !seeding) || readBroke || indexBehind || (v !== null && (v.lostFacts ?? 0) > 0);
  if (chosen.ramp && broke) {
    console.log("  ✗ over budget (write p99 > 100 ms, > 1% failed, the index behind, or a lost write); the ramp stops here");
    break;
  }
}
console.log(`\nsaved ${file}`);

type ProbeSample = { kind: "write" | "read" | "query"; dueAt: number; ms: number; status: number; miss?: boolean; wrong?: boolean; id?: string };

/** Queries from the pool, from this machine over HTTPS, each answer checked like the drivers check theirs. */
async function runQueryProbe(graph: string, pool: QueryPool, startAt: number, durationS: number, out: ProbeSample[]): Promise<void> {
  const headers = { ...accessHeaders(), "content-type": "application/json" };
  const wait = startAt - Date.now();
  if (wait > 0) await Bun.sleep(wait);
  const interval = 1_000 / probeRate;
  const calls: Promise<void>[] = [];
  for (let i = 0; i < Math.floor(durationS * probeRate); i++) {
    const dueAt = startAt + i * interval;
    const delay = dueAt - Date.now();
    if (delay > 0) await Bun.sleep(delay);
    const q = pool.queries[Math.floor(Math.random() * pool.queries.length)]!;
    calls.push((async () => {
      const response = await fetch(`${API_ORIGIN}/v1/graphs/${graph}/query`, { method: "POST", headers, body: JSON.stringify({ query: q.query }) }).catch(() => null);
      const answer = response?.ok ? ((await response.json()) as { rows: Row[] }) : null;
      out.push({ kind: "query", dueAt, ms: Date.now() - dueAt, status: response?.status ?? 0, id: q.id, wrong: answer !== null && (answer.rows.length !== q.rows || rowsDigest(answer.rows) !== q.digest) });
    })());
  }
  await Promise.allSettled(calls);
}

/**
 * An open loop from this machine, as a user would call: HTTPS to the public hostname, through
 * Access and the edge, to the API Worker. One write in four is read back with its read token.
 */
async function runProbe(graph: string, startAt: number, durationS: number, out: ProbeSample[]): Promise<void> {
  const headers = { ...accessHeaders(), "content-type": "application/json" };
  const wait = startAt - Date.now();
  if (wait > 0) await Bun.sleep(wait);
  const interval = 1_000 / probeRate;
  const total = Math.floor(durationS * probeRate);
  const calls: Promise<void>[] = [];
  for (let i = 0; i < total; i++) {
    const dueAt = startAt + i * interval;
    const delay = dueAt - Date.now();
    if (delay > 0) await Bun.sleep(delay);
    calls.push((async () => {
      const entity = `bench:e:probe-${i}`, value = `probe-${i}`;
      const body = JSON.stringify({ facts: [{ source: "bench:s:probe", entity, field: "bench:f:probe", value: { type: "text", value } }] });
      const response = await fetch(`${API_ORIGIN}/v1/graphs/${graph}/transactions`, { method: "POST", headers, body }).catch(() => null);
      const text = response ? await response.text() : "";
      out.push({ kind: "write", dueAt, ms: Date.now() - dueAt, status: response?.status ?? 0 });
      if (!response?.ok || i % 4 !== 0) return;
      const { readToken } = JSON.parse(text) as { readToken: string };
      const readStarted = Date.now();
      const read = await fetch(`${API_ORIGIN}/v1/graphs/${graph}/query`, { method: "POST", headers, body: JSON.stringify({ query: `'bench:f:probe'("${entity}", V)`, readToken }) }).catch(() => null);
      const answer = read?.ok ? ((await read.json()) as { rows: { V?: { value: string } }[] }) : null;
      out.push({ kind: "read", dueAt: readStarted, ms: Date.now() - readStarted, status: read?.status ?? 0, miss: answer !== null && !answer.rows.some((r) => r.V?.value === value) });
    })());
  }
  await Promise.allSettled(calls);
}

function summarizeProbe(samples: readonly ProbeSample[]) {
  const of = (kind: "write" | "read" | "query") => {
    const ok = samples.filter((s) => s.kind === kind && s.status === 200).map((s) => s.ms).sort((a, b) => a - b);
    const at = (p: number) => (ok.length === 0 ? null : ok[Math.min(ok.length - 1, Math.ceil(p * ok.length) - 1)]!);
    return { n: ok.length, errors: samples.filter((s) => s.kind === kind && s.status !== 200).length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: ok.at(-1) ?? null };
  };
  return { write: of("write"), read: of("read"), query: of("query"), rywMisses: samples.filter((s) => s.miss).length, wrong: samples.filter((s) => s.wrong).length };
}

async function measure(config: Record<string, unknown>, probe: ProbeSample[]): Promise<Record<string, unknown> | null> {
  let probing: Promise<void> | null = null;
  const response = await fetch(`${BENCH_ORIGIN}/points`, { method: "POST", headers: { ...accessHeaders(), "content-type": "application/json" }, body: JSON.stringify(config) });
  if (!response.ok || response.body === null) {
    console.log(`  HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return null;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
      buffer = buffer.slice(nl + 1);
      if (line.kind === "result") {
        await probing;
        return line;
      }
      if (line.kind === "error") {
        console.log(`  error: ${String(line.error)}`);
        return null;
      }
      if (line.kind === "start" && probeRate > 0 && typeof config.queryPool === "string") {
        const pool = JSON.parse(readFileSync(join(import.meta.dirname, "onepiece", `${config.queryPool}.json`), "utf8")) as QueryPool;
        probing = runQueryProbe(String(line.graph), pool, Number(line.startAt) + Number(config.warmupS) * 1_000, Number(config.durationS), probe);
      } else if (line.kind === "start" && probeRate > 0) probing = runProbe(String(line.graph), Number(line.startAt) + Number(config.warmupS) * 1_000, Number(config.durationS), probe);
      if (line.kind === "start") console.log(`  graph ${line.graph}: ${line.drivers} drivers, each ${Number(line.writeRate).toFixed(1)} writes/s and ${Number(line.queryRate).toFixed(1)} queries/s, ${line.totalS} s`);
      else if (line.kind === "progress") process.stdout.write(`  t=${line.elapsedS}s watermark lag ${line.stalenessMs} ms\r`);
      else if (line.kind === "drivers_failed") console.log(`\n  ✗ drivers failed: ${JSON.stringify(line.failedDrivers).slice(0, 400)}`);
      else if (line.kind === "verifying") process.stdout.write(`  verifying: watermark ${line.watermark} → ${line.needs}      \r`);
    }
  }
  console.log("  the stream ended without a result");
  return null;
}
