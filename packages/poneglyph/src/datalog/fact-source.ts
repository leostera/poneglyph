import type { Uri } from "../domain/identifiers.js";
import type { BoundValue, DatalogValue } from "./value.js";

export type FactLookup = Readonly<{
  field: Uri;
  entity?: DatalogValue;
  value?: DatalogValue;
}>;

/** One active fact, or one item of a list fact: its entity, as a reference, and its value, typed. */
export type FactTuple = Readonly<{
  entity: BoundValue;
  value: BoundValue;
}>;

export type FactValueSetLookup = Readonly<{
  field: Uri;
  values: readonly DatalogValue[];
}>;

export interface FactSource {
  scan(lookup: FactLookup, signal?: AbortSignal): AsyncIterable<FactTuple>;
  // Match the requested value set with bounded scans while preserving the
  // source's fact bag. Callers may deduplicate inputs, but not scan rows.
  scanValues?(lookup: FactValueSetLookup, signal?: AbortSignal): AsyncIterable<FactTuple>;
  // Emit the bag product of each matching lookup tuple with every output-field
  // tuple of the same entity. The returned value is from the output field.
  scanEntityJoin?(lookup: FactLookup & Readonly<{value: DatalogValue}>, outputField: Uri, signal?: AbortSignal): AsyncIterable<FactTuple>;
}
