import type { FactLookup, FactSource, FactTuple } from "../../../src/datalog/fact-source.js";
import { factValueToDatalogValues, referenceValue, sameDatalogValue, type BoundValue } from "../../../src/datalog/value.js";
import type { IndexedFact } from "../../../src/storage/facts.js";

/** The evaluator's view of a set of active facts, all in memory: the oracle the index is tested against. */
export class ActiveFacts implements FactSource {
  private readonly byField = new Map<string, { entity: BoundValue; values: readonly BoundValue[] }[]>();

  constructor(active: Iterable<IndexedFact>) {
    for (const f of active) {
      const rows = this.byField.get(f.field) ?? [];
      rows.push({ entity: referenceValue(f.entity), values: factValueToDatalogValues(f.value) });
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

