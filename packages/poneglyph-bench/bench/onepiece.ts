// The One Piece wiki corpus on the prototype: load it, make a pool of queries whose answers come from
// an independent evaluation of the same facts, check every answer the deployed prototype gives, and
// hand the pool of answered queries to load points (bench/run.ts onepiece).
//
//   bun --use-system-ca bench/onepiece.ts load   --graph onepiece-wiki-p16-s16 [--concurrency 32]
//   bun --use-system-ca bench/onepiece.ts verify --graph onepiece-wiki-p16-s16 [--pool onepiece-v1] [--concurrency 16]
//   bun bench/onepiece.ts digests [--pool onepiece-v1]
//
// `verify` builds the candidate queries, runs each once over HTTPS from this machine, compares the
// whole bag of rows with the expected one, saves the outcome of every query to bench/results, and
// uploads the pool of queries that were answered right to the bench Worker. `digests` computes a
// saved pool's expected answers again from the corpus alone, and sends nothing.
//
// Inputs are the pinned corpus of packages/write-path-bench (`prepare:corpus`, `prepare:enrichment`),
// checked against their pinned digests before anything is sent or evaluated. Base facts take the
// source the hosted import gave them, wiki:onepiece:dump:<xml sha256>.

import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { BuiltinClause, DatalogQuery, Term } from "../../poneglyph/src/datalog/ast.ts";
import { parseDatalogQuery } from "../../poneglyph/src/datalog/parser.ts";
import type { DatalogValue } from "../../poneglyph/src/datalog/value.ts";
import { epochOf } from "../../poneglyph/src/storage/keys.ts";
import { canonicalRows, rowsDigest, type PoolQuery, type QueryPool, type Row } from "../src/rows.ts";
import { accessHeaders, API_ORIGIN, BENCH_ORIGIN, ENVIRONMENT, provenance, RESULTS_DIR, save, stamp, versions } from "./harness.ts";

const CORPUS = join(import.meta.dirname, "../../write-path-bench/.data");
const BASE = { facts: join(CORPUS, "facts.ndjson"), sha256: "e09d65047fe1479eacc7823761526d8280e3071d5c805ddf4b9bef43acb29064", count: 1_530_195 };
const XML_SHA256 = "1446ff8fca4bdebd289e5a546d67078d1170369fb3bfb65a35c758d53cd4e084";
const OVERLAY = { facts: join(CORPUS, `onepiece-enrichment-v5-${XML_SHA256.slice(0, 12)}/facts.ndjson`), sha256: "916662b580009a734426436db0cffbc9e0e9b372155ee312cb08381f8bede359", count: 35_986 };
const BASE_SOURCE = `wiki:onepiece:dump:${XML_SHA256}`;
const CORPUS_ID = `onepiece-${BASE.sha256.slice(0, 12)}-${OVERLAY.sha256.slice(0, 12)}`;
const MAX_CALL_FACTS = 1_000;
const MAX_CALL_BYTES = 900_000; // under the API's 1,000,000-byte limit
const MAX_ROWS = 10_000; // the API's result limit

type Fact = { source: string; entity: string; field: string; value: { type: string; value: unknown }; retraction: boolean };

const args = process.argv.slice(2);
const command = args[0];
const option = (name: string, fallback?: string): string => {
  const i = args.indexOf(`--${name}`);
  const value = i === -1 ? fallback : args[i + 1];
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
};

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function checkCorpus(): Promise<void> {
  for (const input of [BASE, OVERLAY]) {
    if (!existsSync(input.facts)) throw new Error(`${input.facts} is missing: run prepare:corpus and prepare:enrichment in packages/write-path-bench`);
    const digest = await sha256Of(input.facts);
    if (digest !== input.sha256) throw new Error(`${input.facts}: sha256 ${digest}, pinned ${input.sha256}`);
  }
}

/** Every corpus fact in file order, base first; base facts take the hosted import's source. */
async function* corpusFacts(): AsyncGenerator<{ fact: Fact; part: "base" | "overlay" }> {
  for (const [part, path] of [["base", BASE.facts], ["overlay", OVERLAY.facts]] as const) {
    for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
      const fact = JSON.parse(line) as Fact;
      if (part === "base") fact.source = BASE_SOURCE;
      yield { fact, part };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// load

type Batch = { n: number; part: "base" | "overlay"; facts: Fact[]; bytes: number };

/** Whole pages per call for the base corpus (a page's facts start with its title), up to the call limits. */
async function* batches(): AsyncGenerator<Batch> {
  let n = 0, batch: Batch | null = null, page: Fact[] = [];
  const size = (facts: readonly Fact[]) => facts.reduce((bytes, f) => bytes + JSON.stringify(f).length + 1, 0);
  const add = function* (facts: Fact[], part: Batch["part"]): Generator<Batch> {
    const bytes = size(facts);
    if (batch !== null && (batch.part !== part || batch.facts.length + facts.length > MAX_CALL_FACTS || batch.bytes + bytes > MAX_CALL_BYTES)) {
      yield batch;
      batch = null;
    }
    batch ??= { n: n++, part, facts: [], bytes: 0 };
    batch.facts.push(...facts);
    batch.bytes += bytes;
  };
  for await (const { fact, part } of corpusFacts()) {
    if (part === "base") {
      if (fact.field === "wiki:page:title" && page.length > 0) {
        yield* add(page, "base");
        page = [];
      }
      page.push(fact);
    } else {
      if (page.length > 0) {
        yield* add(page, "base");
        page = [];
      }
      yield* add([fact], "overlay");
    }
  }
  if (page.length > 0) yield* add(page, "base");
  if (batch !== null) yield batch;
}

async function load(): Promise<void> {
  const graph = option("graph");
  const concurrency = Number(option("concurrency", "32"));
  await checkCorpus();
  // The layout the recorded runs used: 16 partitions and 16 index shards. A graph that exists keeps its own.
  const made = await fetch(`${API_ORIGIN}/v1/graphs/${graph}`, {
    method: "PUT", headers: { ...accessHeaders(), "content-type": "application/json" }, body: JSON.stringify({ partitions: 16, shards: 16 }),
  });
  if (!made.ok) throw new Error(`could not make ${graph}: ${made.status} ${await made.text()}`);
  console.log(`graph ${graph}: ${JSON.stringify(await made.json())}`);
  const journalDir = join(import.meta.dirname, "../.artifacts/onepiece");
  mkdirSync(journalDir, { recursive: true });
  const journal = join(journalDir, `${graph}.ndjson`);
  // A rerun skips the calls a previous run had answered: tokens make a repeat harmless only for a few minutes.
  const done = new Map<number, { ts: number }>();
  if (existsSync(journal)) for (const line of readFileSync(journal, "utf8").split("\n").filter(Boolean)) {
    const entry = JSON.parse(line) as { n: number; ts: number };
    done.set(entry.n, entry);
  }
  const headers = { ...accessHeaders(), "content-type": "application/json" };
  const latencies: number[] = [];
  let sent = 0, facts = 0, retries = 0, maxTs = Math.max(0, ...[...done.values()].map((d) => d.ts)), calls = 0;
  const started = Date.now();
  const inFlight = new Set<Promise<void>>();
  const progress = setInterval(() => {
    const s = (Date.now() - started) / 1_000;
    console.log(`  ${s.toFixed(0)} s: ${calls} calls, ${facts} facts (${(facts / s).toFixed(0)} facts/s), ${inFlight.size} in flight, ${retries} retries`);
  }, 5_000);
  const send = async (batch: Batch): Promise<void> => {
    const token = `${CORPUS_ID}:${batch.part}:${batch.n}`;
    const body = JSON.stringify({ facts: batch.facts, clientRequestToken: token });
    for (let attempt = 0; ; attempt++) {
      const t0 = Date.now();
      const response = await fetch(`${API_ORIGIN}/v1/graphs/${graph}/transactions`, { method: "POST", headers, body }).catch((error: unknown) => error as Error);
      if (!(response instanceof Error) && response.ok) {
        const receipt = (await response.json()) as { txId: string; key: { ts: number }; replayed: boolean };
        latencies.push(Date.now() - t0);
        maxTs = Math.max(maxTs, receipt.key.ts);
        appendFileSync(journal, `${JSON.stringify({ n: batch.n, part: batch.part, facts: batch.facts.length, txId: receipt.txId, ts: receipt.key.ts, replayed: receipt.replayed })}\n`);
        calls++;
        facts += batch.facts.length;
        return;
      }
      const status = response instanceof Error ? 0 : response.status;
      const text = response instanceof Error ? String(response) : await response.text();
      // Only an unknown outcome is retried, with the same token; a refusal stops the load.
      if (status !== 0 && status < 500) throw new Error(`batch ${batch.n}: HTTP ${status} ${text.slice(0, 300)}`);
      if (attempt >= 8) throw new Error(`batch ${batch.n}: gave up after ${attempt + 1} attempts, last ${status} ${text.slice(0, 200)}`);
      retries++;
      await Bun.sleep(200 * 2 ** attempt);
    }
  };
  const failures: string[] = [];
  for await (const batch of batches()) {
    if (done.has(batch.n)) continue;
    while (inFlight.size >= concurrency) await Promise.race(inFlight);
    sent++;
    const p: Promise<void> = send(batch).catch((error: unknown) => void failures.push(String(error))).finally(() => inFlight.delete(p));
    inFlight.add(p);
    if (failures.length > 0) break;
  }
  await Promise.allSettled([...inFlight]);
  clearInterval(progress);
  const loadMs = Date.now() - started;
  if (failures.length > 0) throw new Error(`the load stopped: ${failures[0]}`);
  console.log(`loaded ${facts} facts in ${calls} calls in ${(loadMs / 1_000).toFixed(1)} s; waiting for the index`);

  const needs = epochOf(maxTs);
  const indexStarted = Date.now();
  type RootView = { watermark: number; indexed: { facts: number }; stalenessMs: number };
  let root: RootView | null = null;
  for (;;) {
    const response = await fetch(`${API_ORIGIN}/v1/graphs/${graph}/status`, { headers });
    if (response.ok) root = ((await response.json()) as { root: RootView }).root;
    if (root !== null && root.watermark >= needs) break;
    if (Date.now() - indexStarted > 15 * 60_000) throw new Error(`the index did not reach the last write in 15 minutes (at ${root?.watermark}, needs ${needs})`);
    await Bun.sleep(2_000);
  }
  const indexMs = Date.now() - indexStarted;
  latencies.sort((a, b) => a - b);
  const q = (p: number) => latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)] ?? null;
  const result = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), run: `${stamp()}-onepiece-load`, ...provenance(), environment: ENVIRONMENT, versions: await versions(),
    graph, corpus: { id: CORPUS_ID, base: BASE, overlay: OVERLAY, baseSource: BASE_SOURCE },
    load: {
      concurrency, calls, facts, retries, skippedFromJournal: done.size, wallMs: loadMs, factsPerS: facts / (loadMs / 1_000), callsPerS: calls / (loadMs / 1_000),
      callLatencyMs: { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: latencies.at(-1) ?? null },
    },
    index: { msAfterLoad: indexMs, watermark: root!.watermark, needs, indexedFacts: root!.indexed.facts },
    notes: ["Calls go from this machine over HTTPS through Access to the public hostname, so call latency includes that path.", "Each call carries a client request token, so a retried call is stored once."],
  };
  save(join(RESULTS_DIR, `${result.run}.json`), result);
  console.log(`indexed ${root!.indexed.facts} facts ${(indexMs / 1_000).toFixed(1)} s after the load; call p50 ${q(0.5)} ms p99 ${q(0.99)} ms`);
}

// ---------------------------------------------------------------------------------------------
// the independent evaluation: every active tuple in memory, and a nested-loop evaluator over it

// A tuple keeps its fact's value, which a row returns, and what a query matches it by.
type Tuple = Readonly<{ entity: string; value: DatalogValue; fact: Fact["value"] }>;
type Relation = { all: Tuple[]; byEntity: Map<string, Tuple[]>; byValue: Map<string, Tuple[]> };
/** A variable's value: what it matches by, and the fact value of the first atom that bound it. */
type Bound = DatalogValue & { fact: Fact["value"] };

const valueKey = (v: DatalogValue) => `${v.type}:${v.value}`;

/** A fact value as the query language matches it: text and references by their characters, numbers as integers. */
function datalogValueOf(value: Fact["value"]): DatalogValue {
  if (value.type === "number" && typeof value.value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value.value) && value.value !== "-0") return { type: "integer", value: value.value };
  if ((value.type === "text" || value.type === "reference") && typeof value.value === "string") return { type: "string", value: value.value };
  throw new Error(`the corpus holds a ${value.type} value, which this evaluation does not model`);
}

/** A 53-bit identity hash of (source, entity, field, value): the corpus repeats one page, and a repeated assertion is one fact. */
function identity(f: Fact): number {
  const text = `${f.source}\u0000${f.entity}\u0000${f.field}\u0000${JSON.stringify(f.value)}`;
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a * 2 ** 21 + (b >>> 11);
}

async function evaluation(): Promise<Map<string, Relation>> {
  const relations = new Map<string, Relation>();
  const seen = new Set<number>();
  let facts = 0, repeated = 0;
  for await (const { fact } of corpusFacts()) {
    facts++;
    if (fact.retraction) throw new Error("the corpus holds no retractions");
    const id = identity(fact);
    if (seen.has(id)) {
      repeated++;
      continue;
    }
    seen.add(id);
    let r = relations.get(fact.field);
    if (r === undefined) relations.set(fact.field, (r = { all: [], byEntity: new Map(), byValue: new Map() }));
    const tuple = { entity: fact.entity, value: datalogValueOf(fact.value), fact: fact.value };
    r.all.push(tuple);
    const e = r.byEntity.get(tuple.entity);
    if (e) e.push(tuple);
    else r.byEntity.set(tuple.entity, [tuple]);
    const k = valueKey(tuple.value), v = r.byValue.get(k);
    if (v) v.push(tuple);
    else r.byValue.set(k, [tuple]);
  }
  if (facts !== BASE.count + OVERLAY.count) throw new Error(`read ${facts} facts, expected ${BASE.count + OVERLAY.count}`);
  console.log(`evaluation: ${facts} facts, ${repeated} repeated assertions, ${relations.size} fields`);
  return relations;
}

function resolveTerm(term: Term, binding: ReadonlyMap<string, Bound>): DatalogValue | undefined {
  if (term.kind === "constant") return term.value;
  if (term.kind === "variable") return binding.get(term.name);
  return undefined;
}
/** An atom matches a value of its own kind only: 2 is not 2.0. */
const same = (a: DatalogValue, b: DatalogValue) => a.type === b.type && a.value === b.value;
const numeric = (v: DatalogValue) => v.type === "integer" || v.type === "decimal";
/** A number as unscaled digits over a power of ten, by BigInt arithmetic: no string tricks shared with the instance. */
function rational(v: DatalogValue): { unscaled: bigint; scale: number } {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v.value);
  if (!match) throw new Error(`not a written-out number: ${v.value}`);
  return { unscaled: BigInt(`${match[1]}${match[2]}${match[3] ?? ""}`), scale: (match[3] ?? "").length };
}
function compare(a: DatalogValue, b: DatalogValue): number | undefined {
  if (numeric(a) && numeric(b)) {
    const x = rational(a), y = rational(b);
    const l = x.unscaled * 10n ** BigInt(y.scale), r = y.unscaled * 10n ** BigInt(x.scale);
    return l < r ? -1 : l > r ? 1 : 0;
  }
  if (a.type !== b.type) return undefined;
  const x = Array.from(a.value, (c) => c.codePointAt(0)!), y = Array.from(b.value, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length - y.length < 0 ? -1 : x.length > y.length ? 1 : 0;
}
function unify(term: Term, value: Bound, binding: Map<string, Bound>): boolean {
  if (term.kind === "wildcard") return true;
  if (term.kind === "constant") return same(term.value, value);
  const prior = binding.get(term.name);
  if (prior) return same(prior, value);
  binding.set(term.name, value);
  return true;
}
function holds(c: BuiltinClause, binding: ReadonlyMap<string, Bound>): boolean {
  const l = resolveTerm(c.left, binding), r = resolveTerm(c.right, binding);
  if (l === undefined || r === undefined) return false;
  switch (c.name) {
    case "=": case "eq": return numeric(l) && numeric(r) ? compare(l, r) === 0 : same(l, r);
    case "contains": return l.type === "string" && r.type === "string" && l.value.includes(r.value);
    case "startsWith": return l.type === "string" && r.type === "string" && l.value.startsWith(r.value);
    case "endsWith": return l.type === "string" && r.type === "string" && l.value.endsWith(r.value);
  }
  const order = compare(l, r);
  if (order === undefined) return false;
  switch (c.name) {
    case "<": case "lt": case "before": return order < 0;
    case "<=": case "lte": return order <= 0;
    case ">": case "gt": case "after": return order > 0;
    case ">=": case "gte": return order >= 0;
  }
}
function evaluate(query: DatalogQuery, relations: ReadonlyMap<string, Relation>): Row[] {
  let bindings = [new Map<string, Bound>()];
  for (const clause of query.facts) {
    const r = relations.get(clause.predicate) ?? { all: [], byEntity: new Map(), byValue: new Map() };
    const next: Map<string, Bound>[] = [];
    for (const binding of bindings) {
      const entity = resolveTerm(clause.entity, binding), value = resolveTerm(clause.value, binding);
      let candidates = r.all;
      if (entity !== undefined) candidates = entity.type === "string" ? (r.byEntity.get(entity.value) ?? []) : [];
      if (value !== undefined) {
        const byValue = r.byValue.get(valueKey(value)) ?? [];
        if (entity === undefined || byValue.length < candidates.length) candidates = byValue;
      }
      for (const t of candidates) {
        const b = new Map(binding);
        if (unify(clause.entity, { type: "string", value: t.entity, fact: { type: "reference", value: t.entity } }, b) && unify(clause.value, { ...t.value, fact: t.fact }, b)) next.push(b);
      }
    }
    bindings = next;
    if (bindings.length > 200_000) throw new Error("the evaluation would hold more than 200,000 bindings");
  }
  // A row holds each variable's fact value: an entity as a reference, a value as its fact holds it.
  return bindings.filter((b) => query.constraints.every((c) => holds(c, b))).map((b) => Object.fromEntries([...b].map(([name, v]) => [name, v.fact])) as Row);
}

// ---------------------------------------------------------------------------------------------
// the candidate queries

type Candidate = { id: string; kind: string; query: string; expected: Row[] };

/** mulberry32, so the pool is the same on every run over the same corpus. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const lit = (v: DatalogValue) => (v.type === "string" ? JSON.stringify(v.value) : v.value);
const str = (s: string) => JSON.stringify(s);

function candidates(relations: ReadonlyMap<string, Relation>): Candidate[] {
  const random = rng(0x0ce9);
  const rel = (field: string) => {
    const r = relations.get(field);
    if (!r) throw new Error(`the corpus has no ${field}`);
    return r;
  };
  const pickN = <T>(items: readonly T[], n: number): T[] => {
    const copy = [...items], out: T[] = [];
    while (out.length < n && copy.length > 0) out.push(copy.splice(Math.floor(random() * copy.length), 1)[0]!);
    return out;
  };
  /** Distinct values of a field held by `lo` to `hi` tuples. */
  const valuesWith = (field: string, lo: number, hi: number) => [...rel(field).byValue.values()].filter((ts) => ts.length >= lo && ts.length <= hi).map((ts) => ts[0]!.value);
  const named = (entity: string) => rel("onepiece:name").byEntity.get(entity)?.[0]?.value.value;
  const ofKind = (kind: string) => (rel("onepiece:kind").byValue.get(valueKey({ type: "string", value: `onepiece:kind:${kind}` })) ?? []).map((t) => t.entity);

  const out: Candidate[] = [];
  const add = (kind: string, query: string) => {
    const parsed = parseDatalogQuery(query);
    if (!parsed.ok) throw new Error(`${kind}: ${query}: ${parsed.error.message}`);
    const expected = evaluate(parsed.value, relations);
    if (expected.length > MAX_ROWS) return;
    out.push({ id: `${kind}-${out.filter((c) => c.kind === kind).length + 1}`, kind, query, expected });
  };

  // Point lookups: every field, entity bound.
  for (const [field, r] of relations) {
    const n = field.startsWith("wiki:") ? 60 : 15;
    for (const entity of pickN([...r.byEntity.keys()], n)) add("entity", `${field}(${str(entity)}, V)`);
  }
  // Existence checks: entity and value bound.
  for (const field of ["wiki:page:title", "wiki:page:category", "wiki:page:link", "wiki:page:text_bytes", "onepiece:member_of", "onepiece:alias"]) {
    for (const t of pickN(rel(field).all, 15)) add("exists", `${field}(${str(t.entity)}, ${lit(t.value)})`);
  }
  // Value lookups.
  for (const v of pickN(valuesWith("wiki:page:title", 1, 5), 150)) add("title", `wiki:page:title(P, ${lit(v)})`);
  for (const v of pickN(valuesWith("wiki:page:category", 1, 500), 120)) add("category", `wiki:page:category(P, ${lit(v)})`);
  for (const v of pickN(valuesWith("wiki:page:link", 1, 500), 120)) add("backlinks", `wiki:page:link(P, ${lit(v)})`);
  for (const v of pickN(valuesWith("wiki:page:text_bytes", 1, 500), 40)) add("bytes", `wiki:page:text_bytes(P, ${lit(v)})`);

  // Joins over the wiki.
  const titled = (entity: string) => rel("wiki:page:title").byEntity.get(entity)?.[0]?.value.value;
  const linking = pickN([...rel("wiki:page:link").byEntity.keys()].filter((e) => titled(e) !== undefined), 200);
  for (const e of linking.slice(0, 80)) add("links-resolved", `wiki:page:title(E, ${str(titled(e)!)}), wiki:page:link(E, L), wiki:page:title(P, L)`);
  for (const e of linking.slice(80, 160)) {
    // A category one of the linked pages is in, so the answer is not always empty.
    const targets = (rel("wiki:page:link").byEntity.get(e) ?? []).flatMap((t) => rel("wiki:page:title").byValue.get(valueKey(t.value)) ?? []);
    const category = pickN(targets.flatMap((t) => rel("wiki:page:category").byEntity.get(t.entity) ?? []), 1)[0];
    if (category) add("links-in-category", `wiki:page:title(E, ${str(titled(e)!)}), wiki:page:link(E, L), wiki:page:title(P, L), wiki:page:category(P, ${lit(category.value)})`);
  }
  for (const e of linking.slice(160, 200)) add("two-hop", `wiki:page:title(E, ${str(titled(e)!)}), wiki:page:link(E, L1), wiki:page:title(P1, L1), wiki:page:link(P1, L2)`);
  for (const v of pickN(valuesWith("wiki:page:category", 2, 200), 60)) add("category-titles", `wiki:page:category(P, ${lit(v)}), wiki:page:title(P, T)`);
  for (const v of pickN(valuesWith("wiki:page:category", 10, 500), 40)) {
    const sizes = (rel("wiki:page:category").byValue.get(valueKey(v)) ?? []).flatMap((t) => rel("wiki:page:text_bytes").byEntity.get(t.entity) ?? []).map((t) => Number(t.value.value)).sort((a, b) => a - b);
    add("range", `wiki:page:category(P, ${lit(v)}), wiki:page:text_bytes(P, B), B > ${sizes[Math.floor(sizes.length / 2)] ?? 0}`);
  }

  // The semantic overlay: crews, captains, ships, affiliations, and back to the wiki pages.
  const crews = ofKind("crew").filter((c) => named(c) !== undefined);
  const members = (crew: string) => (rel("onepiece:member_of").byValue.get(valueKey({ type: "string", value: crew })) ?? []).length;
  for (const crew of crews.filter((c) => members(c) > 0)) add("crew-members", `onepiece:name(C, ${str(named(crew)!)}), onepiece:member_of(M, C), onepiece:name(M, N)`);
  for (const t of pickN(rel("onepiece:captain").all.filter((t) => named(t.entity) !== undefined), 60)) add("crew-captain", `onepiece:name(C, ${str(named(t.entity)!)}), onepiece:captain(C, P), onepiece:name(P, N)`);
  for (const t of rel("onepiece:ship").all.filter((t) => named(t.entity) !== undefined)) add("crew-ship", `onepiece:name(C, ${str(named(t.entity)!)}), onepiece:ship(C, S), onepiece:name(S, N)`);
  const characters = ofKind("character").filter((c) => named(c) !== undefined && rel("onepiece:source_page").byEntity.has(c));
  for (const c of pickN(characters, 80)) add("character-categories", `onepiece:name(X, ${str(named(c)!)}), onepiece:source_page(X, P), wiki:page:category(P, C)`);
  const affiliated = [...rel("onepiece:affiliation").byValue.values()].filter((ts) => ts.length <= 300 && named(ts[0]!.value.value) !== undefined).map((ts) => ts[0]!.value.value);
  for (const org of pickN(affiliated, 40)) add("affiliates", `onepiece:name(A, ${str(named(org)!)}), onepiece:affiliation(X, A), onepiece:name(X, N)`);
  for (const t of pickN(rel("onepiece:alias").all, 20)) add("alias-prefix", `onepiece:alias(X, A), startsWith(A, ${str(t.value.value.slice(0, 4))})`);

  // Heavy: thousands of rows from one value.
  for (const v of pickN(valuesWith("wiki:page:category", 1_000, MAX_ROWS), 10)) add("heavy", `wiki:page:category(P, ${lit(v)})`);
  for (const v of pickN(valuesWith("wiki:page:link", 1_000, MAX_ROWS), 10)) add("heavy", `wiki:page:link(P, ${lit(v)})`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// verify

type Outcome = {
  id: string; kind: string; query: string; expectedRows: number; status: number; rows: number | null; match: boolean; ms: number;
  error?: string; missing?: number; extra?: number;
  metrics?: { tuplesRead: number; scans: number; segmentsTouched: number; blocksRead: number; r2Gets: number; edgeHits: number; cacheHits: number; evaluationMs: number; totalMs: number };
};

async function verify(): Promise<void> {
  const graph = option("graph");
  const poolName = option("pool", "onepiece-v1");
  const concurrency = Number(option("concurrency", "16"));
  await checkCorpus();
  const relations = await evaluation();
  const all = candidates(relations);
  const byKind = new Map<string, number>();
  for (const c of all) byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + 1);
  console.log(`${all.length} candidate queries: ${[...byKind].map(([k, n]) => `${k} ${n}`).join(", ")}`);

  const headers = { ...accessHeaders(), "content-type": "application/json" };
  const outcomes: Outcome[] = [];
  let next = 0;
  const worker = async () => {
    while (next < all.length) {
      const c = all[next++]!;
      const t0 = Date.now();
      const response = await fetch(`${API_ORIGIN}/v1/graphs/${graph}/query`, { method: "POST", headers, body: JSON.stringify({ query: c.query }) }).catch((error: unknown) => error as Error);
      const ms = Date.now() - t0;
      const base = { id: c.id, kind: c.kind, query: c.query, expectedRows: c.expected.length, ms };
      if (response instanceof Error || !response.ok) {
        const status = response instanceof Error ? 0 : response.status;
        const text = response instanceof Error ? String(response) : await response.text();
        outcomes.push({ ...base, status, rows: null, match: false, error: text.slice(0, 300) });
        continue;
      }
      const answer = (await response.json()) as { rows: Row[]; metrics: { evaluationMs: number; totalMs: number; source: Outcome["metrics"] } };
      const got = canonicalRows(answer.rows), want = canonicalRows(c.expected);
      const match = got.length === want.length && got.every((row, i) => row === want[i]);
      const outcome: Outcome = { ...base, status: 200, rows: answer.rows.length, match };
      if (!match) {
        // How the bags differ, as counts only: rows are not saved.
        const count = (rows: string[]) => rows.reduce((m, r) => m.set(r, (m.get(r) ?? 0) + 1), new Map<string, number>());
        const g = count(got), w = count(want);
        outcome.missing = [...w].reduce((n, [r, k]) => n + Math.max(0, k - (g.get(r) ?? 0)), 0);
        outcome.extra = [...g].reduce((n, [r, k]) => n + Math.max(0, k - (w.get(r) ?? 0)), 0);
      }
      const m = answer.metrics.source;
      if (m) outcome.metrics = { tuplesRead: m.tuplesRead, scans: m.scans, segmentsTouched: m.segmentsTouched, blocksRead: m.blocksRead, r2Gets: m.r2Gets, edgeHits: m.edgeHits, cacheHits: m.cacheHits, evaluationMs: answer.metrics.evaluationMs, totalMs: answer.metrics.totalMs };
      outcomes.push(outcome);
    }
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: concurrency }, worker));
  const wallMs = Date.now() - started;

  const summary: Record<string, { n: number; matched: number; wrong: number; errors: Record<string, number>; p50: number; p99: number; max: number; rowsPerQuery: number; tuplesPerQuery: number }> = {};
  for (const kind of [...byKind.keys()]) {
    const of = outcomes.filter((o) => o.kind === kind);
    const ms = of.filter((o) => o.status === 200).map((o) => o.ms).sort((a, b) => a - b);
    const q = (p: number) => ms[Math.min(ms.length - 1, Math.max(0, Math.ceil(p * ms.length) - 1))] ?? 0;
    const errors: Record<string, number> = {};
    for (const o of of) if (o.status !== 200) errors[String(o.status)] = (errors[String(o.status)] ?? 0) + 1;
    const ok = of.filter((o) => o.status === 200);
    summary[kind] = {
      n: of.length, matched: of.filter((o) => o.match).length, wrong: ok.filter((o) => !o.match).length, errors, p50: q(0.5), p99: q(0.99), max: ms.at(-1) ?? 0,
      rowsPerQuery: ok.reduce((n, o) => n + (o.rows ?? 0), 0) / Math.max(1, ok.length),
      tuplesPerQuery: ok.reduce((n, o) => n + (o.metrics?.tuplesRead ?? 0), 0) / Math.max(1, ok.length),
    };
  }
  // In candidate order, not the order answers came back in, so verifying again writes the same pool.
  const matchedIds = new Set(outcomes.filter((o) => o.match).map((o) => o.id));
  const pool: QueryPool = {
    name: poolName, corpus: CORPUS_ID,
    queries: all.filter((c) => matchedIds.has(c.id)).map((c): PoolQuery => ({ id: c.id, kind: c.kind, query: c.query, rows: c.expected.length, digest: rowsDigest(c.expected) })),
  };
  const run = `${stamp()}-onepiece-verify`;
  save(join(RESULTS_DIR, `${run}.json`), {
    schemaVersion: 1, generatedAt: new Date().toISOString(), run, ...provenance(), environment: ENVIRONMENT, versions: await versions(),
    graph, corpus: { id: CORPUS_ID, base: BASE, overlay: OVERLAY, baseSource: BASE_SOURCE }, concurrency, wallMs,
    notes: [
      "Expected answers come from a nested-loop evaluation over every corpus fact held in memory on this machine, one tuple per (source, entity, field, value).",
      "Each query ran once from this machine over HTTPS through Access; latency includes that path. Rows compare as whole bags; only counts are saved.",
    ],
    summary, outcomes,
  });
  save(join(import.meta.dirname, "onepiece", `${poolName}.json`), pool);
  const upload = await fetch(`${BENCH_ORIGIN}/pools/${poolName}`, { method: "PUT", headers, body: JSON.stringify(pool) });
  if (!upload.ok) throw new Error(`uploading the pool: HTTP ${upload.status} ${await upload.text()}`);
  for (const [kind, s] of Object.entries(summary)) {
    console.log(`  ${kind.padEnd(22)} n ${String(s.n).padStart(4)}  matched ${String(s.matched).padStart(4)}  wrong ${s.wrong}  errors ${JSON.stringify(s.errors)}  p50 ${s.p50} ms  p99 ${s.p99} ms  rows/q ${s.rowsPerQuery.toFixed(1)}  tuples/q ${s.tuplesPerQuery.toFixed(0)}`);
  }
  console.log(`${matchedIds.size} of ${all.length} answered right in ${(wallMs / 1_000).toFixed(1)} s; pool ${poolName} uploaded with ${pool.queries.length} queries`);
  for (const o of outcomes.filter((o) => !o.match).slice(0, 15)) console.log(`  ✗ ${o.id} ${o.status} rows ${o.rows} expected ${o.expectedRows}${o.missing !== undefined ? ` missing ${o.missing} extra ${o.extra}` : ""} ${o.error ?? ""}  ${o.query.slice(0, 120)}`);
}

/** The candidate queries and their expected answers, without sending anything. */
async function plan(): Promise<void> {
  await checkCorpus();
  const all = candidates(await evaluation());
  const kinds = [...new Set(all.map((c) => c.kind))];
  for (const kind of kinds) {
    const of = all.filter((c) => c.kind === kind), rows = of.map((c) => c.expected.length).sort((a, b) => a - b);
    console.log(`  ${kind.padEnd(22)} ${String(of.length).padStart(4)} queries  rows min ${rows[0]} median ${rows[Math.floor(rows.length / 2)]} max ${rows.at(-1)}  e.g. ${of[0]!.query.slice(0, 110)}`);
  }
  console.log(`${all.length} candidates`);
}

/**
 * A saved pool's expected answers again, from the corpus alone: for when the rows' encoding changes.
 * It sends nothing; the next verify against an instance checks them and uploads the pool.
 */
async function digests(): Promise<void> {
  const poolName = option("pool", "onepiece-v1");
  const path = join(import.meta.dirname, "onepiece", `${poolName}.json`);
  const pool = JSON.parse(readFileSync(path, "utf8")) as QueryPool;
  await checkCorpus();
  if (pool.corpus !== CORPUS_ID) throw new Error(`${poolName} is of corpus ${pool.corpus}, not ${CORPUS_ID}`);
  const byId = new Map(candidates(await evaluation()).map((c) => [c.id, c]));
  let changed = 0;
  const queries = pool.queries.map((q): PoolQuery => {
    const c = byId.get(q.id);
    if (c === undefined || c.query !== q.query) throw new Error(`${q.id} is not the query the candidates make: the pool is of other code`);
    if (c.expected.length !== q.rows) throw new Error(`${q.id}: ${c.expected.length} rows, the pool says ${q.rows}`);
    const digest = rowsDigest(c.expected);
    if (digest !== q.digest) changed++;
    return { ...q, digest };
  });
  save(path, { ...pool, queries });
  console.log(`${poolName}: ${queries.length} queries, the same rows; ${changed} digests changed. Upload it with verify.`);
}

if (command === "load") await load();
else if (command === "verify") await verify();
else if (command === "plan") await plan();
else if (command === "digests") await digests();
else throw new Error("usage: bench/onepiece.ts load|verify|plan|digests --graph <id>");
