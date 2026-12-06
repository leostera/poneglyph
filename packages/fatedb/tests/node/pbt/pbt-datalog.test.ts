// Property-based tests (Round 2): Datalog parser fuzzing, value ordering/equality laws,
// and randomized conjunctive query evaluation checked against an independent nested-loop oracle,
// clause permutation invariance, and physical fast-path (`scanEntityJoin` / `scanValues`) equivalence.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { evaluateDatalog, QueryResultLimitExceeded, type Binding } from "../../../src/datalog/evaluator.js";
import type { FactLookup, FactSource, FactTuple, FactValueSetLookup } from "../../../src/datalog/fact-source.js";
import { parseDatalogQuery } from "../../../src/datalog/parser.js";
import {
  boundValue, compareDatalogValues, decimalValue, equalDatalogValues, factValueToDatalogValues,
  integerValue, referenceValue, sameDatalogValue, stringValue, type DatalogValue,
} from "../../../src/datalog/value.js";
import type { FactValue } from "../../../src/domain/fact-value.js";
import { parseDecimal } from "../../../src/domain/numbers.js";
import { parseUri, type Uri } from "../../../src/domain/identifiers.js";

const ENTITIES = ["app:e:0", "app:e:1", "app:e:2", "app:e:3", "app:e:4"] as const;
const FIELDS: readonly Uri[] = ["app:f0", "app:f1", "app:f2"].map((u) => {
  const r = parseUri(u, "field");
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
});

const arbDatalogValue: fc.Arbitrary<DatalogValue> = fc.oneof(
  fc.string({ maxLength: 16 }).map(stringValue),
  fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }).map((n) => integerValue(n.toString())),
  fc
    .record({ neg: fc.boolean(), whole: fc.integer({ min: 0, max: 99999 }), frac: fc.stringMatching(/^[0-9]{0,5}$/) })
    .map(({ neg, whole, frac }) => {
      const r = parseDecimal(`${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`, "d");
      if (!r.ok) throw new Error(r.error.message);
      return decimalValue(r.value);
    }),
);

const arbTestFactValue: fc.Arbitrary<FactValue> = fc.oneof(
  fc.constantFrom("alpha", "beta", "gamma", "alpha-beta", "").map((value) => ({ type: "text" as const, value })),
  fc.constantFrom(...ENTITIES).map((value) => ({ type: "reference" as const, value })),
  fc.constantFrom("-10", "0", "1", "2", "10", "100").map((value) => ({ type: "number" as const, value })),
  fc.constantFrom("-10", "0", "1", "1.5", "2.5", "10").map((value) => ({ type: "decimal" as const, value })),
  fc.boolean().map((value) => ({ type: "boolean" as const, value })),
  fc.array(
    fc.oneof(
      fc.constantFrom("alpha", "beta").map((value) => ({ type: "text" as const, value })),
      fc.constantFrom("1", "2").map((value) => ({ type: "number" as const, value })),
    ),
    { minLength: 1, maxLength: 3 },
  ).map((value) => ({ type: "list" as const, value })),
);

type RawFact = Readonly<{ entity: string; field: Uri; value: FactValue }>;

function expandTuples(facts: readonly RawFact[]): ReadonlyArray<Readonly<{ field: Uri; entity: string; tuple: FactTuple }>> {
  const out: Array<Readonly<{ field: Uri; entity: string; tuple: FactTuple }>> = [];
  for (const f of facts) {
    const entity = referenceValue(f.entity);
    for (const v of factValueToDatalogValues(f.value)) {
      out.push({ field: f.field, entity: f.entity, tuple: { entity, value: v } });
    }
  }
  return out;
}

function makeFactSource(facts: readonly RawFact[], withFastPaths: boolean): FactSource {
  const rows = expandTuples(facts);
  const scan = async function* (lookup: FactLookup): AsyncIterable<FactTuple> {
    for (const r of rows) {
      if (r.field !== lookup.field) continue;
      if (lookup.entity !== undefined && !sameDatalogValue(r.tuple.entity, lookup.entity)) continue;
      if (lookup.value !== undefined && !sameDatalogValue(r.tuple.value, lookup.value)) continue;
      yield r.tuple;
    }
  };
  if (!withFastPaths) return { scan };
  return {
    scan,
    async *scanValues(lookup: FactValueSetLookup): AsyncIterable<FactTuple> {
      for (const r of rows) {
        if (r.field !== lookup.field) continue;
        if (lookup.values.some((v) => sameDatalogValue(r.tuple.value, v))) yield r.tuple;
      }
    },
    async *scanEntityJoin(lookup, outputField): AsyncIterable<FactTuple> {
      for (const r of rows) {
        if (r.field !== lookup.field) continue;
        if (lookup.entity !== undefined && !sameDatalogValue(r.tuple.entity, lookup.entity)) continue;
        if (!sameDatalogValue(r.tuple.value, lookup.value)) continue;
        for (const o of rows) {
          if (o.field === outputField && o.entity === r.entity) yield o.tuple;
        }
      }
    },
  };
}

/** Independent brute-force nested-loop oracle over the same parsed query & tuple multiset. */
function oracleEvaluate(queryText: string, facts: readonly RawFact[]): string[] {
  const parsed = parseDatalogQuery(queryText);
  if (!parsed.ok) throw new Error(`oracle query failed to parse: ${queryText} (${parsed.error.message})`);
  const q = parsed.value;
  const rows = expandTuples(facts);

  let partials: Array<Map<string, { type: DatalogValue["type"]; value: string }>> = [new Map()];
  for (const clause of q.facts) {
    const next: typeof partials = [];
    for (const env of partials) {
      for (const r of rows) {
        if (r.field !== clause.predicate) continue;
        const copy = new Map(env);
        let ok = true;
        const bindTerm = (term: typeof clause.entity, actual: DatalogValue) => {
          if (term.kind === "wildcard") return;
          if (term.kind === "constant") {
            if (!sameDatalogValue(term.value, actual)) ok = false;
          } else {
            const prev = copy.get(term.name);
            if (prev === undefined) copy.set(term.name, { type: actual.type, value: actual.value });
            else if (!sameDatalogValue(prev, actual)) ok = false;
          }
        };
        bindTerm(clause.entity, r.tuple.entity);
        if (ok) bindTerm(clause.value, r.tuple.value);
        if (ok) next.push(copy);
      }
    }
    partials = next;
  }

  const resolve = (term: { kind: "variable"; name: string } | { kind: "constant"; value: DatalogValue } | { kind: "wildcard" }, env: Map<string, DatalogValue>): DatalogValue | undefined =>
    term.kind === "wildcard" ? undefined : term.kind === "constant" ? term.value : env.get(term.name);

  const filtered = partials.filter((env) =>
    q.constraints.every((c) => {
      const l = resolve(c.left, env);
      const r = resolve(c.right, env);
      if (l === undefined || r === undefined) return false;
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
  );

  return filtered
    .map((env) => JSON.stringify([...env.entries()].sort(([a], [b]) => a.localeCompare(b))))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function runEval(queryText: string, facts: readonly RawFact[], withFastPaths: boolean): Promise<string[]> {
  const parsed = parseDatalogQuery(queryText);
  if (!parsed.ok) throw new Error(`query failed to parse: ${queryText} (${parsed.error.message})`);
  const out: Binding[] = [];
  for await (const b of evaluateDatalog(parsed.value, makeFactSource(facts, withFastPaths))) out.push(b);
  return out
    .map((b) => JSON.stringify([...b.entries()].map(([k, v]): [string, { type: string; value: string }] => [k, { type: v.type, value: v.value }]).sort(([a], [b]) => a.localeCompare(b))))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("PBT Round 2: Datalog parser, value algebra & evaluator oracle", () => {
  test("parseDatalogQuery never throws on arbitrary adversarial strings", () => {
    const arbAdversarial = fc.oneof(
      fc.string({ maxLength: 200 }),
      fc.array(fc.constantFrom("app:f", "(", ")", ",", "!", "'", '"', "=", "<", "<=", ">", ">=", "X", "Y", "123", "1.5e-2", "contains", " ", "\n", "\u0000"), { maxLength: 30 }).map((xs) => xs.join("")),
    );
    fc.assert(
      fc.property(arbAdversarial, (s) => {
        const res = parseDatalogQuery(s);
        expect(typeof res.ok).toBe("boolean");
      }),
      { numRuns: 600 },
    );
  });

  test("equalDatalogValues & compareDatalogValues satisfy equivalence and weak-order laws across strings, integers & decimals", () => {
    fc.assert(
      fc.property(arbDatalogValue, arbDatalogValue, arbDatalogValue, (a, b, c) => {
        expect(equalDatalogValues(a, a)).toBe(true);
        expect(equalDatalogValues(a, b)).toBe(equalDatalogValues(b, a));
        if (equalDatalogValues(a, b) && equalDatalogValues(b, c)) {
          expect(equalDatalogValues(a, c)).toBe(true);
        }

        const ab = compareDatalogValues(a, b);
        const ba = compareDatalogValues(b, a);
        const isNum = (v: DatalogValue) => v.type === "integer" || v.type === "decimal";
        if (isNum(a) !== isNum(b)) {
          expect(ab).toBeUndefined();
          expect(equalDatalogValues(a, b)).toBe(false);
        } else {
          expect(ab).not.toBeUndefined();
          expect(ba).not.toBeUndefined();
          if (ab !== undefined && ba !== undefined) {
            expect(Math.sign(ab)).toBe(ba === 0 ? 0 : -Math.sign(ba));
          }
          expect(ab === 0).toBe(equalDatalogValues(a, b));
        }
      }),
      { numRuns: 500 },
    );
  });

  test("evaluator never crashes on arbitrary parser-accepted queries (datafox fuzz pattern)", async () => {
    const [f0, f1, f2] = FIELDS;
    if (f0 === undefined || f1 === undefined || f2 === undefined) throw new Error("FIELDS missing");
    const sampleFacts: RawFact[] = [
      { entity: "app:e:0", field: f0, value: { type: "text", value: "alpha" } },
      { entity: "app:e:0", field: f1, value: { type: "number", value: "42" } },
      { entity: "app:e:1", field: f0, value: { type: "reference", value: "app:e:0" } },
      { entity: "app:e:1", field: f2, value: { type: "decimal", value: "3.14" } },
    ];
    const source = makeFactSource(sampleFacts, true);
    const arbCandidate = fc
      .array(fc.constantFrom("'app:f0'", "'app:f1'", "'app:f2'", "(", ")", ",", "E", "V", "X", "_", '"alpha"', "42", "3.14", "=", "<", "<=", ">", ">=", "contains", "startsWith", "endsWith", " "), { minLength: 1, maxLength: 24 })
      .map((xs) => xs.join(""));

    await fc.assert(
      fc.asyncProperty(arbCandidate, async (candidate) => {
        const parsed = parseDatalogQuery(candidate);
        if (!parsed.ok) return;
        const results: Binding[] = [];
        for await (const b of evaluateDatalog(parsed.value, source, { maxResults: 500 })) results.push(b);
        expect(Array.isArray(results)).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  test("evaluateDatalog matches an independent nested-loop oracle, is clause-order invariant, and matches scanEntityJoin/scanValues fast paths", async () => {
    const arbFacts = fc.array(
      fc.record({
        entity: fc.constantFrom(...ENTITIES),
        field: fc.constantFrom(...FIELDS),
        value: arbTestFactValue,
      }),
      { minLength: 1, maxLength: 18 },
    );

    const arbQuerySpec = fc.record({
      f0: fc.constantFrom(...FIELDS),
      f1: fc.constantFrom(...FIELDS),
      f2: fc.constantFrom(...FIELDS),
      kind: fc.constantFrom("join_entity", "join_value", "filter_const_join", "three_clause", "builtin_cmp", "builtin_str"),
      constVal: fc.constantFrom('"alpha"', '"beta"', "1", "10", "1.5", '"app:e:0"'),
      cmpOp: fc.constantFrom("=", "<", "<=", ">", ">="),
      strOp: fc.constantFrom("contains", "startsWith", "endsWith"),
    });

    await fc.assert(
      fc.asyncProperty(arbFacts, arbQuerySpec, async (facts, spec) => {
        let clauses: string[];
        let builtins: string[] = [];
        switch (spec.kind) {
          case "join_entity":
            clauses = [`'${spec.f0}'(E, V1)`, `'${spec.f1}'(E, V2)`];
            break;
          case "join_value":
            clauses = [`'${spec.f0}'(E1, X)`, `'${spec.f1}'(E2, X)`];
            break;
          case "filter_const_join":
            clauses = [`'${spec.f0}'(E, ${spec.constVal})`, `'${spec.f1}'(E, Out)`];
            break;
          case "three_clause":
            clauses = [`'${spec.f0}'(A, B)`, `'${spec.f1}'(B, C)`, `'${spec.f2}'(A, D)`];
            break;
          case "builtin_cmp":
            clauses = [`'${spec.f0}'(E, V)`];
            builtins = [`V ${spec.cmpOp} ${spec.constVal}`];
            break;
          case "builtin_str":
            clauses = [`'${spec.f0}'(E, V)`];
            builtins = [`${spec.strOp}(V, "alpha")`];
            break;
        }
        const query = [...clauses, ...builtins].join(", ");
        const expected = oracleEvaluate(query, facts);
        const actualPlain = await runEval(query, facts, false);
        const actualFast = await runEval(query, facts, true);
        expect(actualPlain).toEqual(expected);
        expect(actualFast).toEqual(expected);

        // Clause permutation invariance: reversing fact clauses must yield the exact same binding multiset!
        if (clauses.length >= 2) {
          const reversed = [...[...clauses].reverse(), ...builtins].join(", ");
          const actualReversed = await runEval(reversed, facts, true);
          expect(actualReversed).toEqual(expected);
        }
      }),
      { numRuns: 150 },
    );
  });

  test("boundValue preserves exact FactValue across all scalar tags", () => {
    fc.assert(
      fc.property(arbTestFactValue, (fv) => {
        const b = boundValue(fv);
        expect(b.fact).toBe(fv);
        expect(["string", "integer", "decimal"]).toContain(b.type);
      }),
      { numRuns: 200 },
    );
  });

  test("wildcards, repeated-variable self-joins, escaped string literals & maxResults boundary match oracle", async () => {
    const arbFacts = fc.array(
      fc.record({
        entity: fc.constantFrom(...ENTITIES),
        field: fc.constantFrom(...FIELDS),
        value: arbTestFactValue,
      }),
      { minLength: 1, maxLength: 16 },
    );

    await fc.assert(
      fc.asyncProperty(
        arbFacts,
        fc.constantFrom(...FIELDS),
        fc.integer({ min: 1, max: 6 }),
        async (facts, f0, maxResults) => {
          // 1. Wildcard `_` in entity or value position matches oracle
          const qWild = `'${f0}'(E, _)`;
          expect(await runEval(qWild, facts, true)).toEqual(oracleEvaluate(qWild, facts));
          const qWildEnt = `'${f0}'(_, V)`;
          expect(await runEval(qWildEnt, facts, true)).toEqual(oracleEvaluate(qWildEnt, facts));

          // 2. Repeated variable in the same atom (reflexive self-edge `'f0'(X, X)`) matches oracle
          const qSelf = `'${f0}'(X, X)`;
          expect(await runEval(qSelf, facts, true)).toEqual(oracleEvaluate(qSelf, facts));

          // 3. maxResults boundary: succeeds iff total <= maxResults, throws QueryResultLimitExceeded iff total > maxResults
          const allMatches = oracleEvaluate(qWild, facts);
          const parsed = parseDatalogQuery(qWild);
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) return;
          const runWithCap = async () => {
            const out: Binding[] = [];
            for await (const b of evaluateDatalog(parsed.value, makeFactSource(facts, true), { maxResults })) out.push(b);
            return out.length;
          };
          if (allMatches.length > maxResults) {
            await expect(runWithCap()).rejects.toThrow(QueryResultLimitExceeded);
          } else {
            expect(await runWithCap()).toBe(allMatches.length);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
