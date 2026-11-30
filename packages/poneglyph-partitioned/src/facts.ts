// Facts as the index holds them, and how a read turns them into the graph's state.
//
// A tuple (source, entity, field, value) is active when its last write in key order asserts it
// (RFD0008, "Retraction and limits"): retracting an inactive tuple does nothing.

import type { FactDraft } from "../../poneglyph/src/domain/fact.js";
import type { FactValue } from "../../poneglyph/src/domain/fact-value.js";
import type { FactLookup, FactSource, FactTuple } from "../../poneglyph/src/datalog/fact-source.js";
import { factValueToDatalogValues, sameDatalogValue, stringValue, type DatalogValue } from "../../poneglyph/src/datalog/value.js";
import { hash32, type Key } from "./keys.ts";

/** One fact of one transaction, at the transaction's key; `index` is its place in the transaction. */
export type IndexedFact = Readonly<{
  ts: number;
  partition: number;
  offset: number;
  index: number;
  source: string;
  entity: string;
  field: string;
  value: FactValue;
  retraction: boolean;
}>;

/** A stored transaction, as partitions hand it to the indexer and to tail reads. */
export type StoredTx = Readonly<{ txId: string; key: Key; session: string; facts: readonly FactDraft[] }>;

export function factsOf(tx: StoredTx): IndexedFact[] {
  return tx.facts.map((f, index) => ({
    ts: tx.key.ts, partition: tx.key.partition, offset: tx.key.offset, index,
    source: f.source, entity: f.entity, field: f.field, value: f.value, retraction: f.retraction,
  }));
}

export function compareFacts(a: IndexedFact, b: IndexedFact): number {
  return a.ts - b.ts || a.partition - b.partition || a.offset - b.offset || a.index - b.index;
}

/** Facts sorted the way segments keep them: by field, entity, value, source, then key. */
export function compareForSegment(a: IndexedFact, b: IndexedFact): number {
  return cmp(a.field, b.field) || cmp(a.entity, b.entity) || cmp(canonicalValue(a.value), canonicalValue(b.value)) || cmp(a.source, b.source) || compareFacts(a, b);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A value's identity: map keys in sorted order, so equal maps are one tuple. */
export function canonicalValue(value: FactValue): string {
  return JSON.stringify(canonical(value));
}

function canonical(value: FactValue): unknown {
  switch (value.type) {
    case "list": return { type: "list", value: value.value.map(canonical) };
    case "map": return { type: "map", value: Object.keys(value.value).sort().map((k) => [k, canonical(value.value[k]!)]) };
    case "null": return { type: "null" };
    default: return { type: value.type, value: value.value };
  }
}

export function tupleKey(f: Pick<IndexedFact, "source" | "entity" | "field" | "value">): string {
  return JSON.stringify([f.source, f.entity, f.field, canonicalValue(f.value)]);
}

/** Each tuple's last write in key order, retractions included. */
export function lastWrites(facts: Iterable<IndexedFact>): IndexedFact[] {
  const last = new Map<string, IndexedFact>();
  for (const f of facts) {
    const k = tupleKey(f), prior = last.get(k);
    if (prior === undefined || compareFacts(prior, f) < 0) last.set(k, f);
  }
  return [...last.values()];
}

/** The active facts among these writes: each tuple whose last write in key order asserts it. */
export function resolveActive(facts: Iterable<IndexedFact>): IndexedFact[] {
  return lastWrites(facts).filter((f) => !f.retraction);
}

export function bucketOf(field: string, buckets: number): number {
  return hash32(field) % buckets;
}

/** The evaluator's view of a set of active facts, all in memory: the oracle the index is tested against. */
export class ActiveFacts implements FactSource {
  private readonly byField = new Map<string, { entity: DatalogValue; values: readonly DatalogValue[] }[]>();

  constructor(active: Iterable<IndexedFact>) {
    for (const f of active) {
      const rows = this.byField.get(f.field) ?? [];
      rows.push({ entity: stringValue(f.entity), values: factValueToDatalogValues(f.value) });
      this.byField.set(f.field, rows);
    }
  }

  async *scan(lookup: FactLookup): AsyncIterable<FactTuple> {
    for (const row of this.byField.get(lookup.field) ?? []) {
      if (lookup.entity !== undefined && !sameDatalogValue(row.entity, lookup.entity)) continue;
      for (const value of row.values) {
        if (lookup.value !== undefined && !sameDatalogValue(value, lookup.value)) continue;
        yield { entity: row.entity, value };
      }
    }
  }
}

// Segments store facts as arrays, about half the bytes of objects.
export type WireFact = [number, number, number, number, string, string, string, FactValue, 0 | 1];

export function toWire(f: IndexedFact): WireFact {
  return [f.ts, f.partition, f.offset, f.index, f.source, f.entity, f.field, f.value, f.retraction ? 1 : 0];
}

export function fromWire(w: unknown): IndexedFact {
  if (!Array.isArray(w) || w.length !== 9) throw new Error("segment fact is not a 9-element array");
  const [ts, partition, offset, index, source, entity, field, value, retraction] = w as WireFact;
  if (![ts, partition, offset, index].every(Number.isSafeInteger) || typeof source !== "string" || typeof entity !== "string" || typeof field !== "string") {
    throw new Error("segment fact has invalid fields");
  }
  return { ts, partition, offset, index, source, entity, field, value, retraction: retraction === 1 };
}
