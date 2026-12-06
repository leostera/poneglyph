// The read path as a property: for random histories cut into segments the way shards cut them
// (flushes, merged runs, a shard ahead of the graph's watermark), a reader at a random watermark
// with some of its own newer writes answers every query like the oracle.
import { getTestEnv } from "./support/graphs.js";
import { describe, expect, it } from "vitest";
import { parseDatalogQuery } from "../../src/datalog/parser.js";
import { evaluateDatalog } from "../../src/datalog/evaluator.js";
import type { FactSource } from "../../src/datalog/fact-source.js";
import type { FactValue } from "../../src/domain/fact-value.js";

import { BUCKETS, bucketOf, compareFacts, lastWrites, resolveActive, type IndexedFact } from "../../src/storage/facts.js";
import { ActiveFacts } from "./support/active-facts.js";
import { epochOf, firstTsOf } from "../../src/storage/keys.js";
import { emptyReadMetrics, encodeSegment, type SegmentRef } from "../../src/storage/segment.js";
import { SegmentFactSource, TupleBudgetExceeded } from "../../src/storage/source.js";
import { parseUri } from "../../src/domain/identifiers.js";

const testEnv = getTestEnv();

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIELDS = ["f:status", "f:owner", "f:tags", "f:n"];
const pick = <T>(random: () => number, xs: readonly T[]): T => {
  const chosen = xs[Math.floor(random() * xs.length)];
  if (chosen === undefined) throw new Error("pick called on empty array");
  return chosen;
};

function valueFor(random: () => number, field: string): FactValue {
  switch (field) {
    case "f:status": return { type: "text", value: pick(random, ["open", "done"]) };
    case "f:owner": return { type: "reference", value: pick(random, ["p:1", "p:2", "e:1"]) };
    case "f:tags": return { type: "list", value: [{ type: "text", value: pick(random, ["a", "b"]) }, { type: "text", value: pick(random, ["a", "b", "c"]) }] };
    default: return { type: "number", value: String(Math.floor(random() * 4)) };
  }
}

/** A random history of writes, about three per epoch over 40 epochs, in key order. */
function history(random: () => number): IndexedFact[] {
  const writes: IndexedFact[] = [];
  const live: IndexedFact[] = [];
  let offset = 0;
  for (let epoch = 1; epoch <= 40; epoch++) {
    const n = Math.floor(random() * 6);
    for (let i = 0; i < n; i++) {
      const ts = firstTsOf(epoch) + Math.floor(random() * 3);
      const partition = Math.floor(random() * 3);
      let f: IndexedFact;
      if (live.length > 0 && random() < 0.35) {
        const victim = live.splice(Math.floor(random() * live.length), 1)[0];
        if (victim === undefined) continue;
        f = { ...victim, ts, partition, offset: offset++, index: 0, retraction: true };
      } else if (random() < 0.1) {
        f = { ts, partition, offset: offset++, index: 0, source: "s:1", entity: "e:9", field: "f:status", value: { type: "text", value: "ghost" }, retraction: true };
      } else {
        const field = pick(random, FIELDS);
        f = { ts, partition, offset: offset++, index: 0, source: pick(random, ["s:1", "s:2"]), entity: pick(random, ["e:1", "e:2", "e:3", "e:4"]), field, value: valueFor(random, field), retraction: false };
        live.push(f);
      }
      writes.push(f);
    }
  }
  return writes.sort(compareFacts);
}

async function put(facts: readonly IndexedFact[], watermark: number, name: string): Promise<SegmentRef> {
  const { bytes, ref } = encodeSegment(facts, watermark);
  await testEnv.INDEX.put(name, bytes);
  return { name, ...ref };
}

/**
 * Cuts the history into flush segments per bucket up to `shardWatermark` (above the graph's, as a
 * shard ahead of the others would be), then merges a run of them below the graph's watermark: a run
 * from the first segment drops retractions, a later run keeps each tuple's last write.
 */
async function segmentsOf(random: () => number, writes: readonly IndexedFact[], graphWatermark: number, shardWatermark: number, tag: string) {
  const buckets: Record<string, SegmentRef[]> = {};
  // Flushes need not end at the graph's watermark: another shard sets it, so a segment may straddle it.
  const cuts = [...new Set([0, ...Array.from({ length: 6 }, () => Math.floor(random() * shardWatermark)), shardWatermark])].sort((a, b) => a - b);
  for (let i = 1; i < cuts.length; i++) {
    const lo = cuts[i - 1], hi = cuts[i];
    if (lo === undefined || hi === undefined) continue;
    const inFlush = writes.filter((f) => epochOf(f.ts) > lo && epochOf(f.ts) <= hi);
    const byBucket = new Map<number, IndexedFact[]>();
    for (const f of inFlush) byBucket.set(bucketOf(f.field, BUCKETS), [...(byBucket.get(bucketOf(f.field, BUCKETS)) ?? []), f]);
    for (const [b, facts] of byBucket) (buckets[String(b)] ??= []).push(await put(facts, hi, `${tag}/${b}/${i}.seg`));
  }
  for (const [b, refs] of Object.entries(buckets)) {
    const below = refs.filter((r) => r.maxEpoch <= graphWatermark).length;
    if (below < 2 || random() < 0.3) continue;
    const start = random() < 0.5 ? 0 : Math.floor(random() * (below - 1));
    const end = start + 2 + Math.floor(random() * (below - start - 1));
    const run = refs.slice(start, end);
    // Flushes cover disjoint epoch ranges, so a segment's facts are its bucket's writes between its first and last epoch.
    const inRun = writes.filter((f) => bucketOf(f.field, BUCKETS) === Number(b) && run.some((r) => epochOf(f.ts) >= r.minEpoch && epochOf(f.ts) <= r.maxEpoch));
    const merged = start === 0 ? resolveActive(inRun) : lastWrites(inRun);
    if (merged.length === 0) {
      buckets[b] = [...refs.slice(0, start), ...refs.slice(end)];
      continue;
    }
    buckets[b] = [...refs.slice(0, start), await put(merged, graphWatermark, `${tag}/${b}/merged.seg`), ...refs.slice(end)];
  }
  return buckets;
}

const QUERIES = [
  `'f:status'(E, S)`, `'f:status'(E, "open")`, `'f:status'("e:1", S)`, `'f:status'("e:9", S)`,
  `'f:owner'(E, O)`, `'f:owner'(E, "p:1")`, `'f:tags'(E, "a")`, `'f:tags'(E, T)`, `'f:tags'("e:2", T)`,
  `'f:n'(E, 2)`, `'f:n'(E, N), N > 1`, `'f:owner'(E, O), 'f:status'(O, S)`,
  `'f:status'(E, "done"), 'f:tags'(E, T)`, `'f:owner'(E, "p:2"), 'f:n'(E, N), 'f:tags'(E, "b")`,
];

async function answer(source: FactSource, q: string) {
  const parsed = parseDatalogQuery(q);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const rows: string[] = [];
  for await (const b of evaluateDatalog(parsed.value, source)) rows.push(JSON.stringify([...b].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))));
  return rows.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("SegmentFactSource", () => {
  it("answers like the oracle for 60 random histories", { timeout: 120_000 }, async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = rng(seed);
      const writes = history(random);
      const graphWatermark = 10 + Math.floor(random() * 20);
      const shardWatermark = graphWatermark + Math.floor(random() * 8);
      const buckets = await segmentsOf(random, writes, graphWatermark, shardWatermark, `prop/${Date.now()}/${seed}`);
      // The reader's own writes above the watermark: a random subset of them.
      const tail = writes.filter((f) => epochOf(f.ts) > graphWatermark && random() < 0.5);
      const visible = [...writes.filter((f) => epochOf(f.ts) <= graphWatermark), ...tail];
      const metrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
      const source = new SegmentFactSource({ r2: testEnv.INDEX, colo: null }, buckets, graphWatermark, tail, metrics);
      const truth = new ActiveFacts(resolveActive(visible));
      for (const q of QUERIES) expect(await answer(source, q), `seed ${seed}: ${q}`).toEqual(await answer(truth, q));
    }
  });

  it("refuses a whole-field scan past the tuple budget before it reads a block", { timeout: 60_000 }, async () => {
    const facts: IndexedFact[] = Array.from({ length: 60_000 }, (_, i) => ({
      ts: firstTsOf(1), partition: 0, offset: i, index: 0, source: "s:1", entity: `e:${i}`, field: "f:big", value: { type: "text", value: "x" }, retraction: false,
    }));
    const ref = await put(facts.sort(compareFacts), 1, `budget/${Date.now()}/big.seg`);
    const metrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
    const source = new SegmentFactSource({ r2: testEnv.INDEX, colo: null }, { [String(bucketOf("f:big", BUCKETS))]: [ref] }, 1, [], metrics);
    const bigField = parseUri("f:big");
    if (!bigField.ok) throw new Error("invalid URI");
    const drain = async () => {
      for await (const _ of source.scan({ field: bigField.value })) { /* the scan fails before its first row */ }
    };
    await expect(drain()).rejects.toBeInstanceOf(TupleBudgetExceeded);
    expect(metrics.blocksRead).toBe(0);
  });

  it("stops scans in flight together at the tuple budget, not each on its own", { timeout: 60_000 }, async () => {
    // Every binding of f:first makes a whole scan of f:big (its entity is unbound), sixteen at a
    // time: each alone fits the budget, two more than fill it.
    const big: IndexedFact[] = Array.from({ length: 20_000 }, (_, i) => ({
      ts: firstTsOf(1), partition: 0, offset: i, index: 0, source: "s:1", entity: `e:${i}`, field: "f:big", value: { type: "text", value: "x" }, retraction: false,
    }));
    const first: IndexedFact[] = Array.from({ length: 32 }, (_, i) => ({
      ts: firstTsOf(1), partition: 0, offset: 20_000 + i, index: 0, source: "s:1", entity: `p:${i}`, field: "f:first", value: { type: "text", value: "y" }, retraction: false,
    }));
    const buckets: Record<string, SegmentRef[]> = {};
    for (const [field, facts] of [["f:big", big], ["f:first", first]] as const) {
      const bucket = String(bucketOf(field, BUCKETS));
      buckets[bucket] = [...(buckets[bucket] ?? []), await put([...facts].sort(compareFacts), 1, `budget/${Date.now()}/${field}.seg`)];
    }
    const metrics = { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 };
    const source = new SegmentFactSource({ r2: testEnv.INDEX, colo: null }, buckets, 1, [], metrics);
    const parsed = parseDatalogQuery("'f:first'(S, N), 'f:big'(T, K)");
    if (!parsed.ok) throw new Error(parsed.error.message);
    const drain = async () => {
      for await (const _ of evaluateDatalog(parsed.value, source, { maxResults: 1_000_000 })) { /* fails before the cross product is done */ }
    };
    await expect(drain()).rejects.toBeInstanceOf(TupleBudgetExceeded);
    expect(metrics.tuplesRead).toBeLessThanOrEqual(50_000);
  });
});
