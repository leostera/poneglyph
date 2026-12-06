import links from "./links.json" with { type: "json" };

export const LINKS = links;

export const AGENTS = ["pi", "claude", "codex", "opencode"] as const;

export const ONBOARD_PROMPT = `Fetch ${LINKS.origin}/setup.md and walk me through setting up FateDB in this repo.`;

export const CREATE_CMD = "bunx fatedb create my-db";

export type SubFeature = Readonly<{
  title: string;
  body: string;
}>;

export type HeroGraphNode = Readonly<{
  id: string;
  label: string;
  kind: string;
  x: number;
  y: number;
  accent?: boolean;
  facts: readonly string[];
}>;

export type HeroGraphEdge = Readonly<{
  from: string;
  to: string;
  label: string;
  curve?: number;
}>;

export const HERO_NODES: readonly HeroGraphNode[] = [
  {
    id: "agent",
    label: "agent:planner",
    kind: "Agent",
    x: 150,
    y: 112,
    facts: [
      '(agent:planner, agent:role, "release-assistant", src:system)',
      '(agent:planner, mem:prefers, "cloudflare-workers", src:session-42)',
      '(agent:planner, agent:watches, repo:fatedb, src:session-42)',
    ],
  },
  {
    id: "repo",
    label: "repo:fatedb",
    kind: "Repository",
    x: 495,
    y: 104,
    accent: true,
    facts: [
      '(repo:fatedb, repo:owner, person:leostera, src:github)',
      '(repo:fatedb, repo:runtime, "cloudflare-workers", src:manifest)',
      '(repo:fatedb, code:module, mod:queries, src:analyzer)',
    ],
  },
  {
    id: "owner",
    label: "person:leostera",
    kind: "Person",
    x: 845,
    y: 104,
    facts: [
      '(person:leostera, person:org, "cloudflare", src:directory)',
      '(person:leostera, person:maintains, repo:fatedb, src:github)',
    ],
  },
  {
    id: "session",
    label: "mem:session-42",
    kind: "Memory",
    x: 215,
    y: 268,
    facts: [
      '(mem:session-42, mem:agent, agent:planner, src:runtime)',
      '(mem:session-42, mem:asserted, "zero idle bill", src:agent:planner)',
      '(mem:session-42, mem:references, mod:queries, src:agent:planner)',
    ],
  },
  {
    id: "queries",
    label: "mod:queries",
    kind: "Module",
    x: 555,
    y: 262,
    facts: [
      '(mod:queries, module:lang, "datalog", src:analyzer)',
      '(mod:queries, code:feeds, proj:queue-sink, src:config)',
    ],
  },
  {
    id: "projection",
    label: "proj:queue-sink",
    kind: "Projection",
    x: 865,
    y: 258,
    facts: [
      '(proj:queue-sink, sink:target, "workers + queues", src:config)',
      '(proj:queue-sink, sink:backfill, "enabled", src:config)',
    ],
  },
];

export const HERO_EDGES: readonly HeroGraphEdge[] = [
  { from: "agent", to: "repo", label: "watches", curve: -24 },
  { from: "repo", to: "owner", label: "owner", curve: -18 },
  { from: "agent", to: "session", label: "recorded", curve: -16 },
  { from: "session", to: "queries", label: "references", curve: 22 },
  { from: "repo", to: "queries", label: "contains", curve: 26 },
  { from: "queries", to: "projection", label: "projects-to", curve: 18 },
  { from: "owner", to: "projection", label: "deploys", curve: 22 },
];

export type TerminalFrame = Readonly<{
  delayMs: number;
  kind: "cmd" | "ok" | "dim" | "accent" | "blank";
  text: string;
}>;

/** Real recorded output from creating and deploying `onepiece-db` to `onepiece.leostera.dev`. */
export const DEPLOY_RECORDING: readonly TerminalFrame[] = [
  { delayMs: 250, kind: "cmd", text: "$ bunx fatedb create onepiece-db" },
  { delayMs: 500, kind: "ok", text: 'Created onepiece-db: the FateDB instance "onepiece-db".' },
  { delayMs: 120, kind: "blank", text: "" },
  { delayMs: 420, kind: "cmd", text: "$ cd onepiece-db && bun install" },
  { delayMs: 480, kind: "dim", text: "+ fatedb@0.10.0" },
  { delayMs: 240, kind: "ok", text: "131 packages installed [4.84s]" },
  { delayMs: 120, kind: "blank", text: "" },
  { delayMs: 440, kind: "cmd", text: "$ bun run deploy" },
  { delayMs: 360, kind: "dim", text: "├ Build" },
  { delayMs: 320, kind: "ok", text: "✓ built in 106ms" },
  { delayMs: 240, kind: "dim", text: "├ Deploy" },
  { delayMs: 360, kind: "dim", text: "│ Worker Startup Time: 1 ms" },
  { delayMs: 420, kind: "dim", text: "│ Uploaded onepiece-db (5.78 sec)" },
  { delayMs: 360, kind: "dim", text: "│ Deployed onepiece-db triggers (3.59 sec)" },
  { delayMs: 280, kind: "accent", text: "│   onepiece.leostera.dev (custom domain)" },
  { delayMs: 320, kind: "ok", text: "◆ Deploy complete" },
];

export const INFRA_GRANTS_CODE = {
  title: "onepiece-db/cloudflare.config.ts",
  code: `import { defineConfig } from "cf/config";
import { fatedb } from "fatedb/cloudflare";
import * as entrypoint from "./index.ts"
  with { type: "cf-worker" };

export default defineConfig({
  worker: fatedb({
    name: "onepiece-db",
    entrypoint,
    grants: {
      "onepiece-app": { onepiece: ["read", "write"] },
      "console":      { "*": ["read", "write"] },
    },
    console: {
      hostname: "onepiece.leostera.dev",
      access: {
        teamDomain: "leostera.cloudflareaccess.com",
        aud: "<cloudflare-access-aud>",
      },
    },
  }),
});`,
} as const;

export const INFRA_SUBS: readonly SubFeature[] = [
  {
    title: "Pay-as-you-go, zero idle cost",
    body: "Runs natively inside your own Cloudflare account. If nobody is querying or writing, you aren't paying for idle clusters.",
  },
  {
    title: "Built-in MCP & control plane",
    body: "Every instance ships with a private web console and /mcp server behind Cloudflare Access — zero extra services to wire up.",
  },
  {
    title: "Scales to billions of facts",
    body: "Grows automatically as your graph expands, with single-digit ms cached reads, batched page queries, and parallel writes.",
  },
];

export const GRAPH_CODE = {
  title: "app/src/index.ts",
  code: `using graph = await env.FATEDB.getGraph({
  graphId: "knowledge",
});

// Assert immutable, typed facts with provenance
await graph.transact([
  {
    entity: "film:spirited-away",
    field: "media:title",
    value: { type: "text", value: "Spirited Away" },
    source: "ingest:tmdb",
  },
  {
    entity: "film:spirited-away",
    field: "media:director",
    value: { type: "reference", value: "person:miyazaki" },
    source: "ingest:tmdb",
  },
  {
    entity: "person:miyazaki",
    field: "person:name",
    value: { type: "text", value: "Hayao Miyazaki" },
    source: "ingest:tmdb",
  },
]);

// Join across hops declaratively in Datalog
const res = await graph.query(\`
  media:director(Film, Person),
  media:title(Film, Title),
  person:name(Person, "Hayao Miyazaki")
\`);`,
} as const;

export type InferredField = Readonly<{
  field: string;
  valueType: string;
  example: string;
}>;

export const INFERRED_SCHEMA: readonly InferredField[] = [
  { field: "media:title", valueType: "text", example: '"Spirited Away"' },
  { field: "media:director", valueType: "reference", example: "person:miyazaki" },
  { field: "person:name", valueType: "text", example: '"Hayao Miyazaki"' },
];

export const UPFRONT_SCHEMA_CODE = `// Declare classes, fields, and value types upfront
await graph.transact([
  {
    entity: "media:kind:film",
    field: "schema:kind",
    value: { type: "reference", value: "schema:kind:class" },
    source: "schema:media",
  },
  {
    entity: "media:director",
    field: "schema:domain",
    value: { type: "reference", value: "media:kind:film" },
    source: "schema:media",
  },
  {
    entity: "media:director",
    field: "schema:range",
    value: { type: "reference", value: "media:kind:person" },
    source: "schema:media",
  },
]);`;

export const GRAPH_SUBS: readonly SubFeature[] = [
  {
    title: "Inferred or defined upfront",
    body: "Start writing facts immediately with zero migrations and inspect the observed schema live — or declare explicit classes, domains, and ranges upfront using schema:* facts.",
  },
  {
    title: "Immutable fact history",
    body: "Nothing is overwritten in place. Every fact records who asserted it and when, so retractions preserve full history.",
  },
  {
    title: "Read your own writes",
    body: "Callers always see the facts they just wrote, keeping interactive apps and multi-step agent loops consistent.",
  },
];

export const PROJECTION_CODE = {
  title: "my-db/cloudflare.config.ts",
  code: `projections: {
  // Stream changes to a Worker or Queue
  "index-queue": {
    graph: "catalog",
    select: {
      fields: ["media:title", "media:rights"],
    },
    sink: {
      kind: "worker",
      worker: "catalog-indexer",
      entrypoint: "CatalogSink",
    },
  },
  // Export clean JSON datasets to R2
  "catalog-dataset": {
    graph: "catalog",
    select: {},
    sink: {
      kind: "r2",
      bucket: "catalog-exports",
      prefix: "entities/",
    },
  },
}`,
} as const;

export const PROJECTION_SUBS: readonly SubFeature[] = [
  {
    title: "Real-time Workers & Queues",
    body: "Push changed entities straight into your own Cloudflare Workers to enqueue jobs, update search indexes, or trigger workflows.",
  },
  {
    title: "Materialized R2 datasets",
    body: "Keep clean entity JSON snapshots updated in R2 for analytics, ML training sets, or static edge caches.",
  },
  {
    title: "Backfill, retries & DLQ",
    body: "Add a new consumer anytime and replay historical changes across time windows, with retries and dead-letter handling built in.",
  },
];

export type ControlPlaneScreen = Readonly<{
  id: string;
  label: string;
  caption: string;
  src: string;
  alt: string;
}>;

export type QueryThroughputPoint = Readonly<{
  label: string;
  qps: number;
  p50: number;
  p95: number;
  p99: number;
}>;

export type QueryShapeMetric = Readonly<{
  label: string;
  detail: string;
  p50: number;
  p95: number;
  p99: number;
}>;

export type PerfStat = Readonly<{
  value: string;
  label: string;
  detail: string;
}>;

/**
 * Measured on Cloudflare (weur) against a 1,566,181-fact One Piece knowledge graph
 * (packages/fatedb-bench/bench/results/2026-11-30T121009Z-onepiece.json, 0 errors, 0 wrong answers).
 */
export const PERF_STATS: readonly PerfStat[] = [
  {
    value: "6–7 ms",
    label: "Median Datalog query",
    detail: "Flat from 250 to 8,000 queries/s on a 1.56M-fact graph with 0 errors.",
  },
  {
    value: "99,052/s",
    label: "Peak graph writes",
    detail: "30–34 ms median write latency across parallel partitions; 91 ms p99 at 8k writes/s.",
  },
  {
    value: "1 ms",
    label: "Cold Worker startup",
    detail: "Scales to zero automatically when idle — zero clusters to provision or keep warm.",
  },
];

export const PERF_THROUGHPUT: readonly QueryThroughputPoint[] = [
  { label: "250", qps: 250, p50: 6, p95: 81, p99: 169 },
  { label: "500", qps: 500, p50: 6, p95: 56, p99: 131 },
  { label: "1k", qps: 1000, p50: 6, p95: 51, p99: 121 },
  { label: "2k", qps: 2000, p50: 6, p95: 52, p99: 123 },
  { label: "4k", qps: 4000, p50: 6, p95: 52, p99: 122 },
  { label: "8k", qps: 8000, p50: 7, p95: 57, p99: 132 },
];

export const PERF_SHAPES: readonly QueryShapeMetric[] = [
  { label: "Crew → Ship join", detail: "2-clause join", p50: 4, p95: 29, p99: 60 },
  { label: "Prefix search", detail: "alias prefix", p50: 4, p95: 37, p99: 66 },
  { label: "Entity lookup", detail: "point read", p50: 6, p95: 33, p99: 67 },
  { label: "Backlinks", detail: "reverse edge", p50: 7, p95: 36, p99: 72 },
  { label: "Heavy scan", detail: "2,468 rows/q", p50: 16, p95: 48, p99: 88 },
  { label: "Resolved links", detail: "multi-clause join", p50: 17, p95: 50, p99: 101 },
  { label: "Two-hop traversal", detail: "2-hop graph walk", p50: 23, p95: 108, p99: 171 },
];

export const SCREENS: readonly ControlPlaneScreen[] = [
  {
    id: "graphs",
    label: "Graphs",
    caption: "Live immediately after deploy — inspect every graph, fact counts, and status.",
    src: "/screens/graphs.png",
    alt: "FateDB Console graphs overview listing graphs, fact counts, and status",
  },
  {
    id: "playground",
    label: "Datalog playground",
    caption: "Run declarative Datalog queries interactively, inspect returned rows, and save recurring queries.",
    src: "/screens/playground.png",
    alt: "FateDB Console Datalog query playground returning 1,000 rows in 49 ms",
  },
  {
    id: "agents",
    label: "Agents (MCP)",
    caption: "Connect Claude Code, Codex, pi, and OpenCode directly to your private instance over /mcp.",
    src: "/screens/agents.png",
    alt: "FateDB Console MCP agent onboarding screen showing claude mcp add command and typed sandbox API",
  },
  {
    id: "schema",
    label: "Schema",
    caption: "Explore classes, fields, and value types inferred from facts or declared upfront.",
    src: "/screens/schema.png",
    alt: "FateDB Console schema browser showing entity classes, fields, and value types",
  },
  {
    id: "observability",
    label: "Observability",
    caption: "Watch requests per second, p50 and p99 latency, and writes per second per graph or client.",
    src: "/screens/observability.png",
    alt: "FateDB Console observability dashboard showing requests per second and p99 latency charts",
  },
];

export type UseCase = Readonly<{
  id: string;
  label: string;
  title: string;
  summary: string;
  why: string;
  titleBar: string;
  code: string;
}>;

export const USE_CASES: readonly UseCase[] = [
  {
    id: "memory",
    label: "Agentic memory",
    title: "Custom agentic memory systems",
    summary:
      "Give agents a structured, inspectable memory graph instead of a flat blob of embeddings. Every fact carries who asserted it, outdated beliefs can be retracted without losing audit history, and agents connect directly over built-in /mcp.",
    why: "Provenance + retractions + multi-hop recall + native /mcp",
    titleBar: "agent-memory.datalog",
    code: `// Record what an agent learned with explicit provenance
await graph.transact([
  {
    entity: "user:leostera",
    field: "pref:deploy-target",
    value: { type: "text", value: "cloudflare-workers" },
    source: "agent:session-42",
  },
  {
    entity: "repo:fatedb",
    field: "repo:owner",
    value: { type: "reference", value: "user:leostera" },
    source: "agent:session-42",
  },
]);

// Recall every constraint relevant to a repo in one query
const constraints = await graph.query(\`
  repo:owner("repo:fatedb", Owner),
  pref:deploy-target(Owner, Target)
\`);`,
  },
  {
    id: "media",
    label: "Media & metadata catalogs",
    title: "Metadata systems & media catalogs",
    summary:
      "Model titles, episodes, cast, crew, studios, rights windows, and media assets as a living knowledge graph (like Cinex). Add new metadata attributes on the fly without schema migrations, and project updates straight into R2 datasets or transcode/search Queues.",
    why: "Zero-migration metadata + R2 dataset exports + Queue fan-out",
    titleBar: "media-catalog.datalog",
    code: `// Join titles, cast, availability, and encodings
const results = await graph.query(\`
  media:series(Episode, "series:grand-line"),
  media:cast(Episode, Actor),
  person:name(Actor, ActorName),
  media:asset(Episode, Asset),
  asset:codec(Asset, "av1")
\`);

// Load a full detail page in a single batched call
const page = await graph.queryMany([
  'media:title("film:01", Title)',
  'media:cast("film:01", P), person:name(P, Name)',
  'media:asset("film:01", A), asset:url(A, Url)',
], { maxStalenessMs: 60_000 });`,
  },
  {
    id: "code",
    label: "Code-quality tooling",
    title: "Code-graph & code-quality tooling",
    summary:
      "Store repositories, modules, symbols, import graphs, team ownership, and static analysis findings as queryable facts. Trace transitive blast radius in Datalog and project new architectural violations into CI comments or incident queues.",
    why: "Transitive dependency queries + historical diffs + Worker projections",
    titleBar: "code-graph.datalog",
    code: `// Find every entrypoint transitively importing a module
const violations = await graph.query(\`
  code:entrypoint(Entry, "client-sdk"),
  code:imports(Entry, Mod),
  code:imports(Mod, Dep),
  code:runtime(Dep, "cloudflare:workers"),
  code:owner(Entry, Team)
\`);

// Project new findings straight into a triage Queue
// select: { where: 'finding:severity(E, "error")' }
// sink:   { kind: "worker", worker: "ci-notifier" }`,
  },
];
