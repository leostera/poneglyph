// A fact's value: tagged with its type, in one canonical form per value, as storage keeps it and
// JSON carries it (RFD0014). Writes may give a value's payload as the JavaScript value that holds it,
// such as a bigint or a Date; the typed API returns each value as that JavaScript value (`toValue`).
// A value's type is its own: no schema changes how it is stored or returned (RFD0013).

import { isCalendarDate, isRfc3339Timestamp } from "./date-validation.js";
import { parseDecimal, parseInteger } from "./numbers.js";
import { compareUnicodeScalars } from "./string-order.js";
import { parseUri } from "./identifiers.js";
import { isRecord, parsed, rejected, type ParseResult } from "./result.js";

export type FactValue =
  | Readonly<{ type: "null" }>
  | Readonly<{ type: "text"; value: string }>
  /** An integer of any size, as its digits. */
  | Readonly<{ type: "number"; value: string }>
  /** A decimal of any precision, written out: "-12.5", never "-12.50" or "-125e-1". */
  | Readonly<{ type: "decimal"; value: string }>
  | Readonly<{ type: "boolean"; value: boolean }>
  | Readonly<{ type: "bytes"; value: readonly number[] }>
  | Readonly<{ type: "reference"; value: string }>
  /** A calendar date, YYYY-MM-DD. */
  | Readonly<{ type: "date"; value: string }>
  /** An instant, in UTC to the millisecond: YYYY-MM-DDTHH:MM:SS.sssZ. */
  | Readonly<{ type: "date_time"; value: string }>
  | Readonly<{ type: "list"; value: readonly FactValue[] }>
  | Readonly<{ type: "map"; value: Readonly<Record<string, FactValue>> }>;

/** A value as a write may give it: a fact value, or one whose payload is the JavaScript value `toValue` returns. */
export type FactValueInput =
  | Readonly<{ type: "null"; value?: null }>
  | Readonly<{ type: "text"; value: string }>
  | Readonly<{ type: "number"; value: bigint | number | string }>
  | Readonly<{ type: "decimal"; value: number | string }>
  | Readonly<{ type: "boolean"; value: boolean }>
  | Readonly<{ type: "bytes"; value: Uint8Array | readonly number[] }>
  | Readonly<{ type: "reference"; value: string }>
  | Readonly<{ type: "date"; value: Date | string }>
  | Readonly<{ type: "date_time"; value: Date | string }>
  | Readonly<{ type: "list"; value: readonly FactValueInput[] }>
  | Readonly<{ type: "map"; value: Readonly<Record<string, FactValueInput>> }>;

/**
 * A fact value as JavaScript holds it, which the typed API returns: text, references and decimals
 * are strings (JavaScript has no decimal that keeps every digit), numbers bigints, booleans
 * booleans, dates and instants Dates (a date is its midnight in UTC), bytes Uint8Arrays, lists
 * arrays and maps objects.
 */
export type Value = null | string | bigint | boolean | Date | Uint8Array | ValueList | ValueMap;
// Interfaces, not inline types, so the RPC stub types of workers-types can map the recursion lazily.
export interface ValueList extends ReadonlyArray<Value> {}
export interface ValueMap { readonly [key: string]: Value }

export function toValue(value: FactValue): Value {
  switch (value.type) {
    case "null":
      return null;
    case "text":
    case "reference":
    case "decimal":
      return value.value;
    case "number":
      return BigInt(value.value);
    case "boolean":
      return value.value;
    case "date":
      return new Date(`${value.value}T00:00:00.000Z`);
    case "date_time":
      return new Date(value.value);
    case "bytes":
      return Uint8Array.from(value.value);
    case "list":
      return value.value.map(toValue);
    case "map": {
      const pairs: [string, Value][] = [];
      for (const [key, item] of Object.entries(value.value)) pairs.push([key, toValue(item)]);
      return Object.fromEntries(pairs);
    }
  }
}

const MAX_VALUE_DEPTH = 64;
/** Instants and dates are kept from the year 0000 to 9999 in UTC, where their text sorts in time order. */
const FIRST_INSTANT = Date.parse("0000-01-01T00:00:00.000Z");
const LAST_INSTANT = Date.parse("9999-12-31T23:59:59.999Z");

export function parseFactValue(input: unknown, path = "value"): ParseResult<FactValue> {
  return parseAtDepth(input, path, 0);
}

function parseAtDepth(input: unknown, path: string, depth: number): ParseResult<FactValue> {
  if (depth > MAX_VALUE_DEPTH) {
    return rejected(path, `fact values cannot be nested more than ${MAX_VALUE_DEPTH} levels`);
  }
  if (!isRecord(input) || typeof input["type"] !== "string") {
    return rejected(path, "expected a tagged fact value");
  }

  switch (input["type"]) {
    case "null":
      if (input["value"] !== undefined && input["value"] !== null) {
        return rejected(`${path}.value`, "null values cannot carry a payload");
      }
      return parsed(Object.freeze({ type: "null" }));
    case "text":
      return typeof input["value"] === "string"
        ? parsed(Object.freeze({ type: "text", value: input["value"] }))
        : rejected(`${path}.value`, "expected a string for text");
    case "number": {
      const number = parseInteger(input["value"], `${path}.value`);
      return number.ok
        ? parsed(Object.freeze({ type: "number", value: number.value }))
        : number;
    }
    case "decimal": {
      const decimal = parseDecimal(input["value"], `${path}.value`);
      return decimal.ok
        ? parsed(Object.freeze({ type: "decimal", value: decimal.value }))
        : decimal;
    }
    case "boolean":
      return typeof input["value"] === "boolean"
        ? parsed(Object.freeze({ type: "boolean", value: input["value"] }))
        : rejected(`${path}.value`, "expected a boolean");
    case "bytes":
      return parseBytes(input["value"], `${path}.value`);
    case "reference": {
      const uri = parseUri(input["value"], `${path}.value`);
      return uri.ok
        ? parsed(Object.freeze({ type: "reference", value: uri.value }))
        : uri;
    }
    case "date":
      return parseDate(input["value"], `${path}.value`);
    case "date_time":
      return parseDateTime(input["value"], `${path}.value`);
    case "list":
      return parseList(input["value"], `${path}.value`, depth);
    case "map":
      return parseMap(input["value"], `${path}.value`, depth);
    default:
      return rejected(`${path}.type`, `unsupported fact value tag: ${input["type"]}`);
  }
}

function parseBytes(input: unknown, path: string): ParseResult<FactValue> {
  if (input instanceof Uint8Array) {
    return parsed(Object.freeze({ type: "bytes", value: Object.freeze(Array.from(input)) }));
  }
  if (!Array.isArray(input)) {
    return rejected(path, "expected a Uint8Array or an array of byte values");
  }

  const bytes: number[] = [];
  for (const [index, byte] of input.entries()) {
    if (typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      return rejected(`${path}[${index}]`, "expected an integer between 0 and 255");
    }
    bytes.push(byte);
  }

  return parsed(Object.freeze({ type: "bytes", value: Object.freeze(bytes) }));
}

/** A calendar date; from a Date, its day in UTC. */
function parseDate(input: unknown, path: string): ParseResult<FactValue> {
  if (input instanceof Date) {
    const instant = input.getTime();
    if (!(instant >= FIRST_INSTANT && instant <= LAST_INSTANT)) return rejected(path, "expected a valid Date from the year 0000 to 9999 in UTC");
    return parsed(Object.freeze({ type: "date", value: new Date(instant).toISOString().slice(0, 10) }));
  }
  if (typeof input !== "string" || !isCalendarDate(input)) {
    return rejected(path, "expected a Date, or a valid calendar date in YYYY-MM-DD form");
  }

  return parsed(Object.freeze({ type: "date", value: input }));
}

/**
 * An instant, kept in UTC to the millisecond, as a Date holds it: a Date read back writes back as
 * the same value. The offset a timestamp was written with, and digits below a millisecond, are not kept.
 */
function parseDateTime(input: unknown, path: string): ParseResult<FactValue> {
  const instant = input instanceof Date ? input.getTime() : typeof input === "string" && isRfc3339Timestamp(input) ? Date.parse(input) : Number.NaN;
  if (Number.isNaN(instant)) {
    return rejected(path, 'expected a Date, or an RFC 3339 timestamp with a timezone, such as "1997-07-22T09:00:00+09:00"');
  }
  if (!(instant >= FIRST_INSTANT && instant <= LAST_INSTANT)) return rejected(path, "expected an instant from the year 0000 to 9999 in UTC");

  return parsed(Object.freeze({ type: "date_time", value: new Date(instant).toISOString() }));
}

function parseList(input: unknown, path: string, depth: number): ParseResult<FactValue> {
  if (!Array.isArray(input)) {
    return rejected(path, "expected an array of fact values");
  }

  const values: FactValue[] = [];
  for (const [index, item] of input.entries()) {
    const value = parseAtDepth(item, `${path}[${index}]`, depth + 1);
    if (!value.ok) return value;
    values.push(value.value);
  }

  return parsed(Object.freeze({ type: "list", value: Object.freeze(values) }));
}

function parseMap(input: unknown, path: string, depth: number): ParseResult<FactValue> {
  if (!isRecord(input)) {
    return rejected(path, "expected an object of fact values");
  }

  const entries = Object.entries(input).sort(([left], [right]) => compareUnicodeScalars(left, right));
  const pairs: [string, FactValue][] = [];
  for (const [key, item] of entries) {
    const value = parseAtDepth(item, `${path}.${key}`, depth + 1);
    if (!value.ok) return value;
    pairs.push([key, value.value]);
  }
  const values: Record<string, FactValue> = Object.fromEntries(pairs);

  return parsed(Object.freeze({ type: "map", value: Object.freeze(values) }));
}
