// Builds src/data/onepiece.json, the console draft's sample graph, from the One Piece corpus that
// packages/write-path-bench prepares (gitignored there): real facts, counted and sampled.
import { createReadStream, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Value = { type: string; value: unknown };
type Fact = { source: string; entity: string; field: string; value: Value; retraction: boolean };

const data = join(import.meta.dirname, "../../write-path-bench/.data");
const enrichment = readdirSync(data).find((name) => name.startsWith("onepiece-enrichment-"));
if (!enrichment) throw new Error(`no onepiece-enrichment-* directory in ${data}; prepare the corpus first`);
const files = [join(data, "facts.ndjson"), join(data, enrichment, "facts.ndjson")];

async function* facts(): AsyncGenerator<Fact> {
  for (const file of files) {
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      if (line) yield JSON.parse(line) as Fact;
    }
  }
}

// Pass 1: counts, and the entities the draft shows.
let total = 0;
const entities = new Set<string>();
const fields = new Map<string, { facts: number; entities: Set<string>; tags: Map<string, number> }>();
const kinds = new Map<string, number>();
const names = new Map<string, string>();
for await (const f of facts()) {
  total += 1;
  entities.add(f.entity);
  let field = fields.get(f.field);
  if (!field) fields.set(f.field, (field = { facts: 0, entities: new Set(), tags: new Map() }));
  field.facts += 1;
  field.entities.add(f.entity);
  field.tags.set(f.value.type, (field.tags.get(f.value.type) ?? 0) + 1);
  if (f.field === "onepiece:kind") kinds.set(String(f.value.value), (kinds.get(String(f.value.value)) ?? 0) + 1);
  if (f.field === "onepiece:name" && !f.entity.startsWith("onepiece:kind:")) names.set(f.entity, String(f.value.value));
}

const byName = (prefix: string, name: string): string => {
  for (const [entity, n] of names) if (n === name && entity.startsWith(prefix)) return entity;
  throw new Error(`no ${prefix}* named ${name}`);
};
const crew = byName("onepiece:crew:", "Straw Hat Pirates");
const people = ["Monkey D. Luffy", "Roronoa Zoro", "Nami", "Usopp", "Sanji", "Tony Tony Chopper", "Nico Robin", "Franky", "Brook", "Jinbe"]
  .map((name) => byName("onepiece:character:", name));
const ships = ["Thousand Sunny", "Going Merry"].flatMap((name) => {
  try { return [byName("onepiece:ship:", name)]; } catch { return []; }
});
const pages = ["wiki:onepiece:page:Monkey%20D.%20Luffy", "wiki:onepiece:page:Straw%20Hat%20Pirates"];
const shown = new Set([crew, ...people, ...ships, ...pages]);

// Pass 2: every fact about the shown entities, and every fact that references one.
const about: Fact[] = [];
const referencing: Fact[] = [];
for await (const f of facts()) {
  if (shown.has(f.entity)) about.push(f);
  if (f.value.type === "reference" && shown.has(String(f.value.value))) referencing.push(f);
}
// Names for the entities those facts point at or come from, so links can show a label.
const mentioned = new Set([...about, ...referencing].flatMap((f) => [f.entity, f.value.type === "reference" ? String(f.value.value) : ""]));
const labels = Object.fromEntries([...mentioned].flatMap((e) => (names.has(e) ? [[e, names.get(e)!]] : [])));

const fixture = {
  graph: "onepiece-wiki-p16-s16",
  facts: total,
  entities: entities.size,
  fields: [...fields].sort(([a], [b]) => a.localeCompare(b)).map(([field, c]) => ({
    field, facts: c.facts, entities: c.entities.size,
    tags: [...c.tags].sort(([a], [b]) => a.localeCompare(b)).map(([tag, facts]) => ({ tag, facts })),
  })),
  kinds: [...kinds].sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) => ({ kind, entities: count })),
  shown: { crew, people, ships, pages },
  about,
  referencing: referencing.slice(0, 400),
  referencingTotal: referencing.length,
  labels,
};
const out = join(import.meta.dirname, "../src/data/onepiece.json");
writeFileSync(out, JSON.stringify(fixture));
console.log(`${out}: ${total} facts, ${entities.size} entities, ${fields.size} fields; ${about.length} facts about ${shown.size} entities, ${referencing.length} referencing them`);
