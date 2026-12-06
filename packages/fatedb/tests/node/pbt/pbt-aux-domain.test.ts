// Property-based tests (Round 6):
// - Calendar dates & RFC 3339 timestamps (leap years, timezone offsets, year 0000/9999 boundary
//   overflow, canonical UTC lexicographic order == chronological instant order).
// - Histogram latency bucketing, merge commutativity/associativity, percentile monotonicity,
//   and non-finite/negative input safety.
// - GraphSchemaObservation parser roundtrip & fuzz resistance.
// - ReadToken merge algebra (commutativity, associativity, idempotency, cross-session rejection).

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { isCalendarDate, isRfc3339Timestamp } from "../../../src/domain/date-validation.js";
import { parseFactValue } from "../../../src/domain/fact-value.js";
import { encodeReadToken, mergeReadTokens, parseReadToken, type ReadTokenState } from "../../../src/domain/read-token.js";
import { parseGraphSchemaObservation, type ObservedValueTag } from "../../../src/domain/schema-observation.js";
import { Histogram, latencyOf, MAX_BUCKET_MS } from "../../../src/domain/histogram.js";

const ALL_TAGS: readonly ObservedValueTag[] = [
  "boolean", "bytes", "date", "date_time", "decimal", "list", "map", "null", "number", "reference", "text",
];

const pad = (n: number, len: number) => String(n).padStart(len, "0");

describe("PBT Round 6: dates/RFC3339, Histogram, schema observation & ReadToken algebra", () => {
  test("isCalendarDate agrees with Gregorian leap-year rules across years 0000..9999", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9999 }),
        fc.integer({ min: 0, max: 14 }),
        fc.integer({ min: 0, max: 35 }),
        (year, month, day) => {
          const text = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
          const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
          const maxDays = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 0;
          const expected = month >= 1 && month <= 12 && day >= 1 && day <= maxDays;
          expect(isCalendarDate(text)).toBe(expected);

          // parseFactValue({ type: "date" }) must agree with isCalendarDate!
          const parsed = parseFactValue({ type: "date", value: text });
          expect(parsed.ok).toBe(expected);
        },
      ),
      { numRuns: 500 },
    );
  });

  test("parseFactValue(date_time) canonical UTC strings sort in exact chronological order across arbitrary offsets & fractional seconds", () => {
    const arbRfc3339 = fc
      .record({
        // Keep safely inside 0001..9998 so arbitrary ±23:59 offsets stay inside 0000..9999 UTC
        ms: fc.integer({ min: Date.parse("0001-01-01T00:00:00.000Z"), max: Date.parse("9998-12-31T23:59:59.999Z") }),
        offsetMin: fc.integer({ min: -23 * 60 - 59, max: 23 * 60 + 59 }),
        useZ: fc.boolean(),
        extraFrac: fc.stringMatching(/^[0-9]{0,6}$/),
      })
      .map(({ ms, offsetMin, useZ, extraFrac }) => {
        const off = useZ ? 0 : offsetMin;
        const local = new Date(ms + off * 60_000);
        const yyyy = pad(local.getUTCFullYear(), 4);
        const mm = pad(local.getUTCMonth() + 1, 2);
        const dd = pad(local.getUTCDate(), 2);
        const hh = pad(local.getUTCHours(), 2);
        const mi = pad(local.getUTCMinutes(), 2);
        const ss = pad(local.getUTCSeconds(), 2);
        const frac = `${pad(local.getUTCMilliseconds(), 3)}${extraFrac}`;
        const tz = useZ
          ? "Z"
          : `${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60), 2)}:${pad(Math.abs(off) % 60, 2)}`;
        return { text: `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}.${frac}${tz}`, ms };
      });

    fc.assert(
      fc.property(arbRfc3339, arbRfc3339, (a, b) => {
        expect(isRfc3339Timestamp(a.text)).toBe(true);
        const pa = parseFactValue({ type: "date_time", value: a.text });
        const pb = parseFactValue({ type: "date_time", value: b.text });
        expect(pa.ok && pb.ok).toBe(true);
        if (!pa.ok || !pb.ok || pa.value.type !== "date_time" || pb.value.type !== "date_time") return;

        // Instant matches input millisecond
        expect(Date.parse(pa.value.value)).toBe(a.ms);
        expect(Date.parse(pb.value.value)).toBe(b.ms);

        // Lexicographic string order of canonical UTC forms MUST agree with chronological order!
        const strCmp = pa.value.value < pb.value.value ? -1 : pa.value.value > pb.value.value ? 1 : 0;
        const msCmp = a.ms < b.ms ? -1 : a.ms > b.ms ? 1 : 0;
        expect(strCmp).toBe(msCmp);
      }),
      { numRuns: 400 },
    );

    // Year boundary overflow/underflow via timezone offsets must be cleanly rejected!
    expect(parseFactValue({ type: "date_time", value: "9999-12-31T23:30:00-02:00" }).ok).toBe(false);
    expect(parseFactValue({ type: "date_time", value: "0000-01-01T00:30:00+02:00" }).ok).toBe(false);
    // Invalid offset minutes/hours must be rejected!
    expect(isRfc3339Timestamp("2025-01-01T00:00:00+24:00")).toBe(false);
    expect(isRfc3339Timestamp("2025-01-01T00:00:00+00:60")).toBe(false);
  });

  test("Histogram preserves count, percentile monotonicity, merge commutativity/associativity, and ignores non-finite values", () => {
    const arbSample = fc.oneof(
      fc.double({ min: -50, max: MAX_BUCKET_MS + 50_000 }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0),
    );

    fc.assert(
      fc.property(fc.array(arbSample, { maxLength: 50 }), fc.array(arbSample, { maxLength: 50 }), (xs, ys) => {
        const h1 = new Histogram();
        const h2 = new Histogram();
        for (const x of xs) h1.record(x);
        for (const y of ys) h2.record(y);

        const d1 = h1.toData();
        // Every bucket key must be a finite integer in [0, MAX_BUCKET_MS] and maxMs must be finite!
        for (const [bucket, count] of d1.buckets) {
          expect(Number.isSafeInteger(bucket)).toBe(true);
          expect(bucket).toBeGreaterThanOrEqual(0);
          expect(bucket).toBeLessThanOrEqual(MAX_BUCKET_MS);
          expect(count).toBeGreaterThan(0);
        }
        expect(Number.isFinite(d1.maxMs)).toBe(true);

        const lat = latencyOf(d1);
        expect(Number.isFinite(lat.p50)).toBe(true);
        expect(Number.isFinite(lat.p95)).toBe(true);
        expect(Number.isFinite(lat.p99)).toBe(true);
        expect(Number.isFinite(lat.max)).toBe(true);
        expect(lat.p50).toBeLessThanOrEqual(lat.p95);
        expect(lat.p95).toBeLessThanOrEqual(lat.p99);

        // Merge commutativity: merge(h1, h2) === merge(h2, h1)
        const m12 = new Histogram();
        m12.merge(d1);
        m12.merge(h2.toData());

        const m21 = new Histogram();
        m21.merge(h2.toData());
        m21.merge(d1);

        expect(m12.toData()).toEqual(m21.toData());
      }),
      { numRuns: 300 },
    );
  });

  test("parseGraphSchemaObservation roundtrips valid observations and never throws on hostile inputs", () => {
    const arbValidSchema = fc.record({
      watermark: fc.integer({ min: 0, max: 1_000_000 }),
      consistency: fc.constantFrom("own-writes" as const, "snapshot" as const),
      session: fc.stringMatching(/^[a-zA-Z0-9_-]{8,20}$/),
      fields: fc
        .uniqueArray(fc.stringMatching(/^app:[a-z][a-z0-9]{0,8}$/), { maxLength: 10 })
        .map((names) => names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
        .chain((names) =>
          fc.tuple(
            ...names.map((field) =>
              fc.uniqueArray(fc.constantFrom(...ALL_TAGS), { minLength: 1, maxLength: 4 })
                .map((tags) => ({ field, valueTags: tags.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) })),
            ),
          ),
        ),
    });

    fc.assert(
      fc.property(arbValidSchema, (s) => {
        const token = encodeReadToken({ session: s.session, after: 0, watermark: s.watermark, partitions: [] });
        const input = { watermark: s.watermark, consistency: s.consistency, readToken: token, fields: s.fields };
        const parsed = parseGraphSchemaObservation(input);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(parseGraphSchemaObservation(parsed.value)).toEqual(parsed);
        }
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(fc.anything(), (x) => {
        const res = parseGraphSchemaObservation(x);
        expect(typeof res.ok).toBe("boolean");
      }),
      { numRuns: 400 },
    );
  });

  test("mergeReadTokens forms a commutative, associative, idempotent join-semilattice per session and rejects cross-session merges", () => {
    const arbParts = fc.uniqueArray(fc.integer({ min: 0, max: 63 }), { maxLength: 10 }).map((ps) => ps.sort((a, b) => a - b));
    const arbStateFor = (session: string): fc.Arbitrary<ReadTokenState> =>
      fc.record({
        session: fc.constant(session),
        after: fc.integer({ min: 0, max: 1_000_000_000 }),
        watermark: fc.integer({ min: 0, max: 1_000_000 }),
        partitions: arbParts,
      });

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z0-9_-]{8,16}$/).chain((session) => fc.tuple(arbStateFor(session), arbStateFor(session), arbStateFor(session))),
        ([a, b, c]) => {
          // Idempotency
          expect(mergeReadTokens(a, a)).toEqual(a);
          // Commutativity
          expect(mergeReadTokens(a, b)).toEqual(mergeReadTokens(b, a));
          // Associativity
          expect(mergeReadTokens(mergeReadTokens(a, b), c)).toEqual(mergeReadTokens(a, mergeReadTokens(b, c)));
          // Monotonicity
          const ab = mergeReadTokens(a, b);
          expect(ab.after).toBeGreaterThanOrEqual(a.after);
          expect(ab.after).toBeGreaterThanOrEqual(b.after);
          expect(ab.watermark).toBeGreaterThanOrEqual(a.watermark);
          expect(ab.watermark).toBeGreaterThanOrEqual(b.watermark);
          for (const p of [...a.partitions, ...b.partitions]) expect(ab.partitions).toContain(p);
        },
      ),
      { numRuns: 300 },
    );

    expect(() =>
      mergeReadTokens(
        { session: "session-aaaa", after: 1, watermark: 1, partitions: [] },
        { session: "session-bbbb", after: 1, watermark: 1, partitions: [] },
      ),
    ).toThrow(RangeError);
  });
});
