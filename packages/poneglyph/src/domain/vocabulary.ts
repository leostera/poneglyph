// A graph's schema, declared with facts in the style of RDF Schema and OWL: its classes, fields and
// value types are entities, and facts in the schema:* fields describe them. The schema namespace
// holds the whole vocabulary for describing schemas; it is Poneglyph's own, and each term's comment
// names the RDFS or OWL term it means. A schema describes the graph and never refuses a write.

import type { FactValue } from "./fact-value.js";
import type { ObservedField, ObservedValueTag } from "./schema-observation.js";

/** The schema:* vocabulary: the classes of schema terms, and the fields that describe them. */
export const SCHEMA = {
  /** owl:Thing */
  entity: "schema:kind:entity",
  /** owl:Class */
  class: "schema:kind:class",
  /** rdf:Property */
  field: "schema:kind:field",
  /** rdfs:Datatype */
  value: "schema:kind:value",

  /** rdf:type */
  type: "schema:entity:type",
  /** rdfs:label */
  label: "schema:entity:label",
  /** rdfs:comment */
  doc: "schema:entity:doc",
  /** owl:deprecated */
  deprecated: "schema:entity:deprecated",

  /** rdfs:subClassOf */
  subclassOf: "schema:class:subclass_of",

  /** rdfs:domain */
  domain: "schema:field:domain",
  /** rdfs:range */
  range: "schema:field:range",
  /** rdfs:subPropertyOf */
  subfieldOf: "schema:field:subfield_of",
  /** owl:inverseOf */
  inverseOf: "schema:field:inverse_of",
  /** owl:FunctionalProperty */
  functional: "schema:field:functional",
  /** owl:InverseFunctionalProperty */
  inverseFunctional: "schema:field:inverse_functional",
  /** owl:TransitiveProperty */
  transitive: "schema:field:transitive",
  /** owl:SymmetricProperty */
  symmetric: "schema:field:symmetric",
} as const;

export const VALUE_TAGS: readonly ObservedValueTag[] = ["text", "number", "decimal", "boolean", "date", "date_time", "bytes", "reference", "list", "map", "null"];

/** The value type of one kind of fact value, such as `schema:value:date`. */
export const valueType = (tag: ObservedValueTag): string => `schema:value:${tag}`;

export type TermKind = "class" | "field" | "value";

/** A class, field or value type, as the graph's schema and its facts describe it. */
export type SchemaTerm = Readonly<{
  id: string;
  kind: TermKind;
  /** One of Poneglyph's own terms: its vocabulary and its value types. */
  builtIn: boolean;
  /** Poneglyph defines it, or the graph states something about it as a schema term. */
  declared: boolean;
  label: string | null;
  doc: string | null;
  deprecated: boolean;
  /** The RDF Schema or OWL term a built-in term stands for. */
  rdf: string | null;
  /** For a value type: one value of it, as a fact holds it. */
  example: string | null;
  subclassOf: readonly string[];
  domain: readonly string[];
  range: readonly string[];
  subfieldOf: readonly string[];
  inverseOf: readonly string[];
  functional: boolean;
  inverseFunctional: boolean;
  transitive: boolean;
  symmetric: boolean;
  /** For a field: the tags of its active facts' values, ascending; none when no fact uses it. */
  observed: readonly ObservedValueTag[];
}>;

/**
 * One schema fact: about `entity`, in `field`, with its value. Ids, such as a domain's class, are
 * references, or text holding one, as queries match them; flags are the boolean true; labels and
 * docs are text. A statement whose value is of another type says nothing.
 */
export type SchemaStatement = Readonly<{ entity: string; field: string; value: FactValue }>;

/** The schema fields read on terms the graph types as classes, fields or value types. */
export const ANNOTATIONS = [SCHEMA.label, SCHEMA.doc, SCHEMA.deprecated] as const;
/** The schema fields read wherever they are, since only schema terms hold them. */
export const DEFINITIONS = [
  SCHEMA.subclassOf, SCHEMA.domain, SCHEMA.range, SCHEMA.subfieldOf, SCHEMA.inverseOf,
  SCHEMA.functional, SCHEMA.inverseFunctional, SCHEMA.transitive, SCHEMA.symmetric,
] as const;
export const KINDS: Readonly<Record<string, TermKind>> = { [SCHEMA.class]: "class", [SCHEMA.field]: "field", [SCHEMA.value]: "value" };
/** The definitions whose values are ids. */
const DEFINES: ReadonlySet<string> = new Set([SCHEMA.subclassOf, SCHEMA.domain, SCHEMA.range, SCHEMA.subfieldOf, SCHEMA.inverseOf]);

type Draft = {
  -readonly [K in keyof SchemaTerm]: SchemaTerm[K] extends readonly (infer T)[] ? T[] : SchemaTerm[K];
} & { stated: TermKind | null; inferred: TermKind | null };

function blank(id: string): Draft {
  return {
    id, kind: "field", builtIn: false, declared: false, label: null, doc: null, deprecated: false, rdf: null, example: null,
    subclassOf: [], domain: [], range: [], subfieldOf: [], inverseOf: [],
    functional: false, inverseFunctional: false, transitive: false, symmetric: false, observed: [],
    stated: null, inferred: null,
  };
}

type BuiltIn = Partial<Omit<SchemaTerm, "id" | "kind">> & Readonly<{ id: string; kind: TermKind; label: string; doc: string }>;

const BUILT_IN: readonly BuiltIn[] = [
  { id: SCHEMA.entity, kind: "class", label: "Entity", rdf: "owl:Thing", doc: "Anything a fact can be about. Every class is a kind of entity." },
  { id: SCHEMA.class, kind: "class", label: "Class", rdf: "owl:Class", doc: "A kind of entity, such as Character or Crew. An entity names its classes in a type field." },
  { id: SCHEMA.field, kind: "class", label: "Field", rdf: "rdf:Property", doc: "What a fact says about its entity. A field whose range is a class points at entities; one whose range is a value type holds values." },
  { id: SCHEMA.value, kind: "class", label: "Value type", rdf: "rdfs:Datatype", doc: "A kind of value a fact can hold: text, a number, a date and the rest.", subclassOf: [SCHEMA.class] },

  { id: SCHEMA.type, kind: "field", label: "Type", rdf: "rdf:type", doc: "A class the entity is an instance of. A graph's own type field, such as onepiece:kind, says so by being a subfield of this one.", domain: [SCHEMA.entity], range: [SCHEMA.class] },
  { id: SCHEMA.label, kind: "field", label: "Label", rdf: "rdfs:label", doc: "The name people know the entity by. A graph's own name field can be a subfield of this one.", domain: [SCHEMA.entity], range: [valueType("text")] },
  { id: SCHEMA.doc, kind: "field", label: "Doc", rdf: "rdfs:comment", doc: "What the entity is, for the people and agents who read the graph.", domain: [SCHEMA.entity], range: [valueType("text")] },
  { id: SCHEMA.deprecated, kind: "field", label: "Deprecated", rdf: "owl:deprecated", doc: "True when the term should no longer be used.", domain: [SCHEMA.entity], range: [valueType("boolean")], functional: true },
  { id: SCHEMA.subclassOf, kind: "field", label: "Subclass of", rdf: "rdfs:subClassOf", doc: "A class this one is a kind of: each of its instances is an instance of that class too.", domain: [SCHEMA.class], range: [SCHEMA.class], transitive: true },
  { id: SCHEMA.domain, kind: "field", label: "Domain", rdf: "rdfs:domain", doc: "The class of the entities the field describes.", domain: [SCHEMA.field], range: [SCHEMA.class] },
  { id: SCHEMA.range, kind: "field", label: "Range", rdf: "rdfs:range", doc: "What the field's values are: instances of a class, or values of a value type.", domain: [SCHEMA.field], range: [SCHEMA.class] },
  { id: SCHEMA.subfieldOf, kind: "field", label: "Subfield of", rdf: "rdfs:subPropertyOf", doc: "A broader field: a fact in this field says what a fact in that field would say.", domain: [SCHEMA.field], range: [SCHEMA.field], transitive: true },
  { id: SCHEMA.inverseOf, kind: "field", label: "Inverse of", rdf: "owl:inverseOf", doc: "A field that says the same thing from the other end: A is the captain of B when B is captained by A.", domain: [SCHEMA.field], range: [SCHEMA.field], symmetric: true },
  { id: SCHEMA.functional, kind: "field", label: "Functional", rdf: "owl:FunctionalProperty", doc: "True when an entity has at most one value in the field.", domain: [SCHEMA.field], range: [valueType("boolean")], functional: true },
  { id: SCHEMA.inverseFunctional, kind: "field", label: "Inverse functional", rdf: "owl:InverseFunctionalProperty", doc: "True when a value belongs to at most one entity, so the value identifies it.", domain: [SCHEMA.field], range: [valueType("boolean")], functional: true },
  { id: SCHEMA.transitive, kind: "field", label: "Transitive", rdf: "owl:TransitiveProperty", doc: "True when A to B and B to C mean A to C, as for a part of a part.", domain: [SCHEMA.field], range: [valueType("boolean")], functional: true },
  { id: SCHEMA.symmetric, kind: "field", label: "Symmetric", rdf: "owl:SymmetricProperty", doc: "True when A to B means B to A, as for an ally.", domain: [SCHEMA.field], range: [valueType("boolean")], functional: true },

  { id: valueType("text"), kind: "value", label: "Text", rdf: "xsd:string", doc: "Unicode text. Queries compare it character by character.", example: `{ "type": "text", "value": "Monkey D. Luffy" }` },
  { id: valueType("number"), kind: "value", label: "Number", rdf: "xsd:integer", doc: "An integer of any size, written as its digits so none is lost. Queries compare it as a number; code gets a bigint.", example: `{ "type": "number", "value": "3000000000" }` },
  { id: valueType("decimal"), kind: "value", label: "Decimal", rdf: "xsd:decimal", doc: "A decimal of any precision, written out: 1.50 is kept as 1.5. Queries compare it as a number, with integers too; code gets its digits as a string.", example: `{ "type": "decimal", "value": "1.5" }` },
  { id: valueType("boolean"), kind: "value", label: "Boolean", rdf: "xsd:boolean", doc: "True or false. Queries match it as the text true or false; code gets a boolean.", example: `{ "type": "boolean", "value": true }` },
  { id: valueType("date"), kind: "value", label: "Date", rdf: "xsd:date", doc: "A calendar date, YYYY-MM-DD. Queries see its text, which sorts in date order; code gets a Date at its midnight in UTC.", example: `{ "type": "date", "value": "1997-07-22" }` },
  { id: valueType("date_time"), kind: "value", label: "Date and time", rdf: "xsd:dateTime", doc: "An instant, kept in UTC to the millisecond, whose text sorts in time order. Write it as a Date or in RFC 3339 with any offset; code gets a Date.", example: `{ "type": "date_time", "value": "1997-07-22T00:00:00.000Z" }` },
  { id: valueType("bytes"), kind: "value", label: "Bytes", rdf: "xsd:base64Binary", doc: "Raw bytes, each from 0 to 255. Queries see them as JSON.", example: `{ "type": "bytes", "value": [80, 79, 78, 69] }` },
  { id: valueType("reference"), kind: "value", label: "Reference", rdf: "rdfs:Resource", doc: "The id of an entity. A field whose range is a class holds references to its instances; this value type allows any entity.", example: `{ "type": "reference", "value": "onepiece:kind:character" }` },
  { id: valueType("list"), kind: "value", label: "List", rdf: "rdf:List", doc: "Values in order. A query matches each of them.", example: `{ "type": "list", "value": [{ "type": "text", "value": "Straw Hat" }] }` },
  { id: valueType("map"), kind: "value", label: "Map", rdf: "rdf:JSON", doc: "Values by name. Queries see it as JSON.", example: `{ "type": "map", "value": { "bounty": { "type": "number", "value": "3000000000" } } }` },
  { id: valueType("null"), kind: "value", label: "Null", rdf: null, doc: "No value: a fact that something is unknown or empty.", example: `{ "type": "null" }` },
];

const BUILT_IN_IDS: ReadonlySet<string> = new Set(BUILT_IN.map((term) => term.id));
const VALUE_TYPES: ReadonlySet<string> = new Set(VALUE_TAGS.map(valueType));

/** Poneglyph's own terms, which no graph's facts change. */
export function isBuiltIn(id: string): boolean {
  return BUILT_IN_IDS.has(id);
}

/**
 * The graph's schema terms: what its schema facts state, what they imply, and the fields its facts
 * use. A term is a class, field or value type by its type fact, else by how the schema uses it, as
 * RDF Schema infers it: whatever has a domain is a field, and whatever is a domain is a class.
 */
export function schemaTerms(statements: readonly SchemaStatement[], observed: readonly ObservedField[]): SchemaTerm[] {
  const terms = new Map<string, Draft>();
  for (const b of BUILT_IN) {
    const base = blank(b.id);
    terms.set(b.id, {
      ...base,
      kind: b.kind,
      label: b.label,
      doc: b.doc,
      deprecated: b.deprecated ?? base.deprecated,
      rdf: b.rdf ?? base.rdf,
      example: b.example ?? base.example,
      subclassOf: b.subclassOf ? [...b.subclassOf] : base.subclassOf,
      domain: b.domain ? [...b.domain] : base.domain,
      range: b.range ? [...b.range] : base.range,
      subfieldOf: b.subfieldOf ? [...b.subfieldOf] : base.subfieldOf,
      inverseOf: b.inverseOf ? [...b.inverseOf] : base.inverseOf,
      functional: b.functional ?? base.functional,
      inverseFunctional: b.inverseFunctional ?? base.inverseFunctional,
      transitive: b.transitive ?? base.transitive,
      symmetric: b.symmetric ?? base.symmetric,
      observed: b.observed ? [...b.observed] : base.observed,
      builtIn: true,
      declared: true,
      stated: b.kind,
    });
  }
  const at = (id: string): Draft => {
    let term = terms.get(id);
    if (term === undefined) terms.set(id, (term = blank(id)));
    return term;
  };
  const infer = (id: string, kind: TermKind): void => {
    const term = at(id);
    term.inferred ??= kind;
  };
  const add = (list: string[], id: string): void => {
    if (!list.includes(id)) list.push(id);
  };
  for (const s of [...statements].sort(byStatement)) {
    if (isBuiltIn(s.entity)) continue;
    const id = s.value.type === "reference" || s.value.type === "text" ? s.value.value : null;
    const text = s.value.type === "text" ? s.value.value : null;
    const yes = s.value.type === "boolean" && s.value.value;
    const usable = s.field === SCHEMA.label || s.field === SCHEMA.doc ? text !== null
      : s.field === SCHEMA.type || DEFINES.has(s.field) ? id !== null
      : s.value.type === "boolean";
    if (!usable) continue;
    const term = at(s.entity);
    term.declared = true;
    switch (s.field) {
      case SCHEMA.type: if (id !== null) term.stated ??= KINDS[id] ?? null; break;
      case SCHEMA.label: term.label ??= text; break;
      case SCHEMA.doc: term.doc ??= text; break;
      case SCHEMA.deprecated: term.deprecated ||= yes; break;
      case SCHEMA.subclassOf: if (id !== null) { term.inferred ??= "class"; add(term.subclassOf, id); infer(id, "class"); } break;
      case SCHEMA.domain: if (id !== null) { term.inferred ??= "field"; add(term.domain, id); infer(id, "class"); } break;
      case SCHEMA.range: if (id !== null) { term.inferred ??= "field"; add(term.range, id); infer(id, VALUE_TYPES.has(id) ? "value" : "class"); } break;
      case SCHEMA.subfieldOf: if (id !== null) { term.inferred ??= "field"; add(term.subfieldOf, id); infer(id, "field"); } break;
      case SCHEMA.inverseOf: if (id !== null) {
        term.inferred ??= "field";
        add(term.inverseOf, id);
        // owl:inverseOf is symmetric: each field is the other's inverse.
        if (!isBuiltIn(id)) add(at(id).inverseOf, s.entity);
        infer(id, "field");
      } break;
      case SCHEMA.functional: term.inferred ??= "field"; term.functional ||= yes; break;
      case SCHEMA.inverseFunctional: term.inferred ??= "field"; term.inverseFunctional ||= yes; break;
      case SCHEMA.transitive: term.inferred ??= "field"; term.transitive ||= yes; break;
      case SCHEMA.symmetric: term.inferred ??= "field"; term.symmetric ||= yes; break;
    }
  }
  for (const field of observed) {
    const term = at(field.field);
    term.observed = [...field.valueTags];
    term.inferred ??= "field";
  }
  return [...terms.values()]
    .map(({ stated, inferred, ...term }): SchemaTerm => ({ ...term, kind: stated ?? inferred ?? "field" }))
    .sort(byTerm);
}

const KIND_ORDER: Readonly<Record<TermKind, number>> = { class: 0, field: 1, value: 2 };

function byTerm(a: SchemaTerm, b: SchemaTerm): number {
  return KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || Number(a.builtIn) - Number(b.builtIn) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function byStatement(a: SchemaStatement, b: SchemaStatement): number {
  return cmp(a.entity, b.entity) || cmp(a.field, b.field) || cmp(JSON.stringify(a.value), JSON.stringify(b.value));
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The term and every term below it, by one relation: a class's subclasses, or a field's subfields. */
export function below(terms: readonly SchemaTerm[], id: string, up: (term: SchemaTerm) => readonly string[]): string[] {
  const found = [id];
  for (let i = 0; i < found.length; i++) {
    const current = found[i];
    if (current === undefined) break;
    for (const term of terms) if (up(term).includes(current) && !found.includes(term.id)) found.push(term.id);
  }
  return found;
}

/** The term and every term above it: a class's superclasses, or a field's superfields. */
export function above(terms: readonly SchemaTerm[], id: string, up: (term: SchemaTerm) => readonly string[]): string[] {
  const byId = new Map(terms.map((term) => [term.id, term]));
  const found = [id];
  for (let i = 0; i < found.length; i++) {
    const current = found[i];
    if (current === undefined) break;
    const term = byId.get(current);
    for (const parent of term === undefined ? [] : up(term)) if (!found.includes(parent)) found.push(parent);
  }
  return found;
}

/** The fields that name an entity's classes: Type, and the graph's fields below it. */
export const typeFields = (terms: readonly SchemaTerm[]): string[] => below(terms, SCHEMA.type, (term) => term.subfieldOf);
/** The fields that name an entity for people: Label, and the graph's fields below it. */
export const labelFields = (terms: readonly SchemaTerm[]): string[] => below(terms, SCHEMA.label, (term) => term.subfieldOf);
