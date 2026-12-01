// An independent model of a graph's facts, to check what an instance answers against: no
// production parser, evaluator or storage. A transaction applies its facts in order; a fact is
// active when its last write asserts it, retracting an inactive fact changes nothing, and a query of
// one field has a row per active fact and list item, so two sources asserting the same value give
// two rows.
import assert from "node:assert/strict";
import type { FactInput } from "../../src/index.js";

export type Value = FactInput["value"];
export type BindingValue = { type: "string" | "integer"; value: string };
export type Row = Record<string, BindingValue>;

export function normalizeValue(value: Value): Value {
  switch (value.type) {
    case "number": return { type: "number", value: BigInt(value.value).toString() };
    case "list": return { type: "list", value: value.value.map(normalizeValue) };
    case "map": return { type: "map", value: Object.fromEntries(Object.entries(value.value).sort(([a], [b]) => unicodeOrder(a, b)).map(([key, item]) => [key, normalizeValue(item)])) };
    case "null": return { type: "null" };
    default: return structuredClone(value);
  }
}

function unicodeOrder(a: string, b: string): number {
  const left = [...a].map((char) => char.codePointAt(0)!), right = [...b].map((char) => char.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
}

export function scalar(value: Value): BindingValue {
  if (value.type === "number") return { type: "integer", value: BigInt(value.value).toString() };
  if (value.type === "null") return { type: "string", value: "null" };
  if (value.type === "map" || value.type === "list" || value.type === "bytes") return { type: "string", value: JSON.stringify(value.value) };
  return { type: "string", value: String(value.value) };
}

export const items = (value: Value): readonly Value[] => (value.type === "list" ? value.value : [value]);

export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => unicodeOrder(a, b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function equalBag(actual: readonly unknown[], expected: readonly unknown[], label: string): void {
  assert.deepEqual(actual.map(stable).sort(), expected.map(stable).sort(), label);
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
      .flatMap((f) => items(f.value).map((item) => ({ Entity: { type: "string" as const, value: f.entity }, Value: scalar(item) })));
  }
}
