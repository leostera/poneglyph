// A join reads the same rows, in the same order, whether the source reads a joined field whole
// (`fieldIndex`) or looks each entity up: on random segments, watermarks and session tails.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { evaluateDatalog, type Binding } from "../../../src/datalog/evaluator.js";
import type { FactSource } from "../../../src/datalog/fact-source.js";
import { parseDatalogQuery } from "../../../src/datalog/parser.js";
import type { FactValue } from "../../../src/domain/fact-value.js";
import { BUCKETS, bucketOf, compareFacts, type IndexedFact } from "../../../src/storage/facts.js";
import { firstTsOf, lastTsOf } from "../../../src/storage/keys.js";
import { emptyReadMetrics, encodeSegment, type SegmentRef, type SegmentStore } from "../../../src/storage/segment.js";
import { SegmentFactSource } from "../../../src/storage/source.js";

const ENTITIES = ["app:e:0", "app:e:1", "app:e:2", "app:e:3", "app:e:4", "app:e:5"] as const;
const FIELDS = ["app:f0", "app:f1", "app:f2"] as const;

const arbValue: fc.Arbitrary<FactValue> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...ENTITIES).map((value) => ({ type: "reference" as const, value })) },
  fc.constantFrom("alpha", "beta", "app:e:1").map((value) => ({ type: "text" as const, value })),
  fc.constantFrom("1", "10").map((value) => ({ type: "number" as const, value })),
  fc.array(fc.constantFrom(...ENTITIES).map((value) => ({ type: "reference" as const, value })), { minLength: 1, maxLength: 3 })
    .map((value) => ({ type: "list" as const, value })),
);

const arbWrite = fc.record({
  epoch: fc.integer({ min: 1, max: 6 }),
  sub: fc.integer({ min: 0, max: 50 }),
  partition: fc.integer({ min: 0, max: 2 }),
  entity: fc.constantFrom(...ENTITIES),
  field: fc.constantFrom(...FIELDS),
  value: arbValue,
  retraction: fc.boolean(),
  inTail: fc.boolean(),
});

const field = fc.constantFrom(...FIELDS).map((f) => `'${f}'`);
const arbQuery = fc.oneof(
  fc.tuple(field, field).map(([a, b]) => `${a}(E, V1), ${b}(E, V2)`),
  fc.tuple(field, field).map(([a, b]) => `${a}(E, V), ${b}(V, W)`),
  fc.tuple(field, field).map(([a, b]) => `${a}(E, V), ${b}(E, V)`),
  fc.tuple(field, field).map(([a, b]) => `${a}(E, _), ${b}(E, "alpha")`),
  fc.tuple(field, field, field).map(([a, b, c]) => `${a}(E, V1), ${b}(E, V2), ${c}(E, V3)`),
  fc.tuple(field, field, field).map(([a, b, c]) => `${a}(E, V), ${b}(V, W), ${c}(W, X)`),
  fc.tuple(field, field, field).map(([a, b, c]) => `${a}(E, "app:e:2"), ${b}(E, V), ${c}(X, V)`),
  fc.tuple(field, field).map(([a, b]) => `${a}(E, V1), ${b}(E, V2), V1 = V2`),
);

function storeOf(objects: Map<string, Uint8Array>): SegmentStore {
  const r2: R2Bucket = Object.assign({
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const data = objects.get(key);
      if (data === undefined) return null;
      const slice = options?.range ? data.subarray(options.range.offset, options.range.offset + options.range.length) : data;
      return { text: async () => new TextDecoder().decode(slice) };
    },
  });
  return { r2, colo: null };
}

let segments = 0;

async function rowsOf(source: FactSource, query: string): Promise<string[]> {
  const parsed = parseDatalogQuery(query);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const rows: string[] = [];
  const all: Binding[] = [];
  for await (const binding of evaluateDatalog(parsed.value, source, { maxResults: 100_000 })) all.push(binding);
  for (const binding of all) rows.push(JSON.stringify([...binding].map(([name, v]) => [name, v.type, v.value, v.fact])));
  return rows;
}

describe("joins over a field index", () => {
  test("give the rows of a lookup per entity, in the same order", async () => {
    let indexedRuns = 0;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.array(arbWrite, { minLength: 1, maxLength: 60 }), arbQuery, async (watermark, writes, query) => {
        const facts: IndexedFact[] = writes.map((w, i) => ({
          ts: firstTsOf(w.epoch) + w.sub, partition: w.partition, offset: i, index: 0,
          source: "app:s", entity: w.entity, field: w.field, value: w.value, retraction: w.retraction,
        }));
        const tail = facts.filter((f, i) => f.ts > lastTsOf(watermark) && writes[i]?.inTail === true);
        const stored = facts.filter((f) => !tail.includes(f));
        const objects = new Map<string, Uint8Array>();
        const buckets: Record<string, SegmentRef[]> = {};
        for (const b of new Set(stored.map((f) => String(bucketOf(f.field, BUCKETS))))) {
          const sorted = stored.filter((f) => String(bucketOf(f.field, BUCKETS)) === b).sort(compareFacts);
          const mid = Math.ceil(sorted.length / 2);
          buckets[b] = [sorted.slice(0, mid), sorted.slice(mid)].filter((part) => part.length > 0).map((part) => {
            const name = `field-index-${++segments}`;
            const encoded = encodeSegment(part, 100);
            objects.set(name, encoded.bytes);
            return { name, ...encoded.ref };
          });
        }
        const source = () => new SegmentFactSource(storeOf(objects), buckets, watermark, tail, { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0 });
        const indexed = source();
        let used = false;
        const counted: FactSource = {
          scan: (lookup, signal) => indexed.scan(lookup, signal),
          fieldIndex: async (lookup, signal) => {
            const index = await indexed.fieldIndex(lookup, signal);
            used ||= index !== null;
            return index;
          },
        };
        const perEntity = source();
        const lookups: FactSource = { scan: (lookup, signal) => perEntity.scan(lookup, signal) };
        expect(await rowsOf(counted, query)).toEqual(await rowsOf(lookups, query));
        if (used) indexedRuns++;
      }),
      { numRuns: 300 },
    );
    // The property means something only if joins took the index often.
    expect(indexedRuns).toBeGreaterThan(100);
  });
});
