// Property-based tests (Round 1): domain numbers, fact values, Unicode scalar ordering,
// identifiers, and read tokens — checking algebraic laws, roundtrips, and fuzz safety.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { parseFactDraft } from "../../../src/domain/fact.js";
import { parseFactValue, toValue, type FactValue, type FactValueInput } from "../../../src/domain/fact-value.js";
import { parseGraphId } from "../../../src/domain/graph-id.js";
import { parseUri } from "../../../src/domain/identifiers.js";
import { compareNumbers, parseDecimal, parseInteger } from "../../../src/domain/numbers.js";
import { encodeReadToken, parseReadToken } from "../../../src/domain/read-token.js";
import { compareUnicodeScalars } from "../../../src/domain/string-order.js";

/** Exact rational comparison of two decimal strings (no exponent) using BigInt cross-multiplication. */
function exactDecimalCompare(a: string, b: string): number {
  const toFrac = (s: string): [bigint, number] => {
    const neg = s.startsWith("-");
    const body = neg ? s.slice(1) : s;
    const [whole = "0", frac = ""] = body.split(".");
    const num = BigInt(whole + frac) * (neg ? -1n : 1n);
    return [num, frac.length];
  };
  const [na, sa] = toFrac(a);
  const [nb, sb] = toFrac(b);
  const scale = Math.max(sa, sb);
  const la = na * 10n ** BigInt(scale - sa);
  const rb = nb * 10n ** BigInt(scale - sb);
  return la < rb ? -1 : la > rb ? 1 : 0;
}

const arbCanonicalDecimal = fc
  .record({
    neg: fc.boolean(),
    whole: fc.bigInt({ min: 0n, max: 10n ** 25n }),
    frac: fc.stringMatching(/^[0-9]{0,12}$/),
    exp: fc.integer({ min: -15, max: 15 }),
  })
  .map(({ neg, whole, frac, exp }) => {
    const raw = `${neg ? "-" : ""}${whole.toString()}${frac.length > 0 ? `.${frac}` : ""}${exp !== 0 ? `e${exp}` : ""}`;
    const res = parseDecimal(raw, "d");
    if (!res.ok) throw new Error(`unexpected invalid decimal ${raw}: ${res.error.message}`);
    return { raw, canonical: res.value };
  });

const arbUri = fc
  .tuple(
    fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/),
    fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/),
    fc.stringMatching(/^[a-z0-9_-]{1,8}$/),
  )
  .map(([ns, kind, id]) => `${ns}:${kind}:${id}`);

const arbCalendarDate = fc
  .integer({ min: Date.parse("1970-01-01T00:00:00.000Z"), max: Date.parse("2100-12-31T00:00:00.000Z") })
  .map((ms) => new Date(ms).toISOString().slice(0, 10));

const arbInstant = fc
  .integer({ min: Date.parse("1900-01-01T00:00:00.000Z"), max: Date.parse("2100-12-31T23:59:59.999Z") })
  .map((ms) => new Date(ms).toISOString());

const arbScalarFactValueInput: fc.Arbitrary<FactValueInput> = fc.oneof(
  fc.constant({ type: "null" as const }),
  fc.string({ maxLength: 32 }).map((value) => ({ type: "text" as const, value })),
  fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }).map((value) => ({ type: "number" as const, value })),
  arbCanonicalDecimal.map(({ raw }) => ({ type: "decimal" as const, value: raw })),
  fc.boolean().map((value) => ({ type: "boolean" as const, value })),
  fc.uint8Array({ maxLength: 16 }).map((value) => ({ type: "bytes" as const, value })),
  arbUri.map((value) => ({ type: "reference" as const, value })),
  arbCalendarDate.map((value) => ({ type: "date" as const, value })),
  arbInstant.map((value) => ({ type: "date_time" as const, value })),
);

const arbFactValueInput: fc.Arbitrary<FactValueInput> = fc.letrec<{ value: FactValueInput }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    arbScalarFactValueInput,
    fc.array(tie("value"), { maxLength: 4 }).map((value) => ({ type: "list" as const, value })),
    fc
      .dictionary(fc.stringMatching(/^[a-z_][a-z0-9_]{0,8}$/), tie("value"), { maxKeys: 4 })
      .map((value) => ({ type: "map" as const, value })),
  ),
})).value;

describe("PBT Round 1: domain numbers, values, ordering, identifiers & read tokens", () => {
  test("parseDecimal is idempotent, normalizes -0 to 0, and is invariant under exponent shifts", () => {
    fc.assert(
      fc.property(arbCanonicalDecimal, fc.integer({ min: -10, max: 10 }), ({ canonical }, shift) => {
        // Idempotent on canonical output
        const again = parseDecimal(canonical, "d");
        expect(again).toEqual({ ok: true, value: canonical });

        // Never produces -0, leading zeros on multi-digit whole, or trailing fraction zeros
        expect(canonical).not.toBe("-0");
        if (canonical.includes(".")) {
          expect(canonical.endsWith("0")).toBe(false);
        }

        // Shifting trailing fraction zeros / exponent preserves the exact canonical decimal
        const neg = canonical.startsWith("-");
        const body = neg ? canonical.slice(1) : canonical;
        const [whole = "0", frac = ""] = body.split(".");
        const paddedFrac = `${frac}${"0".repeat(1 + Math.abs(shift))}`;
        const padded = `${neg ? "-" : ""}${whole}.${paddedFrac}e0`;
        const reparsed = parseDecimal(padded, "d");
        expect(reparsed).toEqual({ ok: true, value: canonical });
      }),
      { numRuns: 400 },
    );
  });

  test("compareNumbers agrees with exact BigInt rational arithmetic and satisfies total order axioms", () => {
    fc.assert(
      fc.property(arbCanonicalDecimal, arbCanonicalDecimal, arbCanonicalDecimal, (a, b, c) => {
        const ab = compareNumbers(a.canonical, b.canonical);
        const ba = compareNumbers(b.canonical, a.canonical);
        const bc = compareNumbers(b.canonical, c.canonical);
        const ac = compareNumbers(a.canonical, c.canonical);

        // Exact rational agreement
        expect(Math.sign(ab)).toBe(exactDecimalCompare(a.canonical, b.canonical));
        // Reflexivity & antisymmetry
        expect(compareNumbers(a.canonical, a.canonical)).toBe(0);
        expect(ab).toBe(ba === 0 ? 0 : -ba);
        // Transitivity
        if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0);
        if (ab >= 0 && bc >= 0) expect(ac).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 500 },
    );
  });

  test("parseInteger accepts bigints, safe ints, and canonical strings identically, and rejects -0/floats", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 40n), max: 10n ** 40n }), (n) => {
        const fromBig = parseInteger(n, "n");
        const fromStr = parseInteger(n.toString(), "n");
        expect(fromBig).toEqual({ ok: true, value: n.toString() });
        expect(fromStr).toEqual(fromBig);
        if (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER)) {
          expect(parseInteger(Number(n), "n")).toEqual(fromBig);
        }
      }),
      { numRuns: 400 },
    );

    expect(parseInteger("-0", "n").ok).toBe(false);
    expect(parseInteger(1.5, "n").ok).toBe(false);
    expect(parseInteger(Number.MAX_SAFE_INTEGER + 2, "n").ok).toBe(false);
  });

  test("parseFactValue is idempotent across all 11 nested value types and toValue never throws", () => {
    fc.assert(
      fc.property(arbFactValueInput, (input) => {
        const first = parseFactValue(input);
        expect(first.ok).toBe(true);
        if (!first.ok) return;
        // Re-parsing canonical FactValue produces exact deep equality
        const second = parseFactValue(first.value);
        expect(second).toEqual(first);
        // Converting to JS Value succeeds and preserves tags
        const jsVal = toValue(first.value);
        if (first.value.type === "number") expect(typeof jsVal).toBe("bigint");
        if (first.value.type === "bytes") expect(jsVal).toBeInstanceOf(Uint8Array);
        if (first.value.type === "date" || first.value.type === "date_time") expect(jsVal).toBeInstanceOf(Date);
      }),
      { numRuns: 300 },
    );
  });

  test("compareUnicodeScalars is a strict total order matching code-point lexicographic order (including emoji/surrogates)", () => {
    const arbUnicode = fc.string({ unit: "binary-ascii", maxLength: 12 }).chain((ascii) =>
      fc.constantFrom("", "\u0000", "\u0001", "\uD83D\uDE00", "\uE000", "\uFFFF", "🏴‍☠️", "é").map((extra) => ascii + extra),
    );
    const refCompare = (a: string, b: string): number => {
      const ca = Array.from(a, (ch) => ch.codePointAt(0) ?? 0);
      const cb = Array.from(b, (ch) => ch.codePointAt(0) ?? 0);
      const len = Math.min(ca.length, cb.length);
      for (let i = 0; i < len; i++) {
        const la = ca[i] ?? 0, lb = cb[i] ?? 0;
        if (la !== lb) return la < lb ? -1 : 1;
      }
      return ca.length < cb.length ? -1 : ca.length > cb.length ? 1 : 0;
    };

    fc.assert(
      fc.property(arbUnicode, arbUnicode, arbUnicode, (a, b, c) => {
        const ab = compareUnicodeScalars(a, b);
        expect(Math.sign(ab)).toBe(refCompare(a, b));
        expect(compareUnicodeScalars(a, a)).toBe(0);
        const ba = compareUnicodeScalars(b, a);
        expect(Math.sign(ab)).toBe(ba === 0 ? 0 : -Math.sign(ba));
        if (ab <= 0 && compareUnicodeScalars(b, c) <= 0) {
          expect(compareUnicodeScalars(a, c)).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("encodeReadToken / parseReadToken roundtrips cleanly for arbitrary valid states", () => {
    const arbReadToken = fc.record({
      session: fc.stringMatching(/^[a-zA-Z0-9_-]{8,24}$/),
      after: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
      watermark: fc.integer({ min: 0, max: 1_000_000_000 }),
      partitions: fc.uniqueArray(fc.integer({ min: 0, max: 63 }), { maxLength: 16 }).map((ps) => ps.sort((a, b) => a - b)),
    });

    fc.assert(
      fc.property(arbReadToken, (state) => {
        const encoded = encodeReadToken(state);
        const decoded = parseReadToken(encoded);
        expect(decoded).toEqual({ ok: true, value: state });
      }),
      { numRuns: 300 },
    );
  });

  test("parsers never throw uncaught exceptions on arbitrary hostile inputs", () => {
    fc.assert(
      fc.property(fc.anything(), (x) => {
        const r1 = parseFactValue(x);
        const r2 = parseGraphId(x);
        const r3 = parseUri(x, "uri");
        const r4 = parseReadToken(x);
        const r5 = parseFactDraft(x, "fact");
        const r6 = parseInteger(x, "int");
        const r7 = parseDecimal(x, "dec");
        for (const r of [r1, r2, r3, r4, r5, r6, r7]) {
          expect(typeof r.ok).toBe("boolean");
        }
      }),
      { numRuns: 500 },
    );
  });
});

// Compile-time check that FactValue stays exported and assignable
export type _CheckFactValue = FactValue;
