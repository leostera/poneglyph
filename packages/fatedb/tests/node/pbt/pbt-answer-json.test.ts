// An answer's JSON is built around its rows' JSON, so the rows are serialized once: it must be
// JSON.stringify(answer) exactly, or the size budget, the cache and the HTTP route would disagree.
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { FactValue } from "../../../src/domain/fact-value.js";
import { encodeReadToken, newReadToken } from "../../../src/domain/read-token.js";
import { answerJson, type QueryAnswer } from "../../../src/storage/operations.js";

const leaf: fc.Arbitrary<FactValue> = fc.oneof(
  fc.constant<FactValue>({ type: "null" }),
  fc.string().map((value): FactValue => ({ type: "text", value })),
  fc.bigInt().map((n): FactValue => ({ type: "number", value: n.toString() })),
  fc.boolean().map((value): FactValue => ({ type: "boolean", value })),
  fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 8 }).map((value): FactValue => ({ type: "bytes", value })),
  fc.webUrl().map((value): FactValue => ({ type: "reference", value })),
);
const value: fc.Arbitrary<FactValue> = fc.letrec<{ v: FactValue }>((tie) => ({
  v: fc.oneof({ depthSize: "small" },
    leaf,
    fc.array(tie("v"), { maxLength: 3 }).map((value): FactValue => ({ type: "list", value })),
    fc.dictionary(fc.string({ maxLength: 4 }), tie("v"), { maxKeys: 3 }).map((value): FactValue => ({ type: "map", value })),
  ),
})).v;
const count = fc.nat({ max: 1_000_000 });

const answer: fc.Arbitrary<QueryAnswer> = fc.record({
  rows: fc.array(fc.dictionary(fc.string({ maxLength: 6 }), value, { maxKeys: 4 }), { maxLength: 6 }),
  watermark: count,
  consistency: fc.constantFrom("own-writes" as const, "snapshot" as const),
  readToken: fc.constant(encodeReadToken(newReadToken())),
  metrics: fc.record({
    totalMs: count, manifestMs: count, tailMs: count, evaluationMs: count, waitedMs: count, restarts: count, tailTxs: count,
    source: fc.record({ scans: count, tuplesRead: count, segmentsTouched: count, blocksRead: count, bytesRead: count, r2Gets: count, edgeHits: count, cacheHits: count }),
    isolate: fc.string({ maxLength: 8 }),
    cache: fc.record({
      headers: fc.record({ entries: count, bytes: count, evictions: count }),
      blocks: fc.record({ entries: count, bytes: count, evictions: count }),
    }),
  }),
  truncated: fc.option(fc.constant(true as const), { nil: undefined }),
}).map(({ truncated, ...rest }) => (truncated === undefined ? rest : { ...rest, truncated }));

describe("answerJson", () => {
  test("is JSON.stringify(answer), from the rows' JSON", () => {
    fc.assert(fc.property(answer, (a) => {
      expect(answerJson(JSON.stringify(a.rows), a)).toBe(JSON.stringify(a));
    }), { numRuns: 500 });
  });
});
