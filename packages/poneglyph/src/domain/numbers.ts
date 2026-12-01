// Numbers as Poneglyph keeps them: an integer of any size, and a decimal of any precision. Each has
// one canonical form, so equal numbers are equal strings, and a fact's identity is its number.
//
// An integer is its decimal digits: -?(0|[1-9][0-9]*), never -0. A decimal is written out, without
// an exponent: an integer part as above, then, when it has a fraction, a point and digits that do
// not end in 0. So 1.50 and 15e-1 are both 1.5. Two canonical forms compare without arithmetic, in
// time linear in their digits, whatever their size.

import { parsed, rejected, type ParseResult } from "./result.js";

/**
 * Digits a decimal may have once written out. A transaction's facts are at most 1,000,000 bytes of
 * JSON anyway; the bound stops "1e999999999" from being written out before that is checked.
 */
export const MAX_DECIMAL_DIGITS = 1_000_000;

const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const DECIMAL = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

/** An integer from a bigint, a safe integer, or its canonical digits. */
export function parseInteger(input: unknown, path: string): ParseResult<string> {
  if (typeof input === "bigint") return parsed(input.toString());
  if (typeof input === "number") {
    if (Number.isSafeInteger(input)) return parsed(String(input));
    return rejected(path, Number.isInteger(input)
      ? "past 2^53 a JavaScript number is not exact: pass a bigint, or the digits as a string"
      : "expected an integer, not a fraction: a decimal holds fractions");
  }
  if (typeof input !== "string" || !INTEGER.test(input) || input === "-0") {
    return rejected(path, 'expected an integer: a bigint, a safe integer, or its digits as a string, such as "-42"');
  }
  return parsed(input);
}

/** A decimal from a finite number, or a string in JSON's number syntax, in its canonical form. */
export function parseDecimal(input: unknown, path: string): ParseResult<string> {
  const text = typeof input === "string" ? input : typeof input === "number" && Number.isFinite(input) ? String(input) : null;
  const match = text === null ? null : DECIMAL.exec(text);
  if (match === null) {
    return rejected(path, 'expected a decimal: a finite number, or a string of digits with an optional point and exponent, such as "-12.50" or "1.5e-3"');
  }
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const all = whole + fraction;
  const leading = all.length - all.replace(/^0+/, "").length;
  const digits = all.slice(leading).replace(/0+$/, "");
  if (digits === "") return parsed("0");
  // The value is 0.<digits> × 10^point.
  const point = whole.length + Number(exponent) - leading;
  const written = point >= digits.length ? point : point > 0 ? digits.length : digits.length - point + 1;
  if (!(written <= MAX_DECIMAL_DIGITS)) return rejected(path, `a decimal cannot have more than ${MAX_DECIMAL_DIGITS} digits written out`);
  const magnitude = point >= digits.length
    ? digits + "0".repeat(point - digits.length)
    : point > 0
      ? `${digits.slice(0, point)}.${digits.slice(point)}`
      : `0.${"0".repeat(-point)}${digits}`;
  return parsed(sign === "-" ? `-${magnitude}` : magnitude);
}

/** Orders two canonical numbers, integers or decimals, by value. */
export function compareNumbers(left: string, right: string): number {
  const negative = left.startsWith("-");
  if (negative !== right.startsWith("-")) return negative ? -1 : 1;
  const order = compareMagnitudes(negative ? left.slice(1) : left, negative ? right.slice(1) : right);
  // Between negatives the larger magnitude is the smaller number; equal stays 0, not -0.
  return negative && order !== 0 ? -order : order;
}

function compareMagnitudes(left: string, right: string): number {
  const [leftWhole = "", leftFraction = ""] = left.split(".");
  const [rightWhole = "", rightFraction = ""] = right.split(".");
  if (leftWhole.length !== rightWhole.length) return leftWhole.length < rightWhole.length ? -1 : 1;
  if (leftWhole !== rightWhole) return leftWhole < rightWhole ? -1 : 1;
  // Canonical fractions do not end in 0, so a fraction that is a prefix of another is smaller.
  if (leftFraction === rightFraction) return 0;
  return leftFraction < rightFraction ? -1 : 1;
}
