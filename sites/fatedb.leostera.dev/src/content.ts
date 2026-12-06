import links from "./links.json" with { type: "json" };

export const LINKS = links;

export const AGENTS = ["pi", "claude", "codex", "opencode"] as const;

export const ONBOARD_PROMPT = `Fetch and follow the instructions at ${LINKS.origin}/llms.txt to set up FateDB in this project.`;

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
    y: 120,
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
    x: 490,
    y: 112,
    accent: true,
    facts: [
      '(repo:fatedb, repo:owner, person:leostera, src:github)',
      '(repo:fatedb, repo:runtime, "cloudflare-workers", src:manifest)',
      '(repo:fatedb, code:module, mod:storage, src:analyzer)',
    ],
  },
  {
    id: "owner",
    label: "person:leostera",
    kind: "Person",
    x: 845,
    y: 108,
    facts: [
      '(person:leostera, person:org, "cloudflare", src:directory)',
      '(person:leostera, person:maintains, repo:fatedb, src:github)',
    ],
  },
  {
    id: "session",
    label: "mem:session-42",
    kind: "Memory",
    x: 220,
    y: 288,
    facts: [
      '(mem:session-42, mem:agent, agent:planner, src:runtime)',
      '(mem:session-42, mem:asserted, "zero idle bill", src:agent:planner)',
      '(mem:session-42, mem:references, mod:storage, src:agent:planner)',
    ],
  },
  {
    id: "storage",
    label: "mod:storage",
    kind: "Module",
    x: 560,
    y: 274,
    facts: [
      '(mod:storage, storage:engine, "DO + R2 segments", src:analyzer)',
      '(mod:storage, code:feeds, proj:queue-sink, src:config)',
    ],
  },
  {
    id: "projection",
    label: "proj:queue-sink",
    kind: "Projection",
    x: 865,
    y: 268,
    facts: [
      '(proj:queue-sink, sink:kind, "worker-rpc -> queues", src:config)',
      '(proj:queue-sink, sink:backfill, "enabled", src:config)',
    ],
  },
];

export const HERO_EDGES: readonly HeroGraphEdge[] = [
  { from: "agent", to: "repo", label: "watches", curve: -24 },
  { from: "repo", to: "owner", label: "owner", curve: -18 },
  { from: "agent", to: "session", label: "recorded", curve: -16 },
  { from: "session", to: "storage", label: "references", curve: 22 },
  { from: "repo", to: "storage", label: "contains", curve: 32 },
  { from: "storage", to: "projection", label: "projects-to", curve: 18 },
  { from: "owner", to: "projection", label: "deploys", curve: 22 },
];

export const INFRA_CODE = {
  title: "terminal",
  code: `$ bunx fatedb create my-db
Created my-db: the FateDB instance "my-db".

$ cd my-db && npm install && npm run deploy
  Durable Objects: PartitionDO, IndexShardDO, GraphRootDO, ProjectionDO
  R2 Bucket:       my-db-index
  Console & MCP:   https://db.internal.example.com (/mcp)
  Deployed my-db in 6.3s`,
} as const;

export const INFRA_GRANTS_CODE = {
  title: "my-db/cloudflare.config.ts",
  code: `worker: fatedb({
  name: "my-db",
  entrypoint,
  // Private Worker RPC grants per app & graph
  grants: {
    "agent-runtime": { memory: ["read", "write"] },
    "catalog-api":   { catalog: ["read"] },
    "console":       { "*": ["read", "write"] },
  },
  // Built-in console & /mcp behind Access
  console: {
    hostname: "db.internal.example.com",
    access: {
      teamDomain: "my-team.cloudflareaccess.com",
      aud: "your-cloudflare-access-aud-tag",
    },
  },
})`,
} as const;

export const INFRA_SUBS: readonly SubFeature[] = [
  {
    title: "Pay-as-you-go, zero idle cost",
    body: "Runs natively on Workers, Durable Objects, and R2 inside your own Cloudflare account. If nobody queries or writes, you pay pennies for R2 storage.",
  },
  {
    title: "Built-in MCP & control plane",
    body: "Every deployed instance ships with a private web console and /mcp server behind Cloudflare Access — zero extra infrastructure to wire up.",
  },
  {
    title: "Scales to billions of facts",
    body: "Partitioned write logs, auto-splitting index shards, and immutable R2 segments grow on demand — with single-digit ms cached reads (maxStalenessMs) and batched queryMany.",
  },
];

export const GRAPH_CODE = {
  title: "app/src/index.ts",
  code: `using graph = await env.FATEDB.getGraph({ graphId: "knowledge" });

// Assert connected, typed facts with provenance — no migrations
await graph.transact([
  {
    entity: "film:spirited-away", field: "media:title",
    value: { type: "text", value: "Spirited Away" }, source: "ingest:tmdb",
  },
  {
    entity: "film:spirited-away", field: "media:director",
    value: { type: "reference", value: "person:miyazaki" }, source: "ingest:tmdb",
  },
  {
    entity: "person:miyazaki", field: "person:name",
    value: { type: "text", value: "Hayao Miyazaki" }, source: "ingest:tmdb",
  },
]);

// Join across hops declaratively in Datalog
const res = await graph.query(\`
  media:director(Film, Person),
  media:title(Film, Title),
  person:name(Person, "Hayao Miyazaki")
\`);`,
} as const;

export const GRAPH_SUBS: readonly SubFeature[] = [
  {
    title: "Flexible semantic schemas",
    body: "Assert new fields and entity types on the fly with zero migrations. Observe schemas live from your facts or declare schema:* metadata whenever you want structure.",
  },
  {
    title: "Immutable fact history",
    body: "Every fact is append-only with explicit provenance and timestamps. Retract outdated facts without erasing audit history.",
  },
  {
    title: "Read your own writes",
    body: "Queries read edge-cached R2 segments at a published watermark and seamlessly merge the caller's newest writes via readToken.",
  },
];

export const PROJECTION_CODE = {
  title: "my-db/cloudflare.config.ts",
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
      // Materialize a clean JSON entity dataset directly in R2
      "catalog-dataset": {
        graph: "catalog",
        select: {},
        sink: { kind: "r2", bucket: "catalog-exports", prefix: "entities/" },
      },
    },
  }),
});`,
} as const;

export const PROJECTION_SUBS: readonly SubFeature[] = [
  {
    title: "Real-time Worker & Queue fan-out",
    body: "Deliver changed entity batches straight to your own Worker entrypoint to publish to Cloudflare Queues, refresh search indexes, or trigger workflows.",
  },
  {
    title: "Materialized R2 datasets",
    body: "Export clean, watermark-consistent entity JSON snapshots straight into an R2 bucket for analytics, Iceberg pipelines, or static edge caches.",
  },
  {
    title: "Backfill, retries & DLQ",
    body: "Replay historical changes across time windows whenever you add a new consumer, with exponential backoff and dead-letter handling built in.",
  },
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
    alt: "FateDB Console Datalog query playground returning 1,000 rows in 49 ms across 319 segments",
  },
  {
    id: "agents",
    label: "Agents (MCP)",
    caption: "Every instance ships /mcp behind Cloudflare Access so Claude Code, Codex, pi, and OpenCode inspect schemas and query graphs directly.",
    src: "/screens/agents.png",
    alt: "FateDB Console MCP agent onboarding screen showing claude mcp add command and typed sandbox API",
  },
  {
    id: "graphs",
    label: "Graphs",
    caption: "Inspect every graph in your instance — partition and shard layout, indexed fact counts, R2 segments, and live index lag.",
    src: "/screens/graphs.png",
    alt: "FateDB Console graphs overview listing graphs, partition and shard layout, fact counts, and index lag",
  },
  {
    id: "observability",
    label: "Observability",
    caption: "Watch requests per second, p50 and p99 latency, facts written per second, and per-graph traffic right inside the console.",
    src: "/screens/observability.png",
    alt: "FateDB Console observability dashboard showing requests per second and p99 latency charts",
  },
];

export const CONTROL_SUBS: readonly SubFeature[] = [
  {
    title: "Interactive Datalog playground",
    body: "Test queries against one graph or all of them, inspect exact segment and tail timings, and save recurring queries for your team.",
  },
  {
    title: "Zero-setup /mcp for agents",
    body: "Agents connect to a typed sandbox over Cloudflare Access, read your observed schema, and traverse your knowledge graph without glue code.",
  },
  {
    title: "Private in your account",
    body: "Your control plane runs inside your own Worker behind your Access policy. No hosted third-party dashboard ever touches your data.",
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
    entity: "user:leostera", field: "pref:deploy-target",
    value: { type: "text", value: "cloudflare-workers" }, source: "agent:session-42",
  },
  {
    entity: "repo:fatedb", field: "repo:owner",
    value: { type: "reference", value: "user:leostera" }, source: "agent:session-42",
  },
  {
    entity: "repo:fatedb", field: "repo:gate",
    value: { type: "text", value: "semguard check" }, source: "agent:session-42",
  },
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
