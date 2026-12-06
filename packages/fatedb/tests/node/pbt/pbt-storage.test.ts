// Property-based tests (Round 3): HLC keys, layout evolution & shard split trees,
// Jump Consistent Hashing & earlierHomes, ByteLru bounds, segment encoding/binary search/Bloom
// filters (including adversarial `\u0000`/`\u0001`/`\uffff`/long keys), and LWW compaction algebra.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { FactValue } from "../../../src/domain/fact-value.js";
import {
  BUCKETS, canonicalValue, compareFacts, fromWire, lastWrites, resolveActive, tupleKey,
  type IndexedFact,
} from "../../../src/storage/facts.js";
import {
  compareKeys, epochEndMs, epochOf, firstTsOf, lastTsOf, stampTs, wallEpoch, type Key,
} from "../../../src/storage/keys.js";
import {
  capFor, earlierHomes, floorOf, homeOf, initialLayout, MAX_DEPTH, ownerOf, owns,
  partitionCount, withEra, withSplit,
} from "../../../src/storage/layout.js";
import {
  aveEntriesOf, avePrefix, blocksFor, ByteLru, dvKey, eavPrefix, encodeSegment, entriesUnder,
  schemaOf, segmentMayHold, type BlockRef, type SegmentHeader,
} from "../../../src/storage/segment.js";

function decodeEncodedSegment(bytes: Uint8Array): { header: SegmentHeader; dataStart: number } {
  const decoder = new TextDecoder();
  const headerLen = Number(decoder.decode(bytes.subarray(0, 10)));
  const raw: {
    format: 3;
    watermark: number;
    minEpoch: number;
    maxEpoch: number;
    facts: number;
    eav: BlockRef[];
    ave: BlockRef[];
    filters: { eav: { bits: number; hashes: number; data: string }; ave: { bits: number; hashes: number; data: string } };
    schema: SegmentHeader["schema"];
  } = JSON.parse(decoder.decode(bytes.subarray(10, 10 + headerLen)));
  const decodeFilter = (f: { bits: number; hashes: number; data: string }) => {
    const bin = atob(f.data);
    const data = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
    return { bits: f.bits, hashes: f.hashes, data };
  };
  return {
    dataStart: 10 + headerLen,
    header: {
      ...raw,
      filters: { eav: decodeFilter(raw.filters.eav), ave: decodeFilter(raw.filters.ave) },
    },
  };
}

function readBlockFromBytes(bytes: Uint8Array, dataStart: number, block: BlockRef): unknown[] {
  const decoder = new TextDecoder();
  return JSON.parse(decoder.decode(bytes.subarray(dataStart + block.offset, dataStart + block.offset + block.length)));
}

const arbAdversarialText = fc.oneof(
  fc.string({ maxLength: 24 }),
  fc.constantFrom(
    "",
    "\u0000",
    "\u0001",
    "\u0000\u0001\u0000",
    "\u0001\u0002",
    "\uffff",
    "a".repeat(130) + "x",
    "a".repeat(130) + "\uffff" + "y",
    "🏴‍☠️\u0000é\u0001",
  ),
);

const arbSegmentValue: fc.Arbitrary<FactValue> = fc.oneof(
  arbAdversarialText.map((value) => ({ type: "text" as const, value })),
  fc.constantFrom("-5", "0", "42", "9007199254740993").map((value) => ({ type: "number" as const, value })),
  fc.constantFrom("-1.5", "0", "3.14").map((value) => ({ type: "decimal" as const, value })),
  fc.boolean().map((value) => ({ type: "boolean" as const, value })),
  fc.constant({ type: "null" as const }),
  fc.array(
    fc.oneof(
      arbAdversarialText.map((value) => ({ type: "text" as const, value })),
      fc.constantFrom("1", "2").map((value) => ({ type: "number" as const, value })),
    ),
    { minLength: 1, maxLength: 3 },
  ).map((value) => ({ type: "list" as const, value })),
);

const arbIndexedFact = fc.record({
  ts: fc.integer({ min: 65_536, max: 65_536 * 50 }),
  partition: fc.integer({ min: 0, max: 7 }),
  offset: fc.integer({ min: 0, max: 100 }),
  index: fc.integer({ min: 0, max: 5 }),
  source: fc.constantFrom("app:s0", "app:s1"),
  entity: fc.constantFrom("app:e:0", "app:e:1", "app:e:2", "app:e:" + "z".repeat(130)),
  field: fc.constantFrom("app:f0", "app:f1", "app:f2"),
  value: arbSegmentValue,
  retraction: fc.boolean(),
});

describe("PBT Round 3: HLC keys, layouts, ByteLru, segments & LWW compaction", () => {
  test("HLC epoch conversions and stampTs monotonicity hold even under backward wall-clock jumps", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.array(
          fc.record({
            nowMs: fc.integer({ min: 0, max: 10_000_000_000 }),
            after: fc.integer({ min: 0, max: 65_536 * 200_000_000 }),
            closedEpoch: fc.integer({ min: 0, max: 200_000_000 }),
          }),
          { minLength: 1, maxLength: 25 },
        ),
        (epoch, steps) => {
          // Epoch boundary roundtrips
          expect(epochOf(firstTsOf(epoch))).toBe(epoch);
          expect(epochOf(lastTsOf(epoch))).toBe(epoch);
          expect(firstTsOf(epoch)).toBeLessThan(lastTsOf(epoch));
          expect(lastTsOf(epoch) + 1).toBe(firstTsOf(epoch + 1));
          expect(wallEpoch(epochEndMs(epoch) - 1)).toBe(epoch);
          expect(wallEpoch(epochEndMs(epoch))).toBe(epoch + 1);

          // stampTs satisfies all 4 lower bounds across arbitrary clock jumps
          let lastTs = 0;
          for (const s of steps) {
            const stamped = stampTs({ lastTs, nowMs: s.nowMs, after: s.after, closedEpoch: s.closedEpoch });
            expect(stamped).toBeGreaterThanOrEqual(lastTs);
            expect(stamped).toBeGreaterThanOrEqual(firstTsOf(wallEpoch(s.nowMs)));
            expect(stamped).toBeGreaterThan(s.after);
            expect(stamped).toBeGreaterThanOrEqual(firstTsOf(s.closedEpoch + 1));
            lastTs = stamped;
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("compareKeys is a strict total order", () => {
    const arbKey: fc.Arbitrary<Key> = fc.record({
      ts: fc.integer({ min: 0, max: 1_000_000 }),
      partition: fc.integer({ min: 0, max: 63 }),
      offset: fc.integer({ min: 0, max: 10_000 }),
    });
    fc.assert(
      fc.property(arbKey, arbKey, arbKey, (a, b, c) => {
        const ab = compareKeys(a, b);
        const ba = compareKeys(b, a);
        expect(compareKeys(a, a)).toBe(0);
        expect(Math.sign(ab)).toBe(ba === 0 ? 0 : -Math.sign(ba));
        if (ab <= 0 && compareKeys(b, c) <= 0) expect(compareKeys(a, c)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 400 },
    );
  });

  test("arbitrary sequences of partition growth (withEra) and shard splits (withSplit) maintain exact bucket partitioning and Jump Hash / earlierHomes invariants", () => {
    const arbOps = fc.array(
      fc.oneof(
        fc.record({ kind: fc.constant("grow" as const), delta: fc.integer({ min: 1, max: 6 }), dt: fc.integer({ min: 1, max: 5_000 }) }),
        fc.record({ kind: fc.constant("split" as const), pick: fc.integer({ min: 0, max: 63 }) }),
      ),
      { minLength: 1, maxLength: 14 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom(1, 2, 4),
        arbOps,
        fc.array(fc.integer({ min: 0, max: 0xffffffff }), { minLength: 5, maxLength: 20 }),
        (initParts, initShards, ops, seeds) => {
          let now = 10_000;
          let layout = initialLayout(initParts, initShards, now);
          const counts: Array<{ count: number; endedAt: number }> = [];

          for (const op of ops) {
            if (op.kind === "grow") {
              const prevCount = partitionCount(layout);
              if (prevCount + op.delta > 64) continue;
              now += op.dt;
              counts.push({ count: prevCount, endedAt: now });
              const next = withEra(layout, prevCount + op.delta, now);
              // Stamp a monotonically increasing `since` like Partition 0 does
              const lastEra = layout.eras[layout.eras.length - 1];
              const since = (lastEra?.since ?? 0) + 10;
              layout = {
                ...next,
                eras: next.eras.map((e, i) => (i === next.eras.length - 1 ? { ...e, since } : e)),
              };
            } else {
              const splittable = layout.shards.filter((l) => l.depth < MAX_DEPTH);
              if (splittable.length === 0) continue;
              const target = splittable[op.pick % splittable.length];
              if (target === undefined) continue;
              layout = withSplit(layout, target);
            }

            // Every bucket 0..BUCKETS-1 is owned by EXACTLY ONE leaf shard!
            for (let b = 0; b < BUCKETS; b++) {
              const owners = layout.shards.filter((l) => owns(l, b));
              expect(owners.length).toBe(1);
              expect(ownerOf(layout, b)).toEqual(owners[0]);
            }
          }

          // Check Jump Consistent Hashing monotonicity & earlierHomes completeness for all seeds!
          const total = partitionCount(layout);
          const windowMs = 7_500;
          const checkAt = now + 500;
          for (const seed of seeds) {
            // Jump Hash monotonicity: growing n -> n+1 only ever stays put or jumps to n!
            let prev = homeOf(seed, 1);
            expect(prev).toBe(0);
            for (let n = 2; n <= total; n++) {
              const cur = homeOf(seed, n);
              expect(cur === prev || cur === n - 1).toBe(true);
              prev = cur;
            }

            // earlierHomes matches exact set of distinct prior homes within windowMs
            const currentHome = homeOf(seed, total);
            const expectedEarlier = new Set<number>();
            for (const c of counts) {
              if (checkAt - c.endedAt <= windowMs) {
                const h = homeOf(seed, c.count);
                if (h !== currentHome) expectedEarlier.add(h);
              }
            }
            expect(earlierHomes(layout, seed, checkAt, windowMs)).toEqual([...expectedEarlier].sort((a, b) => a - b));
          }

          // capFor & floorOf invariants
          expect(capFor(layout, layout.version)).toBe(Infinity);
          for (let p = 0; p < total; p++) {
            expect(floorOf(layout, p)).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("ByteLru never exceeds its byte limit and always returns its most recently inserted fitting entry", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 16, max: 256 }),
        fc.array(
          fc.oneof(
            fc.record({ op: fc.constant("set" as const), key: fc.constantFrom("a", "b", "c", "d", "e"), val: fc.integer(), bytes: fc.integer({ min: 1, max: 300 }) }),
            fc.record({ op: fc.constant("get" as const), key: fc.constantFrom("a", "b", "c", "d", "e") }),
          ),
          { maxLength: 60 },
        ),
        (limit, actions) => {
          const lru = new ByteLru<number>(limit);
          for (const a of actions) {
            if (a.op === "set") {
              lru.set(a.key, a.val, a.bytes);
              expect(lru.stats().bytes).toBeLessThanOrEqual(limit);
              if (a.bytes <= limit) {
                expect(lru.get(a.key)).toBe(a.val);
              }
            } else {
              lru.get(a.key);
              expect(lru.stats().bytes).toBeLessThanOrEqual(limit);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("encodeSegment Bloom filters have zero false negatives and blocksFor + entriesUnder match linear scan (even with NUL, U+FFFF & >120-char keys)", () => {
    fc.assert(
      fc.property(fc.array(arbIndexedFact, { minLength: 1, maxLength: 40 }), (facts) => {
        const encoded = encodeSegment(facts, 100);
        const { header, dataStart } = decodeEncodedSegment(encoded.bytes);

        // EAV: every (field, entity) present passes Bloom filter & binary-search lookup matches linear scan!
        const eavPairs = new Map<string, IndexedFact[]>();
        for (const f of facts) {
          const k = `${f.field}\u0000${f.entity}`;
          const list = eavPairs.get(k) ?? [];
          list.push(f);
          eavPairs.set(k, list);
        }
        for (const [, expectedList] of eavPairs) {
          const firstExpected = expectedList[0];
          if (firstExpected === undefined) continue;
          const { field, entity } = firstExpected;
          const prefix = eavPrefix(field, entity);
          expect(segmentMayHold(header, "eav", prefix)).toBe(true);
          const candidateBlocks = blocksFor(header.eav, prefix);
          const found: IndexedFact[] = [];
          for (const blk of candidateBlocks) {
            const rawEntries = readBlockFromBytes(encoded.bytes, dataStart, blk);
            for (const raw of entriesUnder("eav", rawEntries, prefix)) {
              found.push(fromWire(raw));
            }
          }
          expect(found.length).toBe(expectedList.length);
          const norm = (xs: IndexedFact[]) =>
            xs.map((f) => JSON.stringify([f.ts, f.partition, f.offset, f.index, f.source, f.entity, f.field, canonicalValue(f.value), f.retraction])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          expect(norm(found)).toEqual(norm(expectedList));
        }

        // AVE: every (field, dv) present passes Bloom filter & binary-search lookup matches linear scan!
        const allAve = facts.flatMap(aveEntriesOf);
        const avePairs = new Map<string, typeof allAve>();
        for (const e of allAve) {
          const k = avePrefix(e.fact.field, e.dv);
          const list = avePairs.get(k) ?? [];
          list.push(e);
          avePairs.set(k, list);
        }
        for (const [prefix, expectedEntries] of avePairs) {
          expect(segmentMayHold(header, "ave", prefix)).toBe(true);
          const candidateBlocks = blocksFor(header.ave, prefix);
          const foundCount = candidateBlocks.reduce((acc, blk) => {
            const rawEntries = readBlockFromBytes(encoded.bytes, dataStart, blk);
            return acc + entriesUnder("ave", rawEntries, prefix).length;
          }, 0);
          expect(foundCount).toBe(expectedEntries.length);
        }

        // schemaOf conservation: sum of asserted + retracted equals lastWrites(facts).length!
        const schema = schemaOf(facts);
        let totalSchema = 0;
        for (const byTag of Object.values(schema)) {
          for (const counts of Object.values(byTag)) {
            if (counts) totalSchema += counts.asserted + counts.retracted;
          }
        }
        expect(totalSchema).toBe(lastWrites(facts).length);
      }),
      { numRuns: 150 },
    );
  });

  test("LWW multi-segment compaction (partial keeping retractions + full dropping retractions) is associative and matches raw stream oracle", () => {
    fc.assert(
      fc.property(
        fc.array(arbIndexedFact, { minLength: 1, maxLength: 15 }),
        fc.array(arbIndexedFact, { minLength: 1, maxLength: 15 }),
        fc.array(arbIndexedFact, { minLength: 1, maxLength: 15 }),
        (seg1, seg2, seg3) => {
          // Real segments are flushed in strictly non-decreasing epoch windows (s1 <= s2 < s3),
          // which is why dropping retractions is sound only when compacting from the oldest segment.
          const inWindow = (xs: IndexedFact[], baseTs: number) =>
            xs.map((f, i) => ({ ...f, ts: baseTs + (f.ts % 65_536), offset: i }));
          const s1 = inWindow(seg1, 65_536 * 1);
          const s2 = inWindow(seg2, 65_536 * 2);
          const s3 = inWindow(seg3, 65_536 * 3);
          const all = [...s1, ...s2, ...s3];

          // Independent oracle: resolve active facts directly from raw stream
          const oracle = new Map<string, IndexedFact>();
          for (const f of [...all].sort(compareFacts)) {
            oracle.set(tupleKey(f), f);
          }
          const oracleActive = [...oracle.values()].filter((f) => !f.retraction).map(tupleKey).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

          // Associativity of partial compaction (keeping retractions):
          // merge(s1, merge(s2, s3)) == merge(merge(s1, s2), s3) == lastWrites(all)
          const partialRight = resolveActive([...s1, ...lastWrites([...s2, ...s3])]).map(tupleKey).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          const partialLeft = resolveActive([...lastWrites([...s1, ...s2]), ...s3]).map(tupleKey).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          // Full compaction from oldest segment (dropping retractions at the base, then applying s3):
          const fullBaseThenTail = resolveActive([...resolveActive([...s1, ...s2]), ...s3]).map(tupleKey).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

          expect(partialRight).toEqual(oracleActive);
          expect(partialLeft).toEqual(oracleActive);
          expect(fullBaseThenTail).toEqual(oracleActive);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("dvKey is injective on distinct Datalog values even with embedded NUL and \\u0001 bytes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("string" as const, "integer" as const, "decimal" as const),
        arbAdversarialText,
        fc.constantFrom("string" as const, "integer" as const, "decimal" as const),
        arbAdversarialText,
        (t1, v1, t2, v2) => {
          const k1 = dvKey({ type: t1, value: v1 });
          const k2 = dvKey({ type: t2, value: v2 });
          expect(k1 === k2).toBe(t1 === t2 && v1 === v2);
          // Escaped key never contains raw SEP (\u0000)
          expect(k1.includes("\u0000")).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });
});
