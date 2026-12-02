// Property-based tests (Round 8):
// Durable partition log chunks (`writeLogChunk`, `readLogChunksAfter`, `logKey`):
// - Raw JSON slice-concatenation roundtrips arbitrary batches (empty, Unicode, quotes, newlines,
//   nested values) without corrupting JSON or dropping transactions.
// - Paginated `readLogChunksAfter` with arbitrary `maxChunks` and `afterChunkKey` yields the
//   exact ordered sequence of chunks with zero drops and zero duplicates.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { FactDraft } from "../../../src/domain/fact.js";
import { parseTransactionId, parseUri, type TransactionId, type Uri } from "../../../src/domain/identifiers.js";
import type { StoredTx } from "../../../src/storage/facts.js";
import { logKey, readLogChunksAfter, writeLogChunk } from "../../../src/storage/log.js";

function mustUri(value: string): Uri {
  const parsed = parseUri(value);
  if (!parsed.ok) throw new Error(`invalid test URI: ${value}`);
  return parsed.value;
}

function mustTxId(value: string): TransactionId {
  const parsed = parseTransactionId(value);
  if (!parsed.ok) throw new Error(`invalid test txId: ${value}`);
  return parsed.value;
}

function memoryR2(): R2Bucket {
  const store = new Map<string, string>();
  return Object.assign({
    async put(key: string, value: string) {
      store.set(key, value);
      return null;
    },
    async get(key: string) {
      const body = store.get(key);
      if (body === undefined) return null;
      return {
        async text() {
          return body;
        },
        async json() {
          return JSON.parse(body);
        },
      };
    },
    async list(options?: { prefix?: string; startAfter?: string; limit?: number; cursor?: string }) {
      const prefix = options?.prefix ?? "";
      const startAfter = options?.startAfter;
      let keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (startAfter !== undefined) keys = keys.filter((k) => k > startAfter);
      const start = options?.cursor ? Number(options.cursor) : 0;
      const pageSize = 2; // intentionally tiny R2 list pages to force multi-page continuation loops!
      const slice = keys.slice(start, start + pageSize);
      const truncated = start + pageSize < keys.length;
      return {
        objects: slice.map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: String(start + pageSize) } : {}),
      };
    },
  });
}

const arbWeirdText = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.constantFrom('a"b\\c\nd\re\tf', "[]{}[:,]", "\u0000\u0001\uffff", "🏴‍☠️", "", "\u2028\u2029"),
);

const arbFactDraft: fc.Arbitrary<FactDraft> = fc.record({
  source: fc.constant(mustUri("app:src")),
  entity: fc.constant(mustUri("app:e:1")),
  field: fc.constant(mustUri("app:text")),
  value: arbWeirdText.map((value) => ({ type: "text" as const, value })),
  retraction: fc.boolean(),
});

const arbStoredTx: fc.Arbitrary<StoredTx> = fc.record({
  txId: fc.stringMatching(/^poneglyph:tx:[A-Za-z0-9]{22}$/).map(mustTxId),
  key: fc.record({
    ts: fc.integer({ min: 65_536, max: 65_536 * 100 }),
    partition: fc.integer({ min: 0, max: 3 }),
    offset: fc.integer({ min: 0, max: 100 }),
  }),
  session: fc.stringMatching(/^[a-z0-9]{8,12}$/),
  facts: fc.array(arbFactDraft, { minLength: 1, maxLength: 3 }),
});

describe("PBT Round 8: partition log chunking & paginated R2 chunk reads", () => {
  test("writeLogChunk + readLogChunksAfter preserves every transaction in exact order across arbitrary batches & page limits", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.array(arbStoredTx, { minLength: 0, maxLength: 4 }), { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 4 }),
        async (chunksSpec, maxChunksPerCall) => {
          const r2 = memoryR2();
          const graph = "pbt-log";
          const partition = 0;

          let seq = 1;
          const expectedChunks: Array<{ key: string; first: number; last: number; txs: StoredTx[] }> = [];
          for (const batches of chunksSpec) {
            const first = seq;
            const last = seq + batches.length - 1;
            seq = last + 1;
            const serialized = batches.map((b) => JSON.stringify(b));
            await writeLogChunk(r2, { graph, partition, first, last, batches: serialized });
            expectedChunks.push({
              key: logKey(graph, partition, first),
              first,
              last,
              txs: batches.flat(),
            });
          }

          // Paginate using readLogChunksAfter until `more === false`
          const observed: Array<{ key: string; first: number; last: number; txs: readonly StoredTx[] }> = [];
          let afterKey = "";
          for (let guard = 0; guard < 100; guard++) {
            const page = await readLogChunksAfter(r2, graph, partition, afterKey, maxChunksPerCall);
            for (const entry of page.chunks) {
              observed.push({
                key: entry.key,
                first: entry.chunk.first,
                last: entry.chunk.last,
                txs: entry.chunk.txs,
              });
              afterKey = entry.key;
            }
            if (!page.more) break;
          }

          expect(observed.length).toBe(expectedChunks.length);
          expect(observed).toEqual(expectedChunks);
        },
      ),
      { numRuns: 150 },
    );
  });
});
