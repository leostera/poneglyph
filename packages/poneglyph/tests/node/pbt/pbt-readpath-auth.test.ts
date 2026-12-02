// Property-based tests (Round 5A):
// 1. Full read path (`encodeSegment` -> `SegmentFactSource` -> Bloom filters -> binary search ->
//    watermark filtering -> session tail overlay -> LWW resolution -> `evaluateDatalog`) checked
//    against an independent raw-stream LWW + nested-loop relational oracle.
// 2. Authorization & grant enforcement (`parseIdentity`, `parseGrants`, `staticAuthorizer`,
//    `authorizeGraph`) security invariants including prototype-pollution & explicit-deny overrides.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { evaluateDatalog, type Binding } from "../../../src/datalog/evaluator.js";
import { parseDatalogQuery } from "../../../src/datalog/parser.js";
import { compareDatalogValues, equalDatalogValues, factValueToDatalogValues, referenceValue, sameDatalogValue, type DatalogValue } from "../../../src/datalog/value.js";
import type { FactValue } from "../../../src/domain/fact-value.js";
import { parseGraphId } from "../../../src/domain/graph-id.js";
import { authorizeGraph, GraphAuthorizationError, parseGrants, parseIdentity, staticAuthorizer, type GraphPermission } from "../../../src/server/authorization.js";
import { BUCKETS, bucketOf, compareFacts, resolveActive, type IndexedFact } from "../../../src/storage/facts.js";
import { firstTsOf, lastTsOf } from "../../../src/storage/keys.js";
import { emptyReadMetrics, encodeSegment, type SegmentRef, type SegmentStore } from "../../../src/storage/segment.js";
import { SegmentFactSource } from "../../../src/storage/source.js";

const ENTITIES = ["app:e:0", "app:e:1", "app:e:2", "app:e:3"] as const;
const FIELDS = ["app:f0", "app:f1", "app:f2"] as const;
const SOURCES = ["app:s0", "app:s1"] as const;

const arbFactValue: fc.Arbitrary<FactValue> = fc.oneof(
  fc.constantFrom("alpha", "beta", "gamma", "\u0000nul", "a\u0001b").map((value) => ({ type: "text" as const, value })),
  fc.constantFrom(...ENTITIES).map((value) => ({ type: "reference" as const, value })),
  fc.constantFrom("-5", "0", "1", "10").map((value) => ({ type: "number" as const, value })),
  fc.constantFrom("-5", "0", "1.5", "10").map((value) => ({ type: "decimal" as const, value })),
  fc.boolean().map((value) => ({ type: "boolean" as const, value })),
  fc.array(
    fc.oneof(
      fc.constantFrom("alpha", "beta").map((value) => ({ type: "text" as const, value })),
      fc.constantFrom("1", "10").map((value) => ({ type: "number" as const, value })),
    ),
    { minLength: 1, maxLength: 3 },
  ).map((value) => ({ type: "list" as const, value })),
);

function mockSegmentStore(objects: Map<string, Uint8Array>): SegmentStore {
  const r2: R2Bucket = Object.assign({
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const data = objects.get(key);
      if (data === undefined) return null;
      const slice = options?.range
        ? data.subarray(options.range.offset, options.range.offset + options.range.length)
        : data;
      return {
        async text() {
          return new TextDecoder().decode(slice);
        },
      };
    },
  });
  return { r2, cacheKey: null };
}

function oracleEvalActive(queryText: string, active: readonly IndexedFact[]): string[] {
  const parsed = parseDatalogQuery(queryText);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const q = parsed.value;

  const tuples = active.flatMap((f) => {
    const entity = referenceValue(f.entity);
    return factValueToDatalogValues(f.value).map((v) => ({ field: f.field, entity, value: v }));
  });

  let partials: Array<Map<string, DatalogValue>> = [new Map()];
  for (const clause of q.facts) {
    const next: typeof partials = [];
    for (const env of partials) {
      for (const t of tuples) {
        if (t.field !== clause.predicate) continue;
        const copy = new Map(env);
        let ok = true;
        const bind = (term: typeof clause.entity, actual: DatalogValue) => {
          if (term.kind === "wildcard") return;
          if (term.kind === "constant") {
            if (!sameDatalogValue(term.value, actual)) ok = false;
          } else {
            const prev = copy.get(term.name);
            if (prev === undefined) copy.set(term.name, { type: actual.type, value: actual.value });
            else if (!sameDatalogValue(prev, actual)) ok = false;
          }
        };
        bind(clause.entity, t.entity);
        if (ok) bind(clause.value, t.value);
        if (ok) next.push(copy);
      }
    }
    partials = next;
  }

  const resolve = (term: { kind: "variable"; name: string } | { kind: "constant"; value: DatalogValue } | { kind: "wildcard" }, env: Map<string, DatalogValue>) =>
    term.kind === "wildcard" ? undefined : term.kind === "constant" ? term.value : env.get(term.name);

  return partials
    .filter((env) =>
      q.constraints.every((c) => {
        const l = resolve(c.left, env);
        const r = resolve(c.right, env);
        if (!l || !r) return false;
        switch (c.name) {
          case "=": case "eq": return equalDatalogValues(l, r);
          case "<": case "lt": case "before": { const o = compareDatalogValues(l, r); return o !== undefined && o < 0; }
          case "<=": case "lte": { const o = compareDatalogValues(l, r); return o !== undefined && o <= 0; }
          case ">": case "gt": case "after": { const o = compareDatalogValues(l, r); return o !== undefined && o > 0; }
          case ">=": case "gte": { const o = compareDatalogValues(l, r); return o !== undefined && o >= 0; }
          case "contains": return l.type === "string" && r.type === "string" && l.value.includes(r.value);
          case "startsWith": return l.type === "string" && r.type === "string" && l.value.startsWith(r.value);
          case "endsWith": return l.type === "string" && r.type === "string" && l.value.endsWith(r.value);
        }
      }),
    )
    .map((env) => JSON.stringify([...env.entries()].sort(([a], [b]) => a.localeCompare(b))))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

let globalSegCounter = 0;

describe("PBT Round 5A: SegmentFactSource full read path & authorization security", () => {
  test("SegmentFactSource + evaluateDatalog across multiple segments, watermark cutoff, and session tail matches raw LWW oracle", async () => {
    const arbWrite = fc.record({
      epoch: fc.integer({ min: 1, max: 6 }),
      sub: fc.integer({ min: 0, max: 100 }),
      partition: fc.integer({ min: 0, max: 3 }),
      source: fc.constantFrom(...SOURCES),
      entity: fc.constantFrom(...ENTITIES),
      field: fc.constantFrom(...FIELDS),
      value: arbFactValue,
      retraction: fc.boolean(),
      inTail: fc.boolean(),
    });

    const arbQuery = fc.oneof(
      fc.constantFrom(...FIELDS).map((f) => `'${f}'(E, V)`),
      fc.tuple(fc.constantFrom(...FIELDS), fc.constantFrom(...ENTITIES)).map(([f, e]) => `'${f}'("${e}", V)`),
      fc.tuple(fc.constantFrom(...FIELDS), fc.constantFrom('"alpha"', "1", "10", "1.5")).map(([f, v]) => `'${f}'(E, ${v})`),
      fc.tuple(fc.constantFrom(...FIELDS), fc.constantFrom(...FIELDS)).map(([f0, f1]) => `'${f0}'(E, V1), '${f1}'(E, V2)`),
      fc.tuple(fc.constantFrom(...FIELDS), fc.constantFrom(...FIELDS), fc.constantFrom('"alpha"', "1")).map(([f0, f1, v]) => `'${f0}'(E, ${v}), '${f1}'(E, Out)`),
      fc.tuple(fc.constantFrom(...FIELDS), fc.constantFrom("<", "<=", ">", ">=", "=")).map(([f, op]) => `'${f}'(E, V), V ${op} 1`),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.array(arbWrite, { minLength: 1, maxLength: 35 }),
        arbQuery,
        async (watermark, rawWrites, queryText) => {
          // Convert writes into IndexedFacts with unique keys
          const allFacts: IndexedFact[] = rawWrites.map((w, i) => ({
            ts: firstTsOf(w.epoch) + w.sub,
            partition: w.partition,
            offset: i,
            index: 0,
            source: w.source,
            entity: w.entity,
            field: w.field,
            value: w.value,
            retraction: w.retraction,
          }));

          // Indexed segments hold some writes <= watermark AND even some writes ABOVE watermark
          // (simulating a shard flushed past the manifest watermark; SegmentFactSource must filter ts <= lastTsOf(watermark)!).
          // Session tail holds caller's own writes strictly above watermark.
          const tailFacts: IndexedFact[] = [];
          const segmentFacts: IndexedFact[] = [];
          for (let i = 0; i < allFacts.length; i++) {
            const f = allFacts[i];
            const rawWrite = rawWrites[i];
            if (f === undefined || rawWrite === undefined) continue;
            const isAboveWm = f.ts > lastTsOf(watermark);
            if (isAboveWm && rawWrite.inTail) {
              tailFacts.push(f);
            } else {
              segmentFacts.push(f);
            }
          }

          // Split segmentFacts into 2 segments per bucket (simulating multiple flushes!)
          const objects = new Map<string, Uint8Array>();
          const byBucket: Record<string, SegmentRef[]> = {};
          const grouped = new Map<string, IndexedFact[]>();
          for (const f of segmentFacts) {
            const b = String(bucketOf(f.field, BUCKETS));
            const list = grouped.get(b) ?? [];
            list.push(f);
            grouped.set(b, list);
          }
          for (const [b, list] of grouped) {
            const sorted = [...list].sort(compareFacts);
            const mid = Math.ceil(sorted.length / 2);
            const parts = [sorted.slice(0, mid), sorted.slice(mid)].filter((p) => p.length > 0);
            byBucket[b] = parts.map((chunk) => {
              const name = `pbt-seg-${++globalSegCounter}-${b}`;
              const encoded = encodeSegment(chunk, 100);
              objects.set(name, encoded.bytes);
              return { name, ...encoded.ref };
            });
          }

          const visibleRaw = [...segmentFacts.filter((f) => f.ts <= lastTsOf(watermark)), ...tailFacts];
          const oracleActive = resolveActive(visibleRaw);
          const expected = oracleEvalActive(queryText, oracleActive);

          const source = new SegmentFactSource(
            mockSegmentStore(objects),
            byBucket,
            watermark,
            tailFacts,
            { ...emptyReadMetrics(), scans: 0, tuplesRead: 0, segmentsTouched: 0, segmentsSkipped: 0 },
          );
          const parsed = parseDatalogQuery(queryText);
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) return;

          const got: Binding[] = [];
          for await (const b of evaluateDatalog(parsed.value, source)) got.push(b);
          const actual = got
            .map((b) => JSON.stringify([...b.entries()].map(([k, v]): [string, { type: string; value: string }] => [k, { type: v.type, value: v.value }]).sort(([a], [b]) => a.localeCompare(b))))
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

          expect(actual).toEqual(expected);

          // Also check activeFacts & entityFacts direct APIs match oracleActive!
          for (const field of FIELDS) {
            const af = await source.activeFacts(field);
            const expField = oracleActive.filter((f) => f.field === field);
            expect(af.length).toBe(expField.length);
            for (const entity of ENTITIES) {
              const ef = await source.entityFacts(field, entity);
              const expEnt = expField.filter((f) => f.entity === entity);
              expect(ef.length).toBe(expEnt.length);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  test("authorization grants enforce least privilege, explicit-entry overrides over *, and prototype-pollution safety", async () => {
    const arbClient = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/);
    const arbGraph = fc.stringMatching(/^[a-z](?:[a-z0-9-]{0,8}[a-z0-9])?$/);
    const arbPerm: fc.Arbitrary<readonly GraphPermission[]> = fc.constantFrom([], ["read"], ["read", "write"]);

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(arbClient, { minLength: 1, maxLength: 4 }),
        fc.uniqueArray(arbGraph, { minLength: 1, maxLength: 4 }),
        fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 4 }), arbPerm), { maxLength: 12 }),
        async (clients, graphs, entries) => {
          const policy: Record<string, Record<string, readonly GraphPermission[]>> = {};
          for (const [ci, gi, perms] of entries) {
            const c = clients[ci % clients.length];
            const g = gi === 4 ? "*" : graphs[gi % graphs.length];
            if (c === undefined || g === undefined) continue;
            (policy[c] ??= {})[g] = perms;
          }

          const parsed = parseGrants(policy);
          expect(parsed.size).toBe(Object.keys(policy).length);
          const authorizer = staticAuthorizer(policy);

          for (const c of [...clients, "unknown-client", "toString", "constructor"]) {
            for (const g of [...graphs, "unlisted"]) {
              const gid = parseGraphId(g);
              if (!gid.ok) continue;
              const clientPolicy = Object.hasOwn(policy, c) ? policy[c] : undefined;
              const explicit = clientPolicy !== undefined && Object.hasOwn(clientPolicy, g) ? clientPolicy[g] : undefined;
              const wildcard = clientPolicy !== undefined && Object.hasOwn(clientPolicy, "*") ? clientPolicy["*"] : undefined;
              const expected = explicit ?? wildcard ?? [];

              if (expected.length === 0) {
                await expect(authorizeGraph(authorizer, { clientId: c }, { graphId: gid.value })).rejects.toThrow(GraphAuthorizationError);
              } else {
                const got = await authorizeGraph(authorizer, { clientId: c }, { graphId: gid.value });
                expect(got).toEqual(expected);
              }
            }
          }
        },
      ),
      { numRuns: 200 },
    );

    // parseIdentity rejects extra keys, missing clientId, and prototype-ish values
    fc.assert(
      fc.property(fc.anything(), (raw) => {
        try {
          const id = parseIdentity(raw);
          expect(typeof id.clientId).toBe("string");
          expect(typeof raw === "object" && raw !== null ? Object.keys(raw) : []).toEqual(["clientId"]);
        } catch (err) {
          expect(err).toBeInstanceOf(GraphAuthorizationError);
        }
      }),
      { numRuns: 300 },
    );
  });
});
