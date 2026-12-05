// Queries on the index, checked against an oracle: the same Datalog engine over every write held in
// memory (ActiveFacts), resolved by key order. Writes go through the real path (partitions, index
// shards, the root's manifest, R2 segments), so what is tested is the index and how queries read it.
import { describe, expect, it } from "vitest";
import { parseDatalogQuery } from "../../src/datalog/parser.js";
import { evaluateDatalog } from "../../src/datalog/evaluator.js";
import type { FactValue } from "../../src/domain/fact-value.js";
import { clearQueryCache, GraphError, query, queryMany, status, transact, type TransactReceipt } from "../../src/storage/operations.js";
import { backgroundSettled } from "../../src/storage/environment.js";
import { forgetManifest, primeManifest, readManifest, type Manifest } from "../../src/storage/manifest.js";
import { decodeToken } from "../../src/storage/keys.js";
import { compareFacts, resolveActive, type IndexedFact } from "../../src/storage/facts.js";
import { ActiveFacts } from "./support/active-facts.js";
import { epochOf } from "../../src/storage/keys.js";
import { aveEntriesOf, avePrefix, blockMayHold, blocksFor, eavPrefix, encodeSegment, entriesUnder, readEavFacts, type SegmentHeader, type SegmentRef } from "../../src/storage/segment.js";
import { factValueToDatalogValues } from "../../src/datalog/value.js";
import { fromWire } from "../../src/storage/facts.js";
import { freshGraph as makeGraph, getTestEnv } from "./support/graphs.js";

const testEnv = getTestEnv();
const freshGraph = (partitions: number, shards = 1) => makeGraph("q", partitions, shards);

type Draft = { source: string; entity: string; field: string; value: FactValue; retraction: boolean };

async function write(graph: string, facts: Draft[], readToken?: string): Promise<TransactReceipt> {
  const body = { facts, ...(readToken ? { readToken } : {}) };
  return transact(testEnv, graph, body);
}

async function waitForWatermark(graph: string, epoch: number, timeoutMs = 20_000) {
  const started = Date.now();
  for (;;) {
    const s = await status(testEnv, graph);
    if (s.root.watermark >= epoch) return s;
    if (Date.now() - started > timeoutMs) throw new Error(`watermark ${s.root.watermark} did not reach ${epoch}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Rows as a sorted bag, so answers compare whatever order the engine produced them in. */
const bag = (rows: readonly Readonly<Record<string, unknown>>[]) => rows.map((r) => JSON.stringify(Object.entries(r).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

async function oracle(writes: readonly IndexedFact[], source: string) {
  const parsed = parseDatalogQuery(source);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const rows: Record<string, unknown>[] = [];
  for await (const b of evaluateDatalog(parsed.value, new ActiveFacts(resolveActive(writes)))) rows.push(Object.fromEntries([...b].map(([k, v]) => [k, v.fact])));
  return rows;
}

function indexed(receipt: TransactReceipt, facts: readonly Draft[]): IndexedFact[] {
  return facts.map((f, index) => ({ ...receipt.key, index, ...f }));
}

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("segments", () => {
  const fact = (entity: string, value: FactValue, ts = 1): IndexedFact => ({
    ts, partition: 0, offset: 0, index: 0, source: "s:1", entity, field: "f:1", value, retraction: false,
  });

  it("find a prefix in blocks whose bounds were truncated", () => {
    const long = `e:${"x".repeat(300)}`;
    const block = { lo: eavPrefix("f:1", long).slice(0, 120), hi: `${eavPrefix("f:1", long).slice(0, 120)}\uffff` };
    expect(blockMayHold(block, eavPrefix("f:1", long))).toBe(true);
    expect(blockMayHold(block, eavPrefix("f:1", "e:a"))).toBe(false);
    expect(blockMayHold(block, eavPrefix("f:1"))).toBe(true);
    expect(blockMayHold({ lo: "f:1\u0000e:b", hi: "f:1\u0000e:c" }, eavPrefix("f:1", "e:a"))).toBe(false);
    expect(blockMayHold({ lo: "f:1\u0000e:b", hi: "f:1\u0000e:c" }, eavPrefix("f:1", "e:d"))).toBe(false);
  });

  it("round-trip through R2, multi-byte text included", async () => {
    const facts = Array.from({ length: 700 }, (_, i) => fact(`e:${i}`, { type: "text", value: `værdi ${i} ✓` }, i));
    const { bytes, ref } = encodeSegment(facts, 10);
    const name = `test/segments/${Date.now()}.seg`;
    await testEnv.INDEX.put(name, bytes);
    const back = await readEavFacts(testEnv.INDEX, { name, ...ref } satisfies SegmentRef);
    expect(back.sort(compareFacts)).toEqual(facts);
    expect(ref.facts).toBe(700);
  });
});

describe("queries on the index", () => {
  it("answer like the oracle across flushes, compaction, retractions, lists and numbers", { timeout: 90_000 }, async () => {
    const graph = await freshGraph(4, 2);
    const random = rng(7);
    const fields = ["app:task:status", "app:task:owner", "app:task:tags", "app:task:points", "app:task:blocked-by", "app:task:cost"];
    const entities = Array.from({ length: 30 }, (_, i) => `app:task:${i}`);
    const statuses = ["open", "done", "blocked"];
    const valueFor = (field: string): FactValue => {
      switch (field) {
        case "app:task:status": return { type: "text", value: statuses[Math.floor(random() * 3)] ?? "open" };
        case "app:task:owner": return { type: "reference", value: `app:person:${Math.floor(random() * 4)}` };
        case "app:task:tags": return { type: "list", value: [{ type: "text", value: `t${Math.floor(random() * 3)}` }, { type: "text", value: `t${Math.floor(random() * 3)}` }] };
        case "app:task:points": return { type: "number", value: String(Math.floor(random() * 5)) };
        // Decimals of a few digits, integers among them, so the decimal 2 and the integer 2 both occur.
        // Integers, decimals, and text with the same characters as either: each matches as its own kind.
        case "app:task:cost": {
          const pick = random();
          if (pick < 0.3) return { type: "number", value: String(Math.floor(random() * 3)) };
          if (pick < 0.4) return { type: "text", value: String(Math.floor(random() * 6) / 2) };
          return { type: "decimal", value: String(Math.floor(random() * 12) / 4) };
        }
        default: return { type: "reference", value: entities[Math.floor(random() * entities.length)] ?? "app:task:0" };
      }
    };
    const all: IndexedFact[] = [];
    const active: Draft[] = [];
    let token: string | undefined;
    let last = 0;
    // Twelve rounds a little over a flush apart: each leaves a small segment per bucket it touched,
    // enough for compaction to run (COMPACT_AT = 8).
    for (let round = 0; round < 12; round++) {
      const batch: Draft[] = [];
      for (let i = 0; i < 6; i++) {
        if (active.length > 0 && random() < 0.3) {
          const victim = active.splice(Math.floor(random() * active.length), 1)[0];
          if (victim !== undefined) batch.push({ ...victim, retraction: true });
        } else {
          const field = fields[Math.floor(random() * fields.length)] ?? "app:task:status";
          const entity = entities[Math.floor(random() * entities.length)] ?? "app:task:0";
          const f: Draft = { source: `agent:${Math.floor(random() * 2)}`, entity, field, value: valueFor(field), retraction: false };
          batch.push(f);
          active.push(f);
        }
      }
      if (random() < 0.2) batch.push({ source: "agent:0", entity: "app:task:999", field: "app:task:status", value: { type: "text", value: "never" }, retraction: true });
      const receipt = await write(graph, batch, token);
      token = receipt.readToken;
      all.push(...indexed(receipt, batch));
      last = Math.max(last, epochOf(receipt.key.ts));
      await new Promise((resolve) => setTimeout(resolve, 1_100));
    }
    const s = await waitForWatermark(graph, last);
    let compacted = 0;
    const compactDeadline = Date.now() + 15_000;
    while (Date.now() < compactDeadline) {
      compacted = (await status(testEnv, graph)).shards.reduce((n, sh) => n + sh.compactions.runs, 0);
      if (compacted > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(compacted).toBeGreaterThan(0);
    expect(s.root.indexed.facts).toBe(all.length);

    const queries = [
      `'app:task:status'(T, "open")`,
      `'app:task:status'(T, S)`,
      `'app:task:status'("app:task:3", S)`,
      `'app:task:owner'(T, P)`,
      `'app:task:tags'(T, "t1")`,
      `'app:task:tags'(T, X)`,
      `'app:task:points'(T, 3)`,
      `'app:task:points'(T, N), N >= 2`,
      `'app:task:blocked-by'(T, B), 'app:task:status'(B, "open")`,
      `'app:task:status'(T, "done"), 'app:task:owner'(T, P)`,
      `'app:task:owner'(T, P), 'app:task:tags'(T, "t0"), 'app:task:points'(T, N)`,
      `'app:task:status'("app:task:999", S)`,
      `'app:task:cost'(T, 2.5)`,
      `'app:task:cost'(T, "2.5")`,
      `'app:task:cost'(T, "2")`,
      `'app:task:cost'(T, 2)`,
      `'app:task:cost'(T, C), C = 2`,
      `'app:task:cost'(T, C), C > 1.25, C < 2.75`,
    ];
    for (const q of queries) {
      const answer = await query(testEnv, graph, { query: q });
      expect(bag(answer.rows), q).toEqual(bag(await oracle(all, q)));
    }
  });

  it("add the caller's writes above the watermark, and agree with the oracle on them", { timeout: 60_000 }, async () => {
    const graph = await freshGraph(4);
    const seed: Draft[] = Array.from({ length: 20 }, (_, i) => ({ source: "agent:0", entity: `app:task:${i}`, field: "app:task:status", value: { type: "text", value: "open" }, retraction: false }));
    const first = await write(graph, seed);
    await waitForWatermark(graph, epochOf(first.key.ts));
    await new Promise((resolve) => setTimeout(resolve, 600));
    // Now, above the watermark: close five tasks and open one more, in one session.
    const change: Draft[] = [
      ...seed.slice(0, 5).map((f) => ({ ...f, retraction: true })),
      ...seed.slice(0, 5).map((f): Draft => ({ ...f, value: { type: "text", value: "done" } })),
      { source: "agent:0", entity: "app:task:20", field: "app:task:status", value: { type: "text", value: "open" }, retraction: false },
    ];
    const second = await write(graph, change, first.readToken);
    const writes = [...indexed(first, seed), ...indexed(second, change)];
    for (const q of [`'app:task:status'(T, "open")`, `'app:task:status'(T, "done")`, `'app:task:status'("app:task:2", S)`, `'app:task:status'(T, S)`]) {
      const own = await query(testEnv, graph, { query: q, readToken: second.readToken });
      expect(own.watermark).toBeLessThan(epochOf(second.key.ts));
      expect(bag(own.rows), q).toEqual(bag(await oracle(writes, q)));
    }
    // Without the token the answer is the snapshot at the watermark: the seed alone.
    const stale = await query(testEnv, graph, { query: `'app:task:status'(T, "open")` });
    expect(stale.rows).toHaveLength(20);
  });

  it("read only the blocks a lookup needs", { timeout: 60_000 }, async () => {
    const graph = await freshGraph(2);
    const facts: Draft[] = Array.from({ length: 1_000 }, (_, i) => ({
      source: "agent:0", entity: `app:task:${String(i).padStart(4, "0")}`, field: "app:task:status", value: { type: "text", value: i % 10 === 0 ? "open" : "done" }, retraction: false,
    }));
    const receipt = await write(graph, facts);
    await waitForWatermark(graph, epochOf(receipt.key.ts));
    await new Promise((resolve) => setTimeout(resolve, 600));
    const point = await query(testEnv, graph, { query: `'app:task:status'("app:task:0501", S)` });
    expect(point.rows).toEqual([{ S: { type: "text", value: "done" } }]);
    expect(point.metrics.source?.tuplesRead).toBeLessThanOrEqual(2 * 256); // one block, two if the entity straddles them
    const byValue = await query(testEnv, graph, { query: `'app:task:status'(T, "open")` });
    expect(byValue.rows).toHaveLength(100);
    expect(byValue.metrics.source?.tuplesRead).toBeLessThanOrEqual(2 * 256);
    const scan = await query(testEnv, graph, { query: `'app:task:status'(T, S)` });
    expect(scan.rows).toHaveLength(1_000);
    expect(scan.metrics.source?.tuplesRead).toBe(1_000);
  });

  it("refuse a query that reads more than the tuple budget", { timeout: 60_000 }, async () => {
    const graph = await freshGraph(4);
    let last = 0;
    for (let round = 0; round < 51; round++) {
      const facts: Draft[] = Array.from({ length: 1_000 }, (_, i) => ({
        source: "agent:0", entity: `app:e:${round}:${i}`, field: "app:task:status", value: { type: "text", value: "x" }, retraction: false,
      }));
      last = Math.max(last, epochOf((await write(graph, facts)).key.ts));
    }
    await waitForWatermark(graph, last, 40_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await expect(query(testEnv, graph, { query: `'app:task:status'(T, S)` })).rejects.toSatisfy((e) => e instanceof GraphError && e.status === 413);
  });
});

describe("finding a prefix by binary search", () => {
  // A segment of several blocks, with entities long enough that block bounds are truncated, and
  // both string and integer values: every prefix's entries must match a filter over every entry.
  const long = "e:" + "x".repeat(150);
  const facts: IndexedFact[] = [];
  let offset = 0;
  for (let e = 0; e < 90; e++) {
    const entity = e % 9 === 0 ? `${long}${e}` : `e:${String(e).padStart(3, "0")}`;
    for (let k = 0; k < 7; k++) {
      const value: FactValue = k % 2 === 0 ? { type: "number", value: String((e * 7 + k) % 13) } : { type: "text", value: `v:${(e + k) % 11}` };
      facts.push({ ts: 1_000 + offset, partition: 0, offset: offset++, index: 0, source: `s:${k % 3}`, entity, field: k < 5 ? "f:a" : "f:b", value, retraction: false });
    }
  }
  const { bytes } = encodeSegment(facts, 99);
  // Lengths count bytes, and bounds may hold U+FFFF (three bytes): decode from the bytes.
  const headerLength = Number(new TextDecoder().decode(bytes.subarray(0, 10)));
  const header: SegmentHeader = JSON.parse(new TextDecoder().decode(bytes.subarray(10, 10 + headerLength)));
  const body = bytes.subarray(10 + headerLength);
  const blockOf = (b: SegmentHeader["eav"][number]): unknown[] => JSON.parse(new TextDecoder().decode(body.subarray(b.offset, b.offset + b.length)));
  const found = (section: "eav" | "ave", prefix: string) => blocksFor(header[section], prefix).flatMap((b) => entriesUnder(section, blockOf(b), prefix));

  it("reads several blocks with truncated bounds", () => {
    expect(header.eav.length).toBeGreaterThan(2);
    expect(header.eav.some((b) => b.hi.endsWith("\uffff"))).toBe(true);
  });

  it("finds exactly the EAV entries of an entity, or of a field", () => {
    const entities = [...new Set(facts.map((f) => f.entity))];
    for (const field of ["f:a", "f:b", "f:c"]) {
      for (const entity of [...entities, "e:000", "e:9999", "e:", long]) {
        const want = facts.filter((f) => f.field === field && f.entity === entity).length;
        expect(found("eav", eavPrefix(field, entity)).length, `${field} ${entity.slice(0, 12)}`).toBe(want);
        for (const w of found("eav", eavPrefix(field, entity))) expect(fromWire(w).entity).toBe(entity);
      }
      expect(found("eav", eavPrefix(field)).length).toBe(facts.filter((f) => f.field === field).length);
    }
  });

  it("finds exactly the AVE entries of a value, string or integer", () => {
    for (const field of ["f:a", "f:b"]) {
      const entries = facts.filter((f) => f.field === field).flatMap(aveEntriesOf);
      const values = [...new Map(facts.flatMap((f) => factValueToDatalogValues(f.value)).map((v) => [`${v.type}:${v.value}`, v])).values()];
      for (const dv of [...values, { type: "integer" as const, value: "99" }, { type: "string" as const, value: "v:" }]) {
        const want = entries.filter((e) => e.dv.type === dv.type && e.dv.value === dv.value).length;
        expect(found("ave", avePrefix(field, dv)).length, `${field} ${dv.type}:${dv.value}`).toBe(want);
      }
    }
  });
});

describe("manifest and immutable watermark query caches", () => {
  it("caches immutable watermark queries in isolate and colo cache without leaking readTokens or hiding RYW", async () => {
    clearQueryCache();
    const graph = await freshGraph(1);
    const first = await write(graph, [
      { source: "test:source", entity: "e:1", field: "f:txt", value: { type: "text", value: "alpha" }, retraction: false },
      { source: "test:source", entity: "e:1", field: "f:num", value: { type: "number", value: "42" }, retraction: false },
      { source: "test:source", entity: "e:1", field: "f:bytes", value: { type: "bytes", value: [1, 2, 3] }, retraction: false },
    ]);
    await waitForWatermark(graph, epochOf(first.key.ts));

    const cachedEnv = { ...testEnv, CACHE_ORIGIN: "https://cache-test.example.test" };
    const q = `'f:txt'(E, T), 'f:num'(E, N), 'f:bytes'(E, B)`;

    // 1. Cold query evaluates segments and fills both isolate + colo cache.
    const cold = await query(cachedEnv, graph, { query: q });
    expect(cold.rows).toHaveLength(1);
    expect(cold.metrics.source.scans).toBeGreaterThan(0);

    // 2. Repeat query at the same watermark hits the isolate cache with 0 scans & 0 R2 gets,
    //    and mints a distinct session readToken (never leaks caller 1's session to caller 2).
    const warm = await query(cachedEnv, graph, { query: q });
    expect(warm.rows).toEqual(cold.rows);
    expect(warm.metrics.source.scans).toBe(0);
    expect(warm.metrics.source.r2Gets).toBe(0);
    expect(warm.metrics.source.cacheHits).toBe(1);
    const s1 = decodeToken(cold.readToken, 1);
    const s2 = decodeToken(warm.readToken, 1);
    expect(s1.ok && s2.ok && s1.value.session !== s2.value.session).toBe(true);

    // 3. Clearing the isolate cache falls through to colo caches.default (filled after the cold
    //    answer) and preserves all typed FactValues.
    await backgroundSettled();
    clearQueryCache();
    const fromColo = await query(cachedEnv, graph, { query: q });
    expect(fromColo.rows).toEqual(cold.rows);
    expect(fromColo.metrics.source.scans).toBe(0);
    expect(fromColo.metrics.source.r2Gets).toBe(0);
    expect(fromColo.metrics.source.edgeHits).toBe(1);

    // 4. RYW bypasses the cache when the caller holds an unindexed write above watermark.
    const second = await write(graph, [
      { source: "test:source", entity: "e:2", field: "f:txt", value: { type: "text", value: "beta" }, retraction: false },
      { source: "test:source", entity: "e:2", field: "f:num", value: { type: "number", value: "99" }, retraction: false },
      { source: "test:source", entity: "e:2", field: "f:bytes", value: { type: "bytes", value: [4, 5] }, retraction: false },
    ], first.readToken);
    const ryw = await query(cachedEnv, graph, { query: q, readToken: second.readToken });
    expect(ryw.rows).toHaveLength(2);

    // 5. Once watermark advances, the new watermark key invalidates automatically. (A default
    //    read may answer from a manifest up to 1.5 s old: this one reads the newest.)
    await waitForWatermark(graph, epochOf(second.key.ts));
    await readManifest(cachedEnv, graph, true);
    const afterFlush = await query(cachedEnv, graph, { query: q, readToken: second.readToken });
    expect(afterFlush.rows).toHaveLength(2);
    expect(afterFlush.watermark).toBeGreaterThanOrEqual(epochOf(second.key.ts));
  });

  it("caches manifest.json in colo Cache API and bypasses it when fresh is true", async () => {
    const graph = await freshGraph(1);
    const first = await write(graph, [
      { source: "test:source", entity: "m:1", field: "f:m", value: { type: "text", value: "one" }, retraction: false },
    ]);
    await waitForWatermark(graph, epochOf(first.key.ts));

    let r2Gets = 0;
    const countingBucket = new Proxy(testEnv.INDEX, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (...args: Parameters<R2Bucket["get"]>) => {
            r2Gets++;
            return target.get(...args);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const envWithCache = { ...testEnv, INDEX: countingBucket, CACHE_ORIGIN: "https://manifest-cache.example.test" };

    // First fresh read fetches from R2 and populates caches.default after it answers.
    const m1 = await readManifest(envWithCache, graph, true);
    expect(m1?.watermark).toBeGreaterThanOrEqual(epochOf(first.key.ts));
    expect(r2Gets).toBe(1);
    await backgroundSettled();

    // Drop the isolate-cached manifest to simulate a cold isolate: colo Cache API serves it with 0 R2 gets.
    forgetManifest(graph);
    const m2 = await readManifest(envWithCache, graph, false);
    expect(m2?.watermark).toBe(m1?.watermark);
    expect(r2Gets).toBe(1);

    // fresh=true always bypasses colo cache and hits R2 directly.
    const m3 = await readManifest(envWithCache, graph, true);
    expect(m3?.watermark).toBe(m1?.watermark);
    expect(r2Gets).toBe(2);
  });

  describe("in an isolate", () => {
    type Read = Readonly<{ held?: boolean; answer?: Manifest }>;

    /**
     * An index bucket that counts its reads of `key`, answering the n-th as `script[n]` says: held
     * until `release()`, and with `answer` instead of what R2 holds.
     */
    function scriptedIndex(key: string, script: readonly Read[] = []) {
      let reads = 0;
      const held: (() => void)[] = [];
      const watchers: { n: number; resolve: () => void }[] = [];
      const bucket = new Proxy(testEnv.INDEX, {
        get(target, prop, receiver) {
          if (prop === "get") {
            return async (...args: Parameters<R2Bucket["get"]>) => {
              if (args[0] !== key) return target.get(...args);
              const read = script[reads++] ?? {};
              for (const watcher of watchers.filter((w) => reads >= w.n)) watcher.resolve();
              if (read.held === true) await new Promise<void>((resolve) => held.push(resolve));
              const answer = read.answer;
              return answer === undefined ? target.get(...args) : { json: async () => answer };
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return {
        env: { ...testEnv, INDEX: bucket, CACHE_ORIGIN: "" },
        reads: () => reads,
        /** Resolves once `n` reads have started. */
        started: (n: number) => (reads >= n ? Promise.resolve() : new Promise<void>((resolve) => watchers.push({ n, resolve }))),
        release: () => {
          for (const resolve of held.splice(0)) resolve();
        },
      };
    }

    async function indexedGraph(): Promise<Readonly<{ graph: string; manifest: Manifest }>> {
      const graph = await freshGraph(1);
      const first = await write(graph, [
        { source: "test:source", entity: "m:1", field: "f:m", value: { type: "text", value: "one" }, retraction: false },
      ]);
      await waitForWatermark(graph, epochOf(first.key.ts));
      const manifest = await readManifest(testEnv, graph, true);
      if (manifest === null) throw new Error("the graph has no manifest");
      return { graph, manifest };
    }

    const older = (manifest: Manifest): Manifest => ({ ...manifest, watermark: manifest.watermark - 1 });
    const key = (graph: string) => `graphs/${graph}/manifest.json`;

    it("read a manifest once for every concurrent reader", async () => {
      const { graph, manifest } = await indexedGraph();
      const index = scriptedIndex(key(graph), [{ held: true }]);
      forgetManifest(graph);
      const readers = Array.from({ length: 9 }, () => readManifest(index.env, graph, false));
      await index.started(1);
      index.release();
      for (const read of await Promise.all(readers)) expect(read?.watermark).toBe(manifest.watermark);
      expect(index.reads()).toBe(1);
    });

    it("answer with a manifest under 1.5 s old while they read a newer one, and wait for one older", async () => {
      const { graph, manifest } = await indexedGraph();
      const index = scriptedIndex(key(graph), [{ held: true }]);

      primeManifest(graph, older(manifest), 1_200);
      expect((await readManifest(index.env, graph, false))?.watermark).toBe(manifest.watermark - 1);
      await index.started(1);
      index.release();
      await backgroundSettled();
      expect((await readManifest(index.env, graph, false))?.watermark).toBe(manifest.watermark);
      expect(index.reads()).toBe(1);

      primeManifest(graph, older(manifest), 1_600);
      expect((await readManifest(index.env, graph, false))?.watermark).toBe(manifest.watermark);
      expect(index.reads()).toBe(2);
    });

    it("read R2 when fresh, never sharing a read that started before them", async () => {
      const { graph, manifest } = await indexedGraph();
      const index = scriptedIndex(key(graph), [{ held: true }]);
      forgetManifest(graph);
      const shared = readManifest(index.env, graph, false);
      await index.started(1);
      expect((await readManifest(index.env, graph, true))?.watermark).toBe(manifest.watermark);
      expect(index.reads()).toBe(2);
      index.release();
      expect((await shared)?.watermark).toBe(manifest.watermark);
    });

    it("keep the manifest of the latest read, whichever answers last", async () => {
      const { graph, manifest } = await indexedGraph();
      // The first read started before the graph's newest manifest and answers after a later read.
      const index = scriptedIndex(key(graph), [{ held: true, answer: older(manifest) }]);
      forgetManifest(graph);
      const slow = readManifest(index.env, graph, false);
      await index.started(1);
      expect((await readManifest(index.env, graph, true))?.watermark).toBe(manifest.watermark);
      index.release();
      expect((await slow)?.watermark).toBe(manifest.watermark);
      expect((await readManifest(index.env, graph, false))?.watermark).toBe(manifest.watermark);
      expect(index.reads()).toBe(2);
    });

    it("take a colo cache entry as old as the read that filled it", async () => {
      const { graph, manifest } = await indexedGraph();
      const origin = `https://manifest-age-${graph}.example.test`;
      const index = scriptedIndex(key(graph));
      const env = { ...index.env, CACHE_ORIGIN: origin };
      await caches.default.put(`${origin}/_manifests/${encodeURIComponent(graph)}`, new Response(JSON.stringify(older(manifest)), {
        headers: { "content-type": "application/json", "cache-control": "public, max-age=1", "x-poneglyph-read-at": String(Date.now() - 1_200) },
      }));
      forgetManifest(graph);
      // Nothing held: the colo's answers, already old enough for the next read to read a newer one.
      expect((await readManifest(env, graph, false))?.watermark).toBe(manifest.watermark - 1);
      expect(index.reads()).toBe(0);
      expect((await readManifest(env, graph, false))?.watermark).toBe(manifest.watermark - 1);
      await backgroundSettled();
      // The colo held nothing newer than the isolate, so R2 answered.
      expect(index.reads()).toBe(1);
      expect((await readManifest(env, graph, false))?.watermark).toBe(manifest.watermark);
    });

    it("serve colo-cached manifests under opt-in maxStalenessMs while refreshing R2 in the background", async () => {
      const { graph, manifest } = await indexedGraph();
      const origin = `https://manifest-swr-${graph}.example.test`;
      const index = scriptedIndex(key(graph), [{ held: true }]);
      const env = { ...index.env, CACHE_ORIGIN: origin };
      await caches.default.put(`${origin}/_manifests/${encodeURIComponent(graph)}`, new Response(JSON.stringify(older(manifest)), {
        headers: { "content-type": "application/json", "cache-control": "public, max-age=300", "x-poneglyph-read-at": String(Date.now() - 10_000) },
      }));
      forgetManifest(graph);

      // Opt-in maxStalenessMs serves the 10 s-old colo entry immediately without blocking on R2,
      // and schedules a background R2 refresh that overwrites the colo cache.
      expect((await readManifest(env, graph, false, 30_000))?.watermark).toBe(manifest.watermark - 1);
      await index.started(1);
      index.release();
      await backgroundSettled();
      expect(index.reads()).toBe(1);
      expect((await readManifest(env, graph, false, 30_000))?.watermark).toBe(manifest.watermark);

      // maxStalenessMs: 0 bypasses caches and reads R2 directly.
      expect((await readManifest(env, graph, false, 0))?.watermark).toBe(manifest.watermark);
      expect(index.reads()).toBe(2);
    });

    it("never weaken readToken monotonicity or own-writes when maxStalenessMs is set", async () => {
      const { graph, manifest } = await indexedGraph();
      primeManifest(graph, older(manifest), 5_000);
      const first = await query(testEnv, graph, { query: "f:m(E, V)", maxStalenessMs: 60_000 });
      expect(first.watermark).toBe(manifest.watermark - 1);

      // A newer readToken forces a fresh manifest read even with maxStalenessMs.
      const fresh = await query(testEnv, graph, { query: "f:m(E, V)", maxStalenessMs: 0 });
      expect(fresh.watermark).toBe(manifest.watermark);
      primeManifest(graph, older(manifest), 5_000);
      const monotonic = await query(testEnv, graph, { query: "f:m(E, V)", readToken: fresh.readToken, maxStalenessMs: 60_000 });
      expect(monotonic.watermark).toBe(manifest.watermark);

      // Unindexed writes in the same session remain visible immediately with maxStalenessMs.
      const receipt = await transact(testEnv, graph, {
        readToken: monotonic.readToken,
        facts: [{ source: "test:source", entity: "m:2", field: "f:m", value: { type: "text", value: "two" }, retraction: false }],
      });
      const ryw = await query(testEnv, graph, { query: "f:m(E, V)", readToken: receipt.readToken, maxStalenessMs: 60_000 });
      expect(ryw.rows.map((r) => r["E"])).toContainEqual({ type: "reference", value: "m:2" });
    });

    it("hit the trusted colo query cache across diverse value types and execute queryMany at one pinned watermark", async () => {
      const graph = await freshGraph(1);
      const origin = `https://qmany-${graph}.example.test`;
      const env = { ...testEnv, CACHE_ORIGIN: origin };
      const wrote = await transact(env, graph, {
        facts: [
          { source: "test:s", entity: "e:1", field: "f:name", value: { type: "text", value: "Luffy" }, retraction: false },
          { source: "test:s", entity: "e:1", field: "f:bounty", value: { type: "number", value: "3000000000" }, retraction: false },
          { source: "test:s", entity: "e:1", field: "f:active", value: { type: "boolean", value: true }, retraction: false },
          { source: "test:s", entity: "e:1", field: "f:meta", value: { type: "map", value: { a: { type: "null" }, b: { type: "list", value: [{ type: "decimal", value: "1.5" }] } } }, retraction: false },
        ],
      });
      await waitForWatermark(graph, epochOf(wrote.key.ts));

      // Populate colo query cache, drop isolate cache, then hit trusted colo cache (edgeHits = 1).
      const q1 = await query(env, graph, { query: "f:meta(E, M)" });
      await backgroundSettled();
      clearQueryCache();
      const q1Hit = await query(env, graph, { query: "f:meta(E, M)" });
      expect(q1Hit.metrics.source.edgeHits).toBe(1);
      expect(q1Hit.metrics.source.r2Gets).toBe(0);
      expect(q1Hit.rows).toEqual(q1.rows);

      // queryMany evaluates multiple queries at one pinned watermark and includes unindexed own writes.
      const unindexed = await transact(env, graph, {
        readToken: q1Hit.readToken,
        facts: [{ source: "test:s", entity: "e:2", field: "f:name", value: { type: "text", value: "Zoro" }, retraction: false }],
      });
      const batch = await queryMany(env, graph, {
        readToken: unindexed.readToken,
        queries: ["f:name(E, N)", "f:bounty(E, B)", "f:active(E, A)"],
      });
      expect(batch.answers).toHaveLength(3);
      expect(batch.answers[0]?.rows).toHaveLength(2);
      expect(batch.answers[1]?.rows).toEqual([{ E: { type: "reference", value: "e:1" }, B: { type: "number", value: "3000000000" } }]);
      expect(batch.answers[2]?.rows).toEqual([{ E: { type: "reference", value: "e:1" }, A: { type: "boolean", value: true } }]);

      // Invalid maxStalenessMs and empty queryMany fail with 400.
      await expect(query(env, graph, { query: "f:name(E, N)", maxStalenessMs: -1 })).rejects.toThrow(GraphError);
      await expect(queryMany(env, graph, { queries: [] })).rejects.toThrow(GraphError);
    });
  });
});
