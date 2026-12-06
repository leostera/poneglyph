import links from "./links.json" with { type: "json" };

export const LINKS = links;

export const AGENTS = ["pi", "claude", "codex", "opencode"] as const;

export const ONBOARD_PROMPT = `Fetch and follow the instructions at ${LINKS.origin}/llms.txt to set up FateDB in this project.`;

export const CREATE_CMD = "bunx fatedb create my-db";

export type SubFeature = Readonly<{
  title: string;
  body: string;
}>;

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
\`);
// -> [{ Film: "film:spirited-away", Person: "person:miyazaki", Title: "Spirited Away" }]`,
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
    title: "Worker RPC & Queue fan-out",
    body: "Deliver changed entity batches straight to your own Worker entrypoint to publish to Cloudflare Queues, refresh search indexes, or trigger workflows.",
  },
  {
    title: "Materialized R2 datasets",
    body: "Export clean, watermark-consistent entity JSON snapshots straight into an R2 bucket for analytics, Iceberg pipelines, or static edge caches.",
  },
  {
    title: "Backfill, retries & DLQ",
    body: "Replay historical changes across time windows when you add a new consumer, with exponential backoff and dead-letter handling built in.",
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
    id: "schema",
    label: "Observed schema",
    caption: "Explore classes, fields, and value types inferred directly from facts or declared with schema:* — zero migrations required.",
    src: "/screens/schema.png",
    alt: "FateDB Console observed schema browser showing entity classes, fields, and value types",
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
    title: "Built-in MCP server",
    body: "Expose a typed /mcp sandbox behind Cloudflare Access so agents explore your observed schema and compose multi-step Datalog queries safely.",
  },
  {
    title: "Private web console",
    body: "Query playground, graph explorer, observed schema browser, per-app grants, and live observability ship inside your instance Worker.",
  },
  {
    title: "Zero third-party telemetry",
    body: "Your control plane lives in your Cloudflare account behind your Access policy. No hosted SaaS dashboard ever sees your facts.",
  },
];

export const INFRA_CODE = {
  title: "terminal",
  code: `$ bunx fatedb create my-db
Created my-db: the FateDB instance "my-db".

$ cd my-db && npm install && npm run deploy
  Durable Objects: PartitionDO, IndexShardDO, GraphRootDO, ProjectionDO
  R2 Bucket:       my-db-index
  Deployed my-db in 6.3s

# Bind from any Worker in the same Cloudflare account:
# FATEDB: bindings.worker({ worker: "my-db", props: { clientId: "my-app" } })`,
} as const;

export const INFRA_GRANTS_CODE = {
  title: "my-db/cloudflare.config.ts",
  code: `worker: fatedb({
  name: "my-db",
  entrypoint,
  // Unknown callers are denied before touching storage
  grants: {
    "agent-runtime": { memory: ["read", "write"] },
    "catalog-api":   { catalog: ["read"] },
    "console":       { "*": ["read", "write"] },
  },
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
    body: "Runs purely on Workers, Durable Objects, and R2. No clusters or always-on instances: idle graphs cost pennies in object storage and scale with real traffic.",
  },
  {
    title: "Web-scale automatically",
    body: "Partitioned write logs, auto-splitting index shards, and immutable R2 segments expand with your graph — no manual resharding or downtime.",
  },
  {
    title: "Fast where it counts",
    body: "Parallel partitioned writes, single-digit ms colo-cached reads with maxStalenessMs, and batched queryMany page loads that deduplicate R2 reads.",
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
