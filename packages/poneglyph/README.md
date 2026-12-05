# `@leostera/poneglyph`

A semantic graph database that runs in your own Cloudflare account, the way you would run your own Postgres rather than use a hosted one. `poneglyph create` makes a project that deploys an **instance**: a Worker whose Durable Objects and R2 bucket hold your graphs. Your Workers bind to it and call it over RPC. Version 0.x has no stable compatibility promise.

## Create your database

```sh
bunx @leostera/poneglyph create my_db
cd my_db
bun install
bun run deploy
```

`my_db/index.ts` re-exports the instance Worker from this package, and `my_db/cloudflare.config.ts` configures it with `poneglyph({ name, entrypoint, grants })` from `@leostera/poneglyph/cloudflare`. The first deploy creates the Worker `my-db`, its Durable Objects and the R2 bucket `my-db-index`. It needs the Workers Paid plan: the instance raises its CPU and subrequest limits for large queries. Without a [console](#the-console-and-agents), the instance has no public URL: only Workers in the same account can reach it, through a service binding.

## Use it from your Worker

Bind the instance in your app's `cloudflare.config.ts`, with the client id that its grants name:

```ts
env: {
  PONEGLYPH: bindings.worker({ worker: "my-db", props: { clientId: "my-app" } }),
},
```

Install `@leostera/poneglyph` in the app for its types, and call the instance:

```ts
import type PoneglyphService from "@leostera/poneglyph/server";

type Env = { PONEGLYPH: Service<PoneglyphService> };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    using graph = await env.PONEGLYPH.getGraph({ graphId: "release-assistant" });
    // Keep the token and the exact facts if you may need to retry after an unavailable write.
    const written = await graph.transact([
      {
        source: "agent:release-assistant",
        entity: "app:service:auth-api",
        field: "app:service:blocked-by",
        value: { type: "reference", value: "app:task:rotate-key" },
      },
      {
        source: "agent:release-assistant",
        entity: "app:task:rotate-key",
        field: "app:task:status",
        value: { type: "text", value: "open" },
      },
    ], { clientRequestToken: "release:seed-001" });
    if (!written.ok) return Response.json(written.error, { status: 400 });
    // The handle sends the read token of its last answer, so this query sees the write at once.
    const read = await graph.query(
      'app:service:blocked-by(Service, Task), app:task:status(Task, "open")',
    );
    if (!read.ok) return Response.json(read.error, { status: 400 });
    const { txId, readToken } = written.value;
    const { rows, watermark } = read.value;
    return Response.json({ txId, readToken, watermark, rows });
  },
};
```

`getGraph` returns a handle with `transact`, `query` and `getSchema`. Every operation answers a plain `Result` (`{ ok: true, value }` or `{ ok: false, error }`), so the same typed value crosses Workers RPC and Durable Objects without rebuilding ([RFD0015](../../docs/rfds/RFD0015-results.md)): a read-only grant's handle answers `{ ok: false, error: { kind: "denied", … } }` from `transact`. Two complete apps do this: the [quickstart](../../examples/quickstart/) and a shared [TODO list](../../examples/shared-todo/) with live updates. For one independent read, `env.PONEGLYPH.query({ graphId, query, readToken? })` returns the result without a handle, in its own execution context and request budgets.

## Values

A fact's value is tagged with its type. Write it as JavaScript holds it, and a query returns it the same way ([RFD0014](../../docs/rfds/RFD0014-typed-values.md)):

| Type | A write gives | A query returns |
| --- | --- | --- |
| `text`, `reference` | a string | a string |
| `number` | an integer of any size: a bigint, a safe integer, or its digits | a bigint |
| `decimal` | a decimal of any precision: a finite number, or a string such as `"19.90"` or `"1.5e-3"` | its digits, written out, as a string: `"19.9"` |
| `boolean` | `true` or `false` | a boolean |
| `date` | a `Date`, or `"YYYY-MM-DD"` | a `Date` at its midnight in UTC |
| `date_time` | a `Date`, or RFC 3339 with an offset | a `Date`; it is stored in UTC, to the millisecond |
| `bytes` | a `Uint8Array`, or byte values | a `Uint8Array` |
| `list`, `map` | an array, or an object, of tagged values | an array, or an object, of values |
| `null` | `{ type: "null" }` | `null` |

Each variable of a row holds the value of the fact that first binds it, and an entity is its id. An atom matches a value of its own kind: `"open"` matches text and references, `42` an integer, `4.2` a decimal. `=`, `<` and the other comparisons compare integers and decimals by value. `JSON.stringify` cannot hold a bigint, so turn numbers into strings or numbers before you send rows on as JSON.

## Local development

`bun run dev` in the instance's project runs it on its own. An app's own `cf dev` session should run the instance too, so that the binding's props reach it: a call from another dev session arrives without them, and is denied. In the app's `vite.config.ts`:

```ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { devInstance } from "@leostera/poneglyph/cloudflare";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare({
    auxiliaryWorkers: [devInstance({ name: "my-db", grants: { "my-app": { "*": ["read", "write"] } } })],
  })],
});
```

It runs only in dev: the app deploys alone, and binds to the instance its own project deploys. Local data lives in the app's `.cloudflare/state/`.

## Grants

`grants` in the instance's `cloudflare.config.ts` say which apps may read or write which graphs, by the `clientId` each app binds with: `{ "my-app": { "tasks": ["read", "write"], "*": ["read"] } }`. `"*"` covers every graph the client has no entry of its own for, and an entry with no permissions denies its graph. Writing requires reading. Without grants, every call is denied. The config fails to load on a malformed grant, naming it. Change them and deploy again.

Any Worker in the account can bind with any client id, so grants keep apps apart; they do not protect a graph from someone who can deploy to the account.

## The console and agents

An instance can serve a console, and an MCP endpoint for agents, on a hostname of a zone in its account ([RFD0012](../../docs/rfds/RFD0012-console-and-agents.md)). The console shows its graphs, their partitions, index shards and lag, schemas, entities and what references them, a query console, and the grants. Put a [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/) application on the hostname first, then:

```ts
worker: poneglyph({
  name: "my-db",
  entrypoint,
  grants: {
    "my-app": { "*": ["read", "write"] },
    console: { "*": ["read"] },
  },
  console: {
    hostname: "db.example.com",
    access: { teamDomain: "<team>.cloudflareaccess.com", aud: "<the application's AUD tag>" },
  },
}),
```

The instance checks the Access token on every request, and refuses all of them without one. Everyone Access lets in acts as the client id `console` (or `console.clientId`), so the grants decide what they see; with the write grant, the console can also make graphs.

Agents connect to `https://db.example.com/mcp`, with an Access service token's `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. It has one tool, `execute`: the agent writes JavaScript against a typed, read-only API (`poneglyph.graphs()`, and per graph `query`, `schema`, `status` and `entity`), and the instance runs it in a sandbox with no network ([Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/)) and returns what it returns. A Worker in the account reaches the same endpoint through its binding, as its own client id, with no console: `env.PONEGLYPH.fetch("https://poneglyph/mcp", { method: "POST", body })`.

## Describe your graph

A graph's schema is facts too: its classes, fields and value types are entities, and facts in the `schema:*` fields say what they are, in the style of RDF Schema and OWL ([RFD0013](../../docs/rfds/RFD0013-schemas.md)). Write them with `transact`, like any facts; writing them again changes nothing.

```ts
import { SCHEMA, valueType } from "@leostera/poneglyph";

const source = "todo:schema:v1";
const ref = (value: string) => ({ type: "reference", value }) as const;
const text = (value: string) => ({ type: "text", value }) as const;
await graph.transact([
  { source, entity: "todo:kind:task", field: SCHEMA.type, value: ref(SCHEMA.class) },
  { source, entity: "todo:kind:task", field: SCHEMA.label, value: text("Task") },
  { source, entity: "todo:task:title", field: SCHEMA.type, value: ref(SCHEMA.field) },
  { source, entity: "todo:task:title", field: SCHEMA.label, value: text("Title") },
  { source, entity: "todo:task:title", field: SCHEMA.doc, value: text("What the task is.") },
  { source, entity: "todo:task:title", field: SCHEMA.domain, value: ref("todo:kind:task") },
  { source, entity: "todo:task:title", field: SCHEMA.range, value: ref(valueType("text")) },
  { source, entity: "todo:task:title", field: SCHEMA.subfieldOf, value: ref(SCHEMA.label) },
  { source, entity: "todo:task:title", field: SCHEMA.functional, value: { type: "boolean", value: true } },
]);
```

The vocabulary covers labels and docs, a class's superclasses (`subclassOf`), a field's `domain`, `range`, `subfieldOf` and `inverseOf`, and whether it is `functional`, `inverseFunctional`, `transitive` or `symmetric`. An entity names its classes in `SCHEMA.type`, or in a field of yours that is a subfield of it. A schema describes and never refuses a write: the console's Schema tab shows each class and field, and checks the facts against what the schema declares.

## Projections

Declare projections statically in `cloudflare.config.ts` to stream watermark-sealed entity changes out of a graph without slowing `transact` ([RFD0016](../../docs/rfds/RFD0016-projections.md)). Each projection selects changed entities by entity kind, field, or Datalog `where` clause, deduplicates entity IDs per batch, retries failures with backoff, optionally parks exhausted batches in a dead-letter queue, and supports start/stop, replay, and online backfill from the Console's **Projections** tab.

```ts
poneglyph({
  name: "my-db",
  entrypoint,
  grants,
  projections: {
    "crew-sync": {
      graph: "onepiece",
      select: { entityKind: "onepiece:class:crew", fields: ["onepiece:bounty"] },
      sink: { kind: "worker", worker: "crew-projector", entrypoint: "CrewProjector" },
    },
    "entities-r2": {
      graph: "onepiece",
      select: { entityKind: "onepiece:class:crew" },
      sink: { kind: "r2", bucket: "my-entities-export" },
    },
  },
});
```

A Worker RPC sink implements `ProjectionSink`:

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ProjectionDelivery, ProjectionSink } from "@leostera/poneglyph";

export class CrewProjector extends WorkerEntrypoint implements ProjectionSink {
  async onProjectionBatch(batch: ProjectionDelivery): Promise<void> {
    // Handle changed entity IDs inline (query Poneglyph) or enqueue to a Cloudflare Queue.
    console.log(batch.graph, batch.watermark, batch.entities);
  }
}
```

The built-in R2 projection (`kind: "r2"`) writes one JSON object per entity (`{ id, graph, watermark, updatedAt, facts }`) to `entities/{ns}/{kind}/{id}.json` by default (customizable via `prefix`). When all facts on an entity are retracted, the object remains with `facts: []` as an explicit tombstone.

## Upgrading

```sh
bun add @leostera/poneglyph@0.5
bun run deploy
```

Releases are MAJOR.minor, and the patch number stays 0: `0.1.0`, `0.2.0`, `0.3.0`, `0.4.0`, `0.5.0`, `0.6.0`, `0.7.0`, `0.8.0`, `0.9.0`, … Before 1.0 any minor release may break, and `^0.9.0` never upgrades across one, so read the release's notes before you change the version. The instance project needs no other change: `index.ts` re-exports whatever the package's instance Worker exports.

## Never change once there is data

- **The Worker's name.** It owns the Durable Objects of every graph: under another name, the instance starts empty.
- **The bucket,** `<name>-index` unless the config names another.

## Reading your writes

A graph's index trails its writes by a few seconds: a query reads the index at the graph's **watermark**, the newest moment it holds every write of. A write is acknowledged once its partition has stored it, before the index has it. Each graph handle therefore keeps a **read token**, merged from every answer it gets and sent with every call, and a query adds the caller's own writes above the watermark: one handle always reads its own writes. Other callers see them once the watermark passes them.

- `readToken` sends another token for one call instead, such as the `readToken` of an answer another request got. The handle's own token is left as it is.
- `consistency: "snapshot"` reads at a watermark that covers the token's writes, waiting up to five seconds for the index (then `{ ok: false, error: { kind: "unavailable", … } }`), instead of adding them from partitions: every caller reading at that watermark gets the same answer. The default is `"own-writes"`.

The instance mints a transaction ID for each submission and returns it only in the successful receipt, `{ txId, replayed, readToken }`. Failures do not expose it, because delivery may be unknown (`kind: "unavailable"`). Nothing retries automatically. To retry one logical request safely, provide the same optional `clientRequestToken` (a non-empty string of at most 256 UTF-8 bytes) and exact facts: within the graph's token window (five minutes by default) a retry answers with the original transaction and `replayed: true`, concurrent duplicates share one outcome, and changed facts answer `{ ok: false, error: { kind: "conflict", … } }`. After the window, the same call is a new transaction, ordered after everything before it. Without a token, each submission is a new transaction.

## API and architecture limits

`query` accepts the supported Datalog **source string**. Query objects/builders are not currently a public request format. `getSchema()` is a read-only observation of active fields and root FactValue tags at one watermark, plus the caller's own writes; it is not schema enforcement or a completeness claim. A graph needs no registration or schema: its first write creates it. To say what its fields and kinds of entities mean, see [Describe your graph](#describe-your-graph).

The instance stores each graph in partitioned logs ([RFD0008](../../docs/rfds/RFD0008-fast-state-facts.md)). A write is one row in one of the graph's partitions, picked by the write's client request token, or at random without one. Index shards move each closed 50 ms epoch of every partition into immutable segments in R2, and the watermark is the newest epoch all of them hold. A graph starts with 16 partitions and one index shard, and grows as it is written: past about 300 calls a second a partition it at least doubles its partitions, up to 512, and an index shard that falls behind splits in two ([RFD0011](../../docs/rfds/RFD0011-growing-graphs.md)). Writes are ordered by their keys, (epoch, partition, offset) on a hybrid clock, not by one graph-wide sequence; a fact is active when its last write in that order asserts it. Retracting an inactive fact is stored and changes nothing. A transaction holds at most 1,000 facts and 1,000,000 bytes; a query returns at most 10,000 rows, reads at most 50,000 facts and answers within 10 seconds.

## The HTTP client

`createDatabase({ url, graphId })` speaks Poneglyph's graph routes over HTTP (`/v1/graphs/:id/transactions`, `query`, `schema`), with the same calls, read tokens and `Result` failures as a graph handle, and accepts `headers` and an injectable `fetch`. An instance serves those routes only over RPC: the instance Worker runs this client in process. Its hostname, when it has a console, serves the console's API and `/mcp`, not these routes.

## Portable fact and query primitives

```ts
import { parseFactDrafts, parseDatalogQuery } from "@leostera/poneglyph";

const facts = parseFactDrafts([{
  source: "agent:release-assistant",
  entity: "app:task:rotate-key",
  field: "app:task:status",
  value: { type: "text", value: "open" },
}]);
if (!facts.ok) throw new Error(facts.error.message);

const query = parseDatalogQuery('app:task:status(Task, "open")');
if (!query.ok) throw new Error(query.error.message);
```

Parsers return typed `ParseResult` values rather than silently coercing malformed input. The package also exports fact/value/identifier types, the Datalog AST, `FactSource`, and the evaluator. Query syntax is a bounded subset; it is not general SQL or recursive Datalog. These entries run anywhere: only `@leostera/poneglyph/server` needs the Workers runtime, and only `@leostera/poneglyph/cloudflare` needs the `cf` CLI's config.

## Build and publish

The package name is scoped because the unscoped npm name `poneglyph` is already taken. `publishConfig.access` is set to `public`; `prepublishOnly` runs the local package checks and `prepack` builds ESM JavaScript and TypeScript declarations into `dist/` before packing.

```sh
# From the repository root:
bun install --frozen-lockfile
bun run build:package
cd packages/poneglyph
npm pack --dry-run
npm publish --access public
```

Publishing requires an npm account authorized for the `@leostera` scope and a fresh version in `package.json`. Versions are MAJOR.minor: every release bumps one of them and the patch number stays 0.

## License

MIT, see [LICENSE](LICENSE).
