// An independent model of a graph's facts, to check what an instance answers against: no
// production parser, evaluator or storage. A transaction applies its facts in order; a fact is
// active when its last write asserts it, retracting an inactive fact changes nothing, and a query of
// one field has a row per active fact and list item, so two sources asserting the same value give
// two rows.
//
// Values are one value however a write gave them, by this model's own rules rather than storage's:
// integers by BigInt, decimals as an unscaled BigInt and a scale, instants by Date. A row holds
// each value as the typed API returns it: integers as bigints, decimals as their written-out digits,
// instants and dates as Dates, bytes as Uint8Arrays.
import assert from "node:assert/strict";
import type { FactInput } from "../../../src/index.js";

export type Value = FactInput["value"];
/** A row as the typed API returns it. */
export type Row = Record<string, unknown>;

type Decimal = { unscaled: bigint; scale: number };

/** A decimal as (unscaled, scale), with no trailing zero and no negative scale: one per value. */
function decimal(input: string | number): Decimal {
  const text = typeof input === "number" ? String(input) : input;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  assert.ok(match, `the model writes decimals it can read: ${text}`);
  let unscaled = BigInt(`${match[1]}${match[2]}${match[3] ?? ""}`);
  let scale = (match[3] ?? "").length - Number(match[4] ?? "0");
  if (scale < 0) {
    unscaled *= 10n ** BigInt(-scale);
    scale = 0;
  }
  while (scale > 0 && unscaled % 10n === 0n) {
    unscaled /= 10n;
    scale--;
  }
  return unscaled === 0n ? { unscaled: 0n, scale: 0 } : { unscaled, scale };
}

function written({ unscaled, scale }: Decimal): string {
  const digits = (unscaled < 0n ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const magnitude = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return unscaled < 0n ? `-${magnitude}` : magnitude;
}

const instant = (input: string | Date): number => (input instanceof Date ? input.getTime() : Date.parse(input));

/** A value's identity: equal for equal values, however a write gave them. */
export function normalizeValue(value: Value): unknown {
  switch (value.type) {
    case "number": return ["number", BigInt(value.value).toString()];
    case "decimal": { const d = decimal(value.value); return ["decimal", d.unscaled.toString(), d.scale]; }
    case "date_time": return ["date_time", instant(value.value)];
    case "date": return ["date", value.value instanceof Date ? value.value.toISOString().slice(0, 10) : value.value];
    case "bytes": return ["bytes", [...value.value]];
    case "list": return ["list", value.value.map(normalizeValue)];
    case "map": return ["map", Object.entries(value.value).sort(([a], [b]) => unicodeOrder(a, b)).map(([key, item]) => [key, normalizeValue(item)])];
    case "null": return ["null"];
    default: return [value.type, value.value];
  }
}

/** A value as the typed API returns it. */
export function native(value: Value): unknown {
  switch (value.type) {
    case "null": return null;
    case "number": return BigInt(value.value);
    case "decimal": return written(decimal(value.value));
    case "date_time": return new Date(instant(value.value));
    case "date": return new Date(`${value.value instanceof Date ? value.value.toISOString().slice(0, 10) : value.value}T00:00:00.000Z`);
    case "bytes": return new Uint8Array([...value.value]);
    case "list": return value.value.map(native);
    case "map": return Object.fromEntries(Object.entries(value.value).map(([key, item]) => [key, native(item)]));
    default: return value.value;
  }
}

function unicodeOrder(a: string, b: string): number {
  const left = [...a].map((char) => char.codePointAt(0) ?? 0), right = [...b].map((char) => char.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const l = left[i] ?? 0, r = right[i] ?? 0;
    if (l !== r) return l - r;
  }
  return left.length - right.length;
}

export const items = (value: Value): readonly Value[] => (value.type === "list" ? value.value : [value]);

export function stable(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  if (value instanceof Date) return `date(${value.toISOString()})`;
  if (value instanceof Uint8Array) return `bytes(${[...value].join(",")})`;
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => unicodeOrder(a, b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function equalBag(actual: readonly unknown[], expected: readonly unknown[], label: string): void {
  assert.deepEqual(actual.map(stable).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), expected.map(stable).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), label);
}

const tuple = (fact: FactInput): string => stable([fact.source, fact.entity, fact.field, normalizeValue(fact.value)]);

export class Model {
  private readonly transactions = new Map<string, string>();
  private readonly active = new Map<string, FactInput>();

  /** Applies a stored transaction, once: the same transaction again must carry the same facts. */
  commit(txId: string, facts: readonly FactInput[]): void {
    const canonical = stable(facts.map((f) => [f.source, f.entity, f.field, normalizeValue(f.value), f.retraction ?? false]));
    const prior = this.transactions.get(txId);
    if (prior !== undefined) {
      assert.equal(prior, canonical, `${txId} came back with other facts`);
      return;
    }
    this.transactions.set(txId, canonical);
    for (const fact of facts) {
      if (fact.retraction === true) this.active.delete(tuple(fact));
      else this.active.set(tuple(fact), fact);
    }
  }

  isActive(fact: FactInput): boolean {
    return this.active.has(tuple(fact));
  }

  /** The rows of `field(Entity, Value)` over the entities `keep` accepts. */
  rows(field: string, keep: (entity: string) => boolean = () => true): Row[] {
    return [...this.active.values()]
      .filter((f) => f.field === field && keep(f.entity))
      .flatMap((f) => items(f.value).map((item) => ({ Entity: f.entity, Value: native(item) })));
  }
}
