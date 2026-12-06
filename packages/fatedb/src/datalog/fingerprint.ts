// Canonical Datalog query fingerprinting: parses a query and replaces every literal constant with
// `?` so calls that differ only in their constants roll up into a single query shape.

import type { BuiltinClause, FactClause, Term } from "./ast.js";
import { parseDatalogQuery } from "./parser.js";

const BARE_PREDICATE = /^[a-z][A-Za-z0-9:_.-]*$/;
const INFIX_BUILTINS: ReadonlySet<string> = new Set(["=", "<", "<=", ">", ">="]);
const MAX_EXAMPLE_LENGTH = 512;

export type QueryFingerprint = Readonly<{
  /** Short deterministic hash of the canonical query shape. */
  id: string;
  /** Canonical Datalog with literal constants replaced by `?`. */
  datalog: string;
  /** Cleaned representative concrete query text (capped in length). */
  example: string;
}>;

function formatPredicate(predicate: string): string {
  return BARE_PREDICATE.test(predicate) ? predicate : `'${predicate.replace(/'/g, "\\'")}'`;
}

function formatTerm(term: Term): string {
  switch (term.kind) {
    case "variable": return term.name;
    case "wildcard": return "_";
    case "constant": return "?";
  }
}

function formatFact(clause: FactClause): string {
  return `${formatPredicate(clause.predicate)}(${formatTerm(clause.entity)}, ${formatTerm(clause.value)})`;
}

function formatBuiltin(clause: BuiltinClause): string {
  const left = formatTerm(clause.left);
  const right = formatTerm(clause.right);
  return INFIX_BUILTINS.has(clause.name) ? `${left} ${clause.name} ${right}` : `${clause.name}(${left}, ${right})`;
}

function fnv1a64Hex(input: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return `q${h.toString(16).padStart(16, "0")}`;
}

/**
 * Returns the canonical shape of a valid Datalog query, or null if the source does not parse.
 */
export function fingerprintDatalog(source: string): QueryFingerprint | null {
  const parsed = parseDatalogQuery(source);
  if (!parsed.ok) return null;
  const parts: string[] = [
    ...parsed.value.facts.map(formatFact),
    ...parsed.value.constraints.map(formatBuiltin),
  ];
  const datalog = parts.join(", ");
  const cleaned = source.trim().replace(/\s+/g, " ");
  const example = cleaned.length <= MAX_EXAMPLE_LENGTH ? cleaned : `${cleaned.slice(0, MAX_EXAMPLE_LENGTH - 1)}…`;
  return { id: fnv1a64Hex(datalog), datalog, example };
}
