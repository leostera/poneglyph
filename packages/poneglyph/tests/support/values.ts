import type { FactValue } from "../../src/domain/fact-value.js";

/** A row value's text, for tests that compare text: a string-valued fact value's string, else null. */
export function textOf(value: FactValue | undefined): string | null {
  if (value === undefined) return null;
  switch (value.type) {
    case "text":
    case "reference":
    case "number":
    case "decimal":
    case "date":
    case "date_time":
      return value.value;
    default:
      return null;
  }
}
