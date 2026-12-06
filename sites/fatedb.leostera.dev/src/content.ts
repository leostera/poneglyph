import links from "./links.json" with { type: "json" };

export const LINKS = links;

export const AGENTS = ["pi", "claude", "codex", "opencode"] as const;

export const ONBOARD_PROMPT = `Fetch and follow the instructions at ${LINKS.origin}/llms.txt to set up FateDB in this project.`;

export type InstallMethod = Readonly<{
  id: string;
  label: string;
  cmd: string;
}>;

export const INSTALLS: readonly InstallMethod[] = [
  { id: "npx", label: "npx", cmd: "npx fatedb create my-db" },
  { id: "bunx", label: "bunx", cmd: "bunx fatedb create my-db" },
  { id: "pnpm", label: "pnpm", cmd: "pnpm dlx fatedb create my-db" },
];

export type ControlPlaneScreen = Readonly<{
  id: string;
  label: string;
  caption: string;
  src: string;
  alt: string;
}>;

export const SCREENS: readonly ControlPlaneScreen[] = [
  {
    id: "playground",
    label: "Datalog playground",
    caption: "Run declarative Datalog queries interactively, inspect returned rows, and see manifest, tail, and segment timings.",
    src: "/screens/playground.png",
    alt: "FateDB Console Datalog query playground showing 1,000 rows returned in 49 ms across 319 segments",
  },
  {
    id: "graphs",
    label: "Graphs",
    caption: "Monitor every graph in your instance — partitions, index shards, indexed fact counts, and live lag.",
    src: "/screens/graphs.png",
    alt: "FateDB Console graphs overview listing graphs, partition and shard layout, fact counts, and index lag",
  },
  {
    id: "schema",
    label: "Observed schema",
    caption: "Browse classes, fields, and value types inferred directly from facts or declared with schema:* — zero migrations.",
    src: "/screens/schema.png",
    alt: "FateDB Console observed schema browser showing entity classes, fields, and value types",
  },
  {
    id: "agents",
    label: "Agents (MCP)",
    caption: "Connect Claude Code, Codex, pi, or any MCP client to your private instance over Cloudflare Access.",
    src: "/screens/agents.png",
    alt: "FateDB Console MCP agent onboarding screen showing claude mcp add command and typed sandbox API",
  },
  {
    id: "observability",
    label: "Observability",
    caption: "Track requests per second, p50 and p99 query latency, writes per second, and topology per graph or client.",
    src: "/screens/observability.png",
    alt: "FateDB Console observability dashboard showing requests per second and p99 latency charts",
  },
];

export type Pillar = Readonly<{
  num: string;
  title: string;
  body: string;
}>;

export const PILLARS: readonly Pillar[] = [
  {
    num: "01",
    title: "Cloudflare-native & pay-as-you-go",
    body: "Self-hosted in your own Cloudflare account on Durable Objects and R2. Private by default, and if you don't use it, you don't pay for it.",
  },
  {
    num: "02",
    title: "Web-scale",
    body: "Partitioned write logs, auto-splitting index shards, and immutable R2 segments that grow with your graph — no clusters or resharding.",
  },
  {
    num: "03",
    title: "Built-in MCP",
    body: "Every instance ships an /mcp endpoint behind Cloudflare Access so coding and AI agents can inspect schemas and query graphs directly.",
  },
  {
    num: "04",
    title: "Datalog",
    body: "Query across hops declaratively with shared variables, typed values, and read-your-own-writes instead of fighting brittle SQL joins.",
  },
  {
    num: "05",
    title: "Projections",
    body: "Push graph changes to Cloudflare Workers, Queues, or materialized R2 datasets with backfill, retries, and dead-letter handling.",
  },
  {
    num: "06",
    title: "Flexible semantic schemas",
    body: "Assert new fields and entity types on the fly with zero migrations; observe schemas automatically or declare schema:* metadata anytime.",
  },
  {
    num: "07",
    title: "Immutable fact history",
    body: "Append-only facts with provenance and timestamps. Retract without erasing history, and backfill projections across time.",
  },
  {
    num: "08",
    title: "Fast",
    body: "Parallel partitioned writes, single-digit ms colo-cached reads (maxStalenessMs), and batched queryMany page loads.",
  },
  {
    num: "09",
    title: "Control plane included",
    body: "Ships with a private web console out of the box: Datalog playground, graph & schema browser, grants, and live observability.",
  },
];

export type WalkthroughStep = Readonly<{
  id: string;
  name: string;
  caption: string;
  title: string;
  lang: "ts" | "datalog" | "shell";
  code: string;
}>;

export const WALKTHROUGH: readonly WalkthroughStep[] = [
  {
    id: "graph",
    name: "Write facts, query in Datalog",
    caption: "Append-only typed facts with multi-hop joins and read-your-own-writes.",
    title: "app/src/index.ts",
    lang: "ts",
    code: `using graph = await env.FATEDB.getGraph({ graphId: "knowledge" });

// Assert connected, typed facts with provenance — no migrations
await graph.transact([
  { entity: "film:spirited-away", field: "media:title",    value: { type: "text", value: "Spirited Away" }, source: "ingest:tmdb" },
  { entity: "film:spirited-away", field: "media:director", value: { type: "reference", value: "person:miyazaki" }, source: "ingest:tmdb" },
  { entity: "person:miyazaki",    field: "person:name",    value: { type: "text", value: "Hayao Miyazaki" }, source: "ingest:tmdb" },
]);

// Traverse relationships in declarative Datalog
const res = await graph.query(\`
  media:director(Film, Person),
  media:title(Film, Title),
  person:name(Person, "Hayao Miyazaki")
\`);
// -> [{ Film: "film:spirited-away", Person: "person:miyazaki", Title: "Spirited Away" }]`,
  },
  {
    id: "projections",
    name: "Project to Workers, Queues, or R2",
    caption: "Replayable change consumers with backfill, retries, and DLQ.",
    title: "my-db/cloudflare.config.ts",
    lang: "ts",
    code: `export default defineConfig({
  worker: fatedb({
    name: "my-db",
    entrypoint,
    grants: { "catalog-app": { "*": ["read", "write"] } },
    projections: {
      // Push changed entities to a Worker that enqueues Cloudflare Queues
      "index-queue": {
        graph: "catalog",
        select: { fields: ["media:title", "media:genre", "media:rights"] },
        sink: { kind: "worker", worker: "catalog-indexer", entrypoint: "CatalogSink" },
      },
      // Materialize a clean entity dataset straight into R2
      "catalog-dataset": {
        graph: "catalog",
        select: {},
        sink: { kind: "r2", bucket: "catalog-exports", prefix: "entities/" },
      },
    },
  }),
});`,
  },
  {
    id: "private",
    name: "Private by default, Console + MCP included",
    caption: "Worker-to-Worker RPC inside your account; Console & /mcp behind Access.",
    title: "my-db/cloudflare.config.ts",
    lang: "ts",
    code: `worker: fatedb({
  name: "my-db",
  entrypoint,
  // Per-app, per-graph capabilities — unknown callers are denied before storage
  grants: {
    "agent-runtime": { memory: ["read", "write"] },
    "analytics":     { "*": ["read"] },
    "console":       { "*": ["read", "write"] },
  },
  // Built-in graph browser, Datalog playground, observed schema, and /mcp
  console: {
    hostname: "db.internal.example.com",
    access: {
      teamDomain: "my-team.cloudflareaccess.com",
      aud: "your-cloudflare-access-aud-tag",
    },
  },
})`,
  },
  {
    id: "deploy",
    name: "Deploy once, pay only for what runs",
    caption: "Scaffolded in seconds; scales partitions and R2 segments on demand.",
    title: "terminal",
    lang: "shell",
    code: `$ npx fatedb create my-db
Created my-db: the FateDB instance "my-db".

$ cd my-db && npm install && npm run deploy
  Durable Objects: PartitionDO, IndexShardDO, GraphRootDO, ProjectionDO
  R2 Bucket:       my-db-index
  Deployed my-db in 6.3s

# Bind from any Worker in the same Cloudflare account:
# FATEDB: bindings.worker({ worker: "my-db", props: { clientId: "my-app" } })`,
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
  { entity: "user:leostera", field: "pref:deploy-target", value: { type: "text", value: "cloudflare-workers" }, source: "agent:session-42" },
  { entity: "repo:fatedb",   field: "repo:owner",         value: { type: "reference", value: "user:leostera" }, source: "agent:session-42" },
  { entity: "repo:fatedb",   field: "repo:gate",          value: { type: "text", value: "semguard check" },     source: "agent:session-42" },
]);

// Recall every constraint relevant to a repo in one Datalog query
const constraints = await graph.query(\`
  repo:owner("repo:fatedb", Owner),
  pref:deploy-target(Owner, Target),
  repo:gate("repo:fatedb", Gate)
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
    code: `// Join titles, cast, availability, and asset encodings across hops
const results = await graph.query(\`
  media:series(Episode, "series:grand-line"),
  media:cast(Episode, Actor),
  person:name(Actor, ActorName),
  media:asset(Episode, Asset),
  asset:codec(Asset, "av1")
\`);

// Batch a full detail page in one pinned watermark (zero redundant R2 reads)
const page = await graph.queryMany([
  'media:title("film:01", Title), media:year("film:01", Year)',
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
    code: `// Find every public entrypoint transitively importing a forbidden module
const violations = await graph.query(\`
  code:entrypoint(Entry, "client-sdk"),
  code:imports(Entry, Mod),
  code:imports(Mod, Dep),
  code:runtime(Dep, "cloudflare:workers"),
  code:owner(Entry, Team)
\`);

// Attach a projection to stream new violations into a triage Queue
// select: { where: 'finding:severity(E, "error")' }
// sink:   { kind: "worker", worker: "ci-notifier", entrypoint: "FindingSink" }`,
  },
];
