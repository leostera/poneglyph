import assert from "node:assert/strict";
import { test } from "vitest";
import { above, below, labelFields, SCHEMA, schemaTerms, typeFields, valueType, type SchemaStatement, type SchemaTerm } from "../../src/domain/vocabulary.js";

/** A schema fact as storage gives it: flags as booleans, labels and docs as text, ids as references. */
const say = (entity: string, field: string, value: string | boolean): SchemaStatement => ({
  entity, field,
  value: typeof value === "boolean" ? { type: "boolean", value } : field === SCHEMA.label || field === SCHEMA.doc ? { type: "text", value } : { type: "reference", value },
});
const termOf = (terms: readonly SchemaTerm[], id: string): SchemaTerm => {
  const term = terms.find((t) => t.id === id);
  assert.ok(term, `no term ${id}`);
  return term;
};

test("a declared class and field read as their schema facts state them", () => {
  const terms = schemaTerms([
    say("lib:kind:book", SCHEMA.type, SCHEMA.class),
    say("lib:kind:book", SCHEMA.label, "Book"),
    say("lib:kind:book", SCHEMA.doc, "A book."),
    say("lib:kind:book", SCHEMA.subclassOf, "lib:kind:work"),
    say("lib:book:title", SCHEMA.type, SCHEMA.field),
    say("lib:book:title", SCHEMA.label, "Title"),
    say("lib:book:title", SCHEMA.domain, "lib:kind:book"),
    say("lib:book:title", SCHEMA.range, valueType("text")),
    say("lib:book:title", SCHEMA.functional, true),
    say("lib:book:title", SCHEMA.inverseFunctional, false),
    say("lib:book:title", SCHEMA.subfieldOf, SCHEMA.label),
  ], [{ field: "lib:book:title", valueTags: ["text"] }]);
  assert.deepEqual(termOf(terms, "lib:kind:book"), {
    ...termOf(terms, "lib:kind:book"), kind: "class", builtIn: false, declared: true, label: "Book", doc: "A book.", subclassOf: ["lib:kind:work"],
  });
  const title = termOf(terms, "lib:book:title");
  assert.equal(title.kind, "field");
  assert.equal(title.declared, true);
  assert.deepEqual([title.label, title.domain, title.range, title.subfieldOf, title.observed], ["Title", ["lib:kind:book"], [valueType("text")], [SCHEMA.label], ["text"]]);
  assert.deepEqual([title.functional, title.inverseFunctional, title.transitive, title.symmetric], [true, false, false, false]);
  // The class a subclass names, which nothing declares, is a class all the same.
  assert.deepEqual([termOf(terms, "lib:kind:work").kind, termOf(terms, "lib:kind:work").declared], ["class", false]);
});

test("without a type fact, a term's kind is what the schema's use of it implies", () => {
  const terms = schemaTerms([
    say("lib:book:sequel", SCHEMA.inverseOf, "lib:book:prequel"),
    say("lib:book:sequel", SCHEMA.range, "lib:kind:book"),
    say("lib:book:pages", SCHEMA.range, valueType("number")),
    say("lib:kind:novel", SCHEMA.subclassOf, "lib:kind:book"),
    // A stated type wins over what the facts imply.
    say("lib:odd", SCHEMA.type, SCHEMA.class),
    say("lib:odd", SCHEMA.domain, "lib:kind:book"),
  ], []);
  assert.equal(termOf(terms, "lib:book:sequel").kind, "field");
  assert.equal(termOf(terms, "lib:kind:book").kind, "class");
  assert.equal(termOf(terms, valueType("number")).kind, "value");
  assert.equal(termOf(terms, "lib:kind:novel").kind, "class");
  assert.equal(termOf(terms, "lib:odd").kind, "class");
  // Inverses go both ways, and the other end is a field.
  assert.deepEqual(termOf(terms, "lib:book:prequel").inverseOf, ["lib:book:sequel"]);
  assert.equal(termOf(terms, "lib:book:prequel").kind, "field");
  assert.equal(termOf(terms, "lib:book:prequel").declared, false);
});

test("fields the facts use are fields, undeclared until the schema states something of them", () => {
  const terms = schemaTerms([], [{ field: "app:task:title", valueTags: ["list", "text"] }]);
  const title = termOf(terms, "app:task:title");
  assert.deepEqual([title.kind, title.declared, title.label, title.observed], ["field", false, null, ["list", "text"]]);
});

test("Poneglyph's own terms are built in, and no graph's facts change them", () => {
  const terms = schemaTerms([say(SCHEMA.label, SCHEMA.label, "Name"), say(valueType("text"), SCHEMA.doc, "Strings.")], [{ field: SCHEMA.label, valueTags: ["text"] }]);
  const label = termOf(terms, SCHEMA.label);
  assert.deepEqual([label.builtIn, label.declared, label.label, label.rdf, label.observed], [true, true, "Label", "rdfs:label", ["text"]]);
  assert.match(termOf(terms, valueType("text")).doc ?? "", /^Unicode text/);
  // Every value tag a fact can hold is a value type, in the schema:* namespace.
  for (const tag of ["null", "text", "number", "boolean", "bytes", "reference", "date", "date_time", "list", "map"] as const) {
    assert.equal(termOf(terms, valueType(tag)).kind, "value");
    assert.ok(valueType(tag).startsWith("schema:value:"));
  }
  for (const id of Object.values(SCHEMA)) assert.match(id, /^schema:[a-z]+:[a-z_]+$/);
});

test("type and label fields are Type and Label and every field below them; closures stop at cycles", () => {
  const terms = schemaTerms([
    say("app:kind", SCHEMA.subfieldOf, SCHEMA.type),
    say("app:sort", SCHEMA.subfieldOf, "app:kind"),
    say("app:name", SCHEMA.subfieldOf, SCHEMA.label),
    say("a:kind:x", SCHEMA.subclassOf, "a:kind:y"),
    say("a:kind:y", SCHEMA.subclassOf, "a:kind:x"),
  ], []);
  assert.deepEqual(typeFields(terms), [SCHEMA.type, "app:kind", "app:sort"]);
  assert.deepEqual(labelFields(terms), [SCHEMA.label, "app:name"]);
  assert.deepEqual(below(terms, "a:kind:x", (t) => t.subclassOf).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["a:kind:x", "a:kind:y"]);
  assert.deepEqual(above(terms, "a:kind:x", (t) => t.subclassOf).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["a:kind:x", "a:kind:y"]);
});
