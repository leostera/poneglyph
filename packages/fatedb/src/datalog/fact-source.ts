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

/** Every entity's tuples in one field: its id, then the tuples a scan by that entity gives, in that order. */
export type FieldIndex = ReadonlyMap<string, readonly FactTuple[]>;

export interface FactSource {
  scan(lookup: FactLookup, signal?: AbortSignal): AsyncIterable<FactTuple>;
  // The same tuples as `scan`, in the same order, all at once: what a source that reads them all
  // before yielding the first offers, so a caller pays one promise per scan, not one per tuple.
  scanAll?(lookup: FactLookup, signal?: AbortSignal): Promise<readonly FactTuple[]>;
  // A field's tuples by entity, read once, when that costs less than `lookups` scans by entity, or
  // when this source holds it already; else null, and the caller scans each entity. Each entity's
  // tuples are exactly those of a scan with it, in the same order.
  fieldIndex?(lookup: Readonly<{field: Uri; lookups: number}>, signal?: AbortSignal): Promise<FieldIndex | null>;
  // Match the requested value set with bounded scans while preserving the
  // source's fact bag. Callers may deduplicate inputs, but not scan rows.
  scanValues?(lookup: FactValueSetLookup, signal?: AbortSignal): AsyncIterable<FactTuple>;
  // Emit the bag product of each matching lookup tuple with every output-field
  // tuple of the same entity. The returned value is from the output field.
  scanEntityJoin?(lookup: FactLookup & Readonly<{value: DatalogValue}>, outputField: Uri, signal?: AbortSignal): AsyncIterable<FactTuple>;
}
