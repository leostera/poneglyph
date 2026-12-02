import { describe, expect, it } from "vitest";
import { parseFactDrafts } from "../src/domain/fact.js";
import { parseFactValue, toValue, type FactValue } from "../src/domain/fact-value.js";
import { compareNumbers } from "../src/domain/numbers.js";
import { parseTransactionId, parseUri } from "../src/domain/identifiers.js";

function value<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

describe("strict fact and identifier parsing", () => {
  it("parses and freezes recursively tagged Rust-compatible values", () => {
    const factValue = value(parseFactValue({
      type: "map",
      value: {
        crew: { type: "list", value: [
          { type: "reference", value: "wiki:person:luffy" },
          { type: "text", value: "Straw Hat" },
        ] },
        active: { type: "boolean", value: true },
      },
    }));

    expect(factValue.type).toBe("map");
    if (factValue.type !== "map") throw new Error("expected a map");
    expect(Object.keys(factValue.value)).toEqual(["active", "crew"]);
    expect(Object.isFrozen(factValue)).toBe(true);
    expect(Object.isFrozen(factValue.value)).toBe(true);
  });

  it("sorts Unicode map keys by code point for stable serialized hashes", () => {
    const unicodeMap = value(parseFactValue({
      type: "map",
      value: {
        "𐀀": { type: "text", value: "supplementary" },
        "\uE000": { type: "text", value: "private-use" },
      },
    }));
    if (unicodeMap.type !== "map") throw new Error("expected a map");
    expect(Object.keys(unicodeMap.value)).toEqual(["\uE000", "𐀀"]);
  });

  it("rejects malformed values at the boundary with a useful path", () => {
    const invalid = parseFactValue({
      type: "list",
      value: [{ type: "bytes", value: [0, 256] }],
    });

    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error("invalid value was accepted");
    expect(invalid.error.path).toBe("value.value[0].value[1]");
  });

  it("keeps integers of any size, as their digits, from a bigint, a safe integer or a string", () => {
    const big = "9".repeat(400);
    expect(value(parseFactValue({ type: "number", value: big }))).toEqual({ type: "number", value: big });
    expect(value(parseFactValue({ type: "number", value: -(2n ** 100n) }))).toEqual({ type: "number", value: "-1267650600228229401496703205376" });
    expect(value(parseFactValue({ type: "number", value: -0 }))).toEqual({ type: "number", value: "0" });
    for (const bad of ["01", "-0", "+1", "1.0", "1e3", 2 ** 53, 1.5, Number.NaN, null]) {
      expect(parseFactValue({ type: "number", value: bad }).ok, String(bad)).toBe(false);
    }
  });

  it("keeps decimals of any precision in one written-out form, so equal decimals are one value", () => {
    const decimal = (input: unknown): string => {
      const parsed = value(parseFactValue({ type: "decimal", value: input }));
      if (parsed.type !== "decimal") throw new Error("expected decimal");
      return parsed.value;
    };
    expect(["1.50", "15e-1", "1.5", 1.5, "0.15E1"].map(decimal)).toEqual(["1.5", "1.5", "1.5", "1.5", "1.5"]);
    expect(["0", "-0.000", "0e10", -0].map(decimal)).toEqual(["0", "0", "0", "0"]);
    expect(decimal("-120")).toBe("-120");
    expect(decimal(1e21)).toBe("1000000000000000000000");
    expect(decimal(5e-7)).toBe("0.0000005");
    expect(decimal("0.1000000000000000000000000000001")).toBe("0.1000000000000000000000000000001");
    for (const bad of ["1.", ".5", "01.5", "1e", "NaN", Infinity, "1e1000001", "1e-1000000", true]) {
      expect(parseFactValue({ type: "decimal", value: bad }).ok, String(bad)).toBe(false);
    }
  });

  it("orders integers and decimals by value, whatever their size", () => {
    const sorted = ["-10", "-1.5", "-1.25", "0", "0.5", "0.51", "0.6", "2", "10", "10.01", "9".repeat(30)];
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      if (a === undefined) continue;
      for (let j = 0; j < sorted.length; j++) {
        const b = sorted[j];
        if (b === undefined) continue;
        expect(Math.sign(compareNumbers(a, b)), `${a} vs ${b}`).toBe(Math.sign(i - j));
      }
    }
  });

  it("validates calendar dates, and keeps instants in UTC to the millisecond, from a Date or RFC 3339", () => {
    expect(parseFactValue({ type: "date", value: "2024-02-29" }).ok).toBe(true);
    expect(parseFactValue({ type: "date", value: "2023-02-29" }).ok).toBe(false);
    expect(value(parseFactValue({ type: "date", value: new Date("1997-07-22T23:30:00-02:00") }))).toEqual({ type: "date", value: "1997-07-23" });
    const instant = (input: unknown) => value(parseFactValue({ type: "date_time", value: input }));
    expect(instant("2026-07-03T10:12:00+00:00")).toEqual({ type: "date_time", value: "2026-07-03T10:12:00.000Z" });
    expect(instant("1997-07-22T09:00:00+09:00")).toEqual({ type: "date_time", value: "1997-07-22T00:00:00.000Z" });
    expect(instant("1997-07-22T00:00:00.1239Z")).toEqual({ type: "date_time", value: "1997-07-22T00:00:00.123Z" });
    expect(instant(new Date(Date.UTC(1997, 6, 22)))).toEqual({ type: "date_time", value: "1997-07-22T00:00:00.000Z" });
    for (const bad of ["1997-07-22T00:00:00", "9999-12-31T23:30:00-01:00", "0000-01-01T00:30:00+01:00", new Date(Number.NaN), 0]) {
      expect(parseFactValue({ type: "date_time", value: bad }).ok, String(bad)).toBe(false);
    }
  });

  it("returns each value as the JavaScript value that holds it, which a write takes back as the same value", () => {
    const facts: FactValue[] = [
      { type: "null" }, { type: "text", value: "Luffy" }, { type: "reference", value: "op:character:luffy" },
      { type: "number", value: "3000000000000000000000" }, { type: "decimal", value: "0.1" }, { type: "boolean", value: false },
      { type: "date", value: "1997-07-22" }, { type: "date_time", value: "1997-07-22T00:00:00.000Z" }, { type: "bytes", value: [80, 79] },
      { type: "list", value: [{ type: "number", value: "1" }] }, { type: "map", value: { bounty: { type: "number", value: "3000000000" } } },
    ];
    const natives = facts.map(toValue);
    expect(natives.slice(0, 6)).toEqual([null, "Luffy", "op:character:luffy", 3000000000000000000000n, "0.1", false]);
    expect(natives[6]).toEqual(new Date("1997-07-22T00:00:00.000Z"));
    expect(natives[7]).toEqual(new Date("1997-07-22T00:00:00.000Z"));
    expect(natives[8]).toEqual(new Uint8Array([80, 79]));
    expect(natives[9]).toEqual([1n]);
    const mapNative = natives[10];
    expect(typeof mapNative === "object" && mapNative !== null ? { ...mapNative } : null).toEqual({ bounty: 3000000000n });
    const back = (fact: FactValue, native: unknown): FactValue => {
      if (fact.type === "list") {
        if (!Array.isArray(native)) throw new Error("expected array");
        return { type: "list", value: fact.value.map((item, i) => back(item, native[i])) };
      }
      if (fact.type === "map") {
        if (typeof native !== "object" || native === null) throw new Error("expected object");
        return { type: "map", value: Object.fromEntries(Object.entries(fact.value).map(([k, item]) => [k, back(item, Reflect.get(native, k))])) };
      }
      return value(parseFactValue(fact.type === "null" ? { type: "null" } : { type: fact.type, value: native }));
    };
    expect(facts.map((fact, i) => back(fact, natives[i]))).toEqual(facts);
  });

  it("distinguishes URIs and transaction IDs", () => {
    expect(value(parseUri("wiki:person:luffy"))).toBe("wiki:person:luffy");
    expect(value(parseTransactionId("poneglyph:tx:7"))).toBe("poneglyph:tx:7");
    expect(parseUri("not-a-uri").ok).toBe(false);
    expect(parseUri(`wiki:${"x".repeat(2_045)}`).ok).toBe(false);
    expect(parseTransactionId(`poneglyph:tx:${"x".repeat(256)}`).ok).toBe(false);
  });

  it("parses a transaction's facts, where a missing retraction asserts", () => {
    const facts = value(parseFactDrafts([{
      source: "agent:wiki-import",
      entity: "wiki:crew:straw-hats",
      field: "wiki:crew:name",
      value: { type: "text", value: "Straw Hat Pirates" },
    }]));
    expect(facts[0].retraction).toBe(false);
    expect(Object.isFrozen(facts)).toBe(true);
    expect(parseFactDrafts([]).ok).toBe(false);
    expect(parseFactDrafts([{ source: "agent:x", entity: "e:x", field: "f:x", value: { type: "null" }, retraction: "no" }]).ok).toBe(false);
  });
});
