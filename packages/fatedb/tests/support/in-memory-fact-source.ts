import type { FactDraft } from "../../src/domain/fact.js";
import type { Uri } from "../../src/domain/identifiers.js";
import { factValueToDatalogValues, referenceValue, sameDatalogValue, type DatalogValue } from "../../src/datalog/value.js";
import type { FactLookup, FactSource, FactTuple } from "../../src/datalog/fact-source.js";

export class InMemoryFactSource implements FactSource {
  readonly lookups: FactLookup[] = [];
  private readonly tuples: readonly Readonly<{ field: Uri; tuple: FactTuple }>[];

  constructor(facts: readonly FactDraft[]) {
    const tuples = facts.flatMap((fact) => factValueToDatalogValues(fact.value).map((value) => ({
      field: fact.field,
      tuple: Object.freeze({ entity: referenceValue(fact.entity), value }),
    })));
    this.tuples = Object.freeze(tuples);
  }

  async *scan(lookup: FactLookup, signal?: AbortSignal): AsyncGenerator<FactTuple> {
    // What the lookup matches by: a bound variable's value also carries its fact value.
    const match = (v: DatalogValue): DatalogValue => {
      switch (v.type) {
        case "string": return { type: "string", value: v.value };
        case "integer": return { type: "integer", value: v.value };
        case "decimal": return { type: "decimal", value: v.value };
      }
    };
    this.lookups.push(Object.freeze({
      field: lookup.field,
      ...(lookup.entity === undefined ? {} : { entity: match(lookup.entity) }),
      ...(lookup.value === undefined ? {} : { value: match(lookup.value) }),
    }));
    for (const row of this.tuples) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new DOMException("Scan aborted", "AbortError");
      }
      if (row.field !== lookup.field) continue;
      if (lookup.entity !== undefined && !sameDatalogValue(row.tuple.entity, lookup.entity)) continue;
      if (lookup.value !== undefined && !sameDatalogValue(row.tuple.value, lookup.value)) continue;
      yield row.tuple;
    }
  }
}
