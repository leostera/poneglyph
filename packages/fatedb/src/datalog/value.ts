// Values as a query sees them (RFD0014). A query matches and compares a fact value by its text, or
// by its number: text, references, dates, instants, booleans and null are strings, as are bytes,
// maps and lists nested in lists, as JSON; numbers are integers, and decimals decimals. So a
// reference matches text with the same characters, and the literal true matches the boolean true.
//
// A value a fact gives a variable also keeps that fact value, typed, which is what answers return.
// A variable that several atoms match keeps the value of the first atom that binds it, in the order
// the query states them.

import type { FactValue } from "../domain/fact-value.js";
import { compareNumbers } from "../domain/numbers.js";
import { compareUnicodeScalars } from "../domain/string-order.js";

export type DatalogValue =
  | Readonly<{ type: "string"; value: string }>
  | Readonly<{ type: "integer"; value: string }>
  | Readonly<{ type: "decimal"; value: string }>;

/** A value a fact gave a variable: what it matches by, and the fact value it is. */
export type BoundValue = DatalogValue & Readonly<{ fact: FactValue }>;

export function stringValue(value: string): DatalogValue {
  return Object.freeze({ type: "string", value });
}

/** An integer, from its canonical digits. */
export function integerValue(digits: string): DatalogValue {
  return Object.freeze({ type: "integer", value: digits });
}

/** A decimal, from its canonical form. */
export function decimalValue(canonical: string): DatalogValue {
  return Object.freeze({ type: "decimal", value: canonical });
}

/** An entity or a source: a reference, matched by its text. */
export function referenceValue(id: string): BoundValue {
  return Object.freeze({ type: "string", value: id, fact: Object.freeze({ type: "reference", value: id }) });
}

/** What a fact value matches: its items, for a list; else itself. */
export function factValueToDatalogValues(value: FactValue): readonly BoundValue[] {
  if (value.type === "list") {
    return Object.freeze(value.value.map(boundValue));
  }
  return Object.freeze([boundValue(value)]);
}

/** A fact value, with what it matches by. Every tuple a scan reads makes some, so it allocates one object. */
export function boundValue(fact: FactValue): BoundValue {
  const value = matchText(fact);
  if (fact.type === "number") return Object.freeze({ type: "integer", value, fact });
  if (fact.type === "decimal") return Object.freeze({ type: "decimal", value, fact });
  return Object.freeze({ type: "string", value, fact });
}

function matchOf(fact: FactValue): DatalogValue {
  const value = matchText(fact);
  if (fact.type === "number") return Object.freeze({ type: "integer", value });
  if (fact.type === "decimal") return Object.freeze({ type: "decimal", value });
  return Object.freeze({ type: "string", value });
}

function matchType(value: FactValue): DatalogValue["type"] {
  return value.type === "number" ? "integer" : value.type === "decimal" ? "decimal" : "string";
}

function matchText(value: FactValue): string {
  switch (value.type) {
    case "null":
      return "null";
    case "text":
    case "reference":
    case "date":
    case "date_time":
    case "number":
    case "decimal":
      return value.value;
    case "boolean":
      return String(value.value);
    case "bytes":
      return JSON.stringify(value.value);
    case "list":
      return JSON.stringify(value.value.map(toSerdeValue));
    case "map":
      return JSON.stringify(canonicalMapEntries(value.value));
  }
}

function canonicalMapEntries(entries: Readonly<Record<string, FactValue>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entries)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, toSerdeValue(item)]),
  );
}

/** The item of a fact value that matched `match`: a list's first such item, or the value itself. */
export function matchedItem(value: FactValue, match: DatalogValue): FactValue {
  if (value.type !== "list") return value;
  return value.value.find((item) => sameDatalogValue(matchOf(item), match)) ?? value;
}

/** Whether two values match: the same kind, and the same text or number. An integer never matches a decimal. */
export function sameDatalogValue(left: DatalogValue, right: DatalogValue): boolean {
  return left.type === right.type && left.value === right.value;
}

/** Whether `=` holds: numbers by value, an integer and a decimal too; anything else as it matches. */
export function equalDatalogValues(left: DatalogValue, right: DatalogValue): boolean {
  return isNumber(left) && isNumber(right) ? compareNumbers(left.value, right.value) === 0 : sameDatalogValue(left, right);
}

/** Orders numbers by value, integers and decimals together, and strings by Unicode scalar; nothing else. */
export function compareDatalogValues(left: DatalogValue, right: DatalogValue): number | undefined {
  if (isNumber(left) && isNumber(right)) return compareNumbers(left.value, right.value);
  if (left.type === "string" && right.type === "string") return compareUnicodeScalars(left.value, right.value);
  return undefined;
}

const isNumber = (value: DatalogValue): boolean => value.type === "integer" || value.type === "decimal";

function toSerdeValue(value: FactValue): unknown {
  switch (value.type) {
    case "null":
      return { type: "null" };
    case "list":
      return { type: "list", value: value.value.map(toSerdeValue) };
    case "map":
      return { type: "map", value: canonicalMapEntries(value.value) };
    default:
      return { type: value.type, value: value.value };
  }
}
