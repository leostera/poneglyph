// The draft's data. The One Piece graph's counts, schema and entities are real: scripts/fixture.ts
// reads them from the corpus. Everything marked SAMPLE stands in for what the instance's console API
// will answer (status, lag, segments, the other graphs), until that API exists.
import corpus from "./data/onepiece.json";

export type FactValue = Readonly<{ type: string; value: unknown }>;
export type Fact = Readonly<{ source: string; entity: string; field: string; value: FactValue; retraction: boolean }>;

const about = corpus.about as Fact[];
const referencing = corpus.referencing as Fact[];
const labels = corpus.labels as Record<string, string>;

export const instance = {
  name: "my-db",
  version: "0.2.0",
  hostname: "my-db.example.com",
  compatibilityDate: "2026-10-13",
  locationHint: "weur",
  bucket: "my-db-index",
  limits: { cpuMs: 30_000, subrequests: 100_000 },
  access: { team: "example.cloudflareaccess.com", user: "lostera@cloudflare.com" },
} as const;

export type GraphRow = Readonly<{
  id: string;
  facts: number;
  entities: number;
  fields: number;
  partitions: number;
  shards: number;
  /** SAMPLE */ lagMs: number;
  /** SAMPLE */ lastWriteMs: number;
  /** SAMPLE */ segments: number;
}>;

const minute = 60_000;
export const graphs: readonly GraphRow[] = [
  {
    id: corpus.graph, facts: corpus.facts, entities: corpus.entities, fields: corpus.fields.length,
    partitions: 16, shards: 16, lagMs: 1_310, lastWriteMs: 3 * 60 * minute, segments: 418,
  },
  { id: "shared-todo", facts: 214, entities: 31, fields: 5, partitions: 16, shards: 1, lagMs: 880, lastWriteMs: 0.7 * minute, segments: 6 },
  { id: "release-assistant", facts: 3, entities: 2, fields: 2, partitions: 16, shards: 1, lagMs: 1_050, lastWriteMs: 96 * minute, segments: 1 },
  { id: "e2e-1796079536", facts: 4, entities: 2, fields: 3, partitions: 16, shards: 1, lagMs: 940, lastWriteMs: 26 * 60 * minute, segments: 2 },
];

export const graph = (id: string): GraphRow | undefined => graphs.find((g) => g.id === id);

/** SAMPLE: a graph created in the console, held in memory until the console API records it. */
export function addGraph({ id, partitions, shards }: { id: string; partitions: number; shards: number }): void {
  (graphs as GraphRow[]).push({ id, facts: 0, entities: 0, fields: 0, partitions, shards, lagMs: 0, lastWriteMs: 0, segments: 0 });
}

/** The One Piece graph is the one with real entities behind it. */
export const hasEntities = (id: string): boolean => id === corpus.graph;

export type FieldRow = Readonly<{ field: string; facts: number; entities: number; tags: readonly { tag: string; facts: number }[] }>;
export const fields = corpus.fields as readonly FieldRow[];
export const kinds = corpus.kinds.map((k) => ({ kind: k.kind.replace(/^onepiece:kind:/, ""), id: k.kind, entities: k.entities }));

export const label = (entity: string): string | undefined => labels[entity];

export type EntityRow = Readonly<{ id: string; name: string; kind: string; facts: number; referencedBy: number }>;
const shownIds = [corpus.shown.crew, ...corpus.shown.people, ...corpus.shown.ships, ...corpus.shown.pages];
export const entities: readonly EntityRow[] = shownIds.map((id) => {
  const own = about.filter((f) => f.entity === id);
  const name = labels[id] ?? String(own.find((f) => f.field === "wiki:page:title")?.value.value ?? id);
  const kind = String(own.find((f) => f.field === "onepiece:kind")?.value.value ?? (id.startsWith("wiki:") ? "wiki page" : "entity"));
  return {
    id, name, kind: kind.replace(/^onepiece:kind:/, ""), facts: own.length,
    referencedBy: referencing.filter((f) => f.value.value === id).length,
  };
});

export const entity = (id: string): EntityRow | undefined => entities.find((e) => e.id === id);
export const factsAbout = (id: string): readonly Fact[] => about.filter((f) => f.entity === id);
export const factsReferencing = (id: string): readonly Fact[] => referencing.filter((f) => f.value.value === id);

export const grants = [
  { client: "e2e-app", graph: "*", permissions: ["read", "write"] },
  { client: "quickstart", graph: "release-assistant", permissions: ["read", "write"] },
  { client: "todo", graph: "shared-todo", permissions: ["read", "write"] },
  { client: "console", graph: "*", permissions: ["read"] },
] as const;

/** A query the draft has a real answer for: the Straw Hat Pirates' members, from the corpus. */
export const sampleQuery = `onepiece:name(Crew, "Straw Hat Pirates"),
onepiece:member_of(Member, Crew),
onepiece:name(Member, Name)`;

export const sampleAnswer = {
  columns: ["Crew", "Member", "Name"],
  rows: referencing
    .filter((f) => f.field === "onepiece:member_of" && f.value.value === corpus.shown.crew)
    .map((f) => [corpus.shown.crew, f.entity, labels[f.entity] ?? f.entity])
    .sort((a, b) => a[2]!.localeCompare(b[2]!)),
  // SAMPLE
  metrics: { totalMs: 38, manifestMs: 3, tailMs: 2, evaluationMs: 31, waitedMs: 0, restarts: 0, tailTxs: 0 },
  watermark: 35921646376,
};

/** SAMPLE: what the root and shards report for a graph. */
export function shardsOf(g: GraphRow) {
  return Array.from({ length: g.shards }, (_, k) => {
    const facts = Math.round(g.facts / g.shards * (0.9 + ((k * 37) % 20) / 100));
    return { shard: k, facts, segments: Math.max(1, Math.round(g.segments / g.shards + ((k * 7) % 5) - 2)), behindMs: g.lagMs - 120 + ((k * 53) % 240), lastFlushMs: 400 + ((k * 131) % 600) };
  });
}

export const releases = [
  { title: "Poneglyph 0.2: a console and an MCP endpoint, served by your instance", date: "Dec 1, 2026", href: "https://github.com/leostera/poneglyph", badge: "Next" },
  { title: "Poneglyph 0.1: self-hosted instances. poneglyph create, then bind it from your Workers", date: "Nov 30, 2026", href: "https://github.com/leostera/poneglyph/blob/main/docs/rfds/RFD0009-self-hosted-instances.md" },
] as const;
