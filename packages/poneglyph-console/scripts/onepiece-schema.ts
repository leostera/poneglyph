// The One Piece corpus's schema, declared as a graph declares one: classes and fields described by
// facts in the schema:* vocabulary. `bun run dev -- --load` writes it after the corpus, and
// `bun run dev -- --schema` writes it alone, into a graph already loaded.
import { SCHEMA, valueType } from "../../poneglyph/src/domain/vocabulary.ts";

type Value =
  | Readonly<{ type: "text"; value: string }>
  | Readonly<{ type: "reference"; value: string }>
  | Readonly<{ type: "boolean"; value: boolean }>;
export type SchemaFact = Readonly<{ source: string; entity: string; field: string; value: Value }>;

const SOURCE = "onepiece:schema:v1";
const facts: SchemaFact[] = [];
const say = (entity: string, field: string, value: Value): void => void facts.push({ source: SOURCE, entity, field, value });
const ref = (value: string): Value => ({ type: "reference", value });
const text = (value: string): Value => ({ type: "text", value });

function kind(id: string, label: string, doc: string, parents: readonly string[] = []): string {
  say(id, SCHEMA.type, ref(SCHEMA.class));
  say(id, SCHEMA.label, text(label));
  say(id, SCHEMA.doc, text(doc));
  for (const parent of parents) say(id, SCHEMA.subclassOf, ref(parent));
  return id;
}

type Field = Readonly<{
  label: string;
  doc: string;
  domain: string;
  range: string;
  subfieldOf?: string;
  functional?: true;
  inverseFunctional?: true;
}>;

function field(id: string, f: Field): void {
  say(id, SCHEMA.type, ref(SCHEMA.field));
  say(id, SCHEMA.label, text(f.label));
  say(id, SCHEMA.doc, text(f.doc));
  say(id, SCHEMA.domain, ref(f.domain));
  say(id, SCHEMA.range, ref(f.range));
  if (f.subfieldOf) say(id, SCHEMA.subfieldOf, ref(f.subfieldOf));
  if (f.functional) say(id, SCHEMA.functional, { type: "boolean", value: true });
  if (f.inverseFunctional) say(id, SCHEMA.inverseFunctional, { type: "boolean", value: true });
}

const subject = kind("onepiece:kind:entity", "Subject", "Anything the One Piece wiki has an article about. A subject of no narrower kind is one the extractor could not place.");
const character = kind("onepiece:kind:character", "Character", "A person, animal or other being in the story.", [subject]);
const crew = kind("onepiece:kind:crew", "Crew", "A pirate crew, or another group that sails under one captain.", [subject]);
const ship = kind("onepiece:kind:ship", "Ship", "A vessel the wiki gives a ship infobox.", [subject]);
const page = kind("wiki:kind:page", "Wiki page", "A page of the One Piece fandom wiki, from its XML dump.");

field("onepiece:name", { label: "Name", doc: "The name the wiki's article gives the subject.", domain: subject, range: valueType("text"), subfieldOf: SCHEMA.label, functional: true });
field("onepiece:alias", { label: "Alias", doc: "Another name the subject goes by: an epithet, a nickname or a title.", domain: subject, range: valueType("text") });
field("onepiece:kind", { label: "Kind", doc: "What the subject is: a character, a crew, a ship, or a subject of no narrower kind.", domain: subject, range: SCHEMA.class, subfieldOf: SCHEMA.type, functional: true });
field("onepiece:kind_evidence", { label: "Kind evidence", doc: "What the extractor read to choose the subject's kind: an infobox, or a category.", domain: subject, range: valueType("text") });
field("onepiece:member_of", { label: "Member of", doc: "A crew the character sails with.", domain: character, range: crew });
field("onepiece:former_member_of", { label: "Former member of", doc: "A crew the character once sailed with.", domain: character, range: crew });
field("onepiece:captain", { label: "Captain", doc: "The character who leads the crew.", domain: crew, range: character });
field("onepiece:ship", { label: "Ship", doc: "A ship the crew sails.", domain: crew, range: ship });
field("onepiece:affiliation", { label: "Affiliation", doc: "A crew, group or person the subject's infobox ties it to.", domain: subject, range: subject });
field("onepiece:occupation", { label: "Occupation", doc: "What the character does, such as pirate, marine or chef, as the article it links to.", domain: character, range: subject });
field("onepiece:source_page", { label: "Source page", doc: "The wiki page the subject was extracted from.", domain: subject, range: page, functional: true });
field("onepiece:source_page_id", { label: "Source page ID", doc: "The MediaWiki ID of the page the subject was extracted from.", domain: subject, range: valueType("text"), functional: true, inverseFunctional: true });
field("wiki:page:title", { label: "Title", doc: "The page's title, unique within the wiki.", domain: page, range: valueType("text"), subfieldOf: SCHEMA.label, functional: true, inverseFunctional: true });
field("wiki:page:category", { label: "Category", doc: "A category the page is in.", domain: page, range: valueType("text") });
field("wiki:page:link", { label: "Link", doc: "The title of a page this page links to.", domain: page, range: valueType("text") });
field("wiki:page:namespace", { label: "Namespace", doc: "The page's MediaWiki namespace: 0 for articles, 6 for files, 14 for categories.", domain: page, range: valueType("number"), functional: true });
field("wiki:page:text_bytes", { label: "Text size", doc: "The size of the page's wikitext, in bytes.", domain: page, range: valueType("number"), functional: true });

export const ONE_PIECE_SCHEMA: readonly SchemaFact[] = facts;
