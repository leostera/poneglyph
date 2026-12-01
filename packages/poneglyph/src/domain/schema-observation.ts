// The schema a graph shows: the fields its active facts use, and the tags of their values, at one
// read. It is observed: a graph registers nothing. What a graph declares of its fields and classes
// is facts in the schema:* vocabulary (vocabulary.ts), read apart from this.

import type { FactValue } from "./fact-value.js";
import { parseUri } from "./identifiers.js";
import { parseConsistency, parseReadToken, type Consistency, type ReadToken } from "./read-token.js";
import { isRecord, rejected, type ParseResult } from "./result.js";

export type ObservedValueTag = FactValue["type"];
export type ObservedField = Readonly<{
  field: string;
  /** Ascending. */
  valueTags: readonly ObservedValueTag[];
}>;
export type GraphSchemaObservation = Readonly<{
  /** Every write in an epoch at or below this one is reflected, with the caller's own writes above it. */
  watermark: number;
  consistency: Consistency;
  readToken: ReadToken;
  /** Ascending by field. */
  fields: readonly ObservedField[];
}>;

/** Fields one schema answer lists, at most. */
export const MAX_SCHEMA_FIELDS = 10_000;

const VALUE_TAGS: ReadonlySet<string> = new Set([
  "null", "text", "number", "decimal", "boolean", "bytes", "reference", "date", "date_time", "list", "map",
]);

export function parseGraphSchemaObservation(input: unknown): ParseResult<GraphSchemaObservation> {
  if (!isRecord(input)) return rejected("schema", "expected an observed graph schema object");
  const watermark = input["watermark"];
  if (!Number.isSafeInteger(watermark) || (watermark as number) < 0) return rejected("schema.watermark", "expected a non-negative watermark");
  const consistency = parseConsistency(input["consistency"], "schema.consistency");
  if (!consistency.ok || input["consistency"] === undefined) return rejected("schema.consistency", "expected own-writes or snapshot");
  const readToken = parseReadToken(input["readToken"], "schema.readToken");
  if (!readToken.ok) return readToken;

  const rawFields = input["fields"];
  if (!Array.isArray(rawFields) || rawFields.length > MAX_SCHEMA_FIELDS) return rejected("schema.fields", "expected a bounded observed field list");
  const fields: ObservedField[] = [];
  for (const [index, rawField] of rawFields.entries()) {
    if (!isRecord(rawField)) return rejected(`schema.fields[${index}]`, "expected an observed field object");
    const field = parseUri(rawField["field"], `schema.fields[${index}].field`);
    if (!field.ok || field.value !== rawField["field"]) return rejected(`schema.fields[${index}].field`, "expected a canonical field identifier");
    const previous = fields.at(-1)?.field;
    if (previous !== undefined && !(previous < field.value)) return rejected(`schema.fields[${index}].field`, "fields must be unique and ascending");
    const rawTags = rawField["valueTags"];
    if (!Array.isArray(rawTags) || rawTags.length === 0) return rejected(`schema.fields[${index}].valueTags`, "expected at least one observed value tag");
    const tags: ObservedValueTag[] = [];
    for (const [tagIndex, rawTag] of rawTags.entries()) {
      const previousTag = tags.at(-1);
      if (typeof rawTag !== "string" || !VALUE_TAGS.has(rawTag) || (previousTag !== undefined && !(previousTag < rawTag))) {
        return rejected(`schema.fields[${index}].valueTags[${tagIndex}]`, "expected unique, ascending FactValue tags");
      }
      tags.push(rawTag as ObservedValueTag);
    }
    fields.push(Object.freeze({ field: field.value, valueTags: Object.freeze(tags) }));
  }
  return {
    ok: true,
    value: Object.freeze({
      watermark: watermark as number,
      consistency: consistency.value,
      readToken: input["readToken"] as ReadToken,
      fields: Object.freeze(fields),
    }),
  };
}
