# `@leostera/poneglyph`

Experimental TypeScript primitives and an HTTP client for Poneglyph's Cloudflare Worker API. The package includes typed fact/value parsing, a bounded Datalog parser/evaluator, and `createDatabase` for graph writes and queries. It does **not** bundle the storage Workers (partitions, index shards and R2) or provide a direct embedded storage API. Version `0.1.0` has no stable compatibility promise.

## Install

```sh
npm install @leostera/poneglyph
```

## Connect to a Worker

```ts
import { createDatabase, type FactInput } from "@leostera/poneglyph";

const db = createDatabase({ url: "https://your-worker.example" });
const graph = db.defineGraph({ id: "release-assistant" });

const facts: readonly FactInput[] = [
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
];

// Keep this token and the exact facts if you may need to retry after unknown delivery.
const {txId} = await graph.transact(facts, {clientRequestToken: "release:seed-001"});
// The client sends the read token of its last answer, so this query sees the write at once.
const result = await graph.query(
  'app:service:blocked-by(Service, Task), app:task:status(Task, "open")',
);

console.log({ txId, watermark: result.watermark, rows: result.rows });
```

`createDatabase` and `defineGraph` are synchronous local configuration/handle constructors; they do not make a network request. Durable writes and queries are asynchronous. The returned query result contains fully buffered `rows`, the `watermark` it read at, its `consistency`, the next `readToken`, and `metrics`; it is **not** a streaming cursor or pagination API. Current Worker query limits cap results at 10,000 rows.

## Reading your writes

A graph's index trails its writes by a few seconds: a query reads the index at the graph's **watermark**, the newest moment it holds every write of. A write is acknowledged once its partition has stored it, before the index has it. Each client therefore keeps a **read token**, merged from every answer it gets and sent with every call, and a query adds the caller's own writes above the watermark: one client always reads its own writes. Other clients see them once the watermark passes them.

- `readToken` sends another token for one call instead, such as the `readToken` of an answer another process or request got. The client's own token is left as it is.
- `consistency: "snapshot"` reads at a watermark that covers the token's writes, waiting up to five seconds for the index (then a retryable 503), instead of adding them from partitions: every caller reading at that watermark gets the same answer. The default is `"own-writes"`.

You can also bind one graph as the database's default and call `db.transact(...)` and `db.query(...)` directly:

```ts
const db = createDatabase({
  url: "https://your-worker.example",
  graphId: "release-assistant",
});
const {txId} = await db.transact(facts, {clientRequestToken: "release:seed-001"});
```

The server mints a transaction ID for each submission and returns it only in the successful receipt, `{ txId, replayed, readToken }`. Request/network/protocol errors do not expose it, because delivery may be unknown. The client never retries automatically. To retry one logical request safely, provide the same optional `clientRequestToken` (a non-empty string of at most 256 UTF-8 bytes) and exact facts: within the graph's token window (five minutes by default) a retry answers with the original transaction and `replayed: true`, concurrent duplicates share one outcome, and changed facts are refused with 409. After the window, the same call is a new transaction, ordered after everything before it. Without a token, each submission is a new transaction.

## API and architecture limits

`query` accepts the Worker-supported Datalog **source string** and validates it locally before sending it. Query objects/builders are not currently a public request format. `defineGraph({ id })` validates an ID and creates a local graph-scoped client handle; it does not register a graph or persist a schema. `getSchema()` is a read-only observation of active fields and root FactValue tags at one watermark, plus the caller's own writes; it is not schema enforcement or a completeness claim. `defineGraph` intentionally accepts no schema or constraint options.

The Worker stores each graph in partitioned logs ([RFD0008](../../docs/rfds/RFD0008-fast-state-facts.md)). A write is one row in one of the graph's partitions: Durable Objects, 16 by default (a graph ID ending in `-p<n>` has `n`), picked by the write's client request token, or at random without one. Index shards move each closed 50 ms epoch of every partition into immutable segments in R2, and the watermark is the newest epoch all of them hold. Writes are ordered by their keys, (epoch, partition, offset) on a hybrid clock, not by one graph-wide sequence; a fact is active when its last write in that order asserts it. Retracting an inactive fact is stored and changes nothing. Graphs of the storage RFD0008 replaced were not carried over. Multiple graph IDs remain separate graphs.

The client accepts `headers` and an injectable `fetch` function in `createDatabase` configuration for application authentication, testing, or a Worker service-binding adapter. Protect the Worker endpoint at the application boundary; configuring a client header does not itself add authentication to the prototype Worker.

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

Parsers return typed `ParseResult` values rather than silently coercing malformed input. The package also exports fact/value/identifier types, the Datalog AST, `FactSource`, and the evaluator. Query syntax is a bounded subset; it is not general SQL or recursive Datalog.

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

Publishing requires an npm account authorized for the `@leostera` scope and a fresh version in `package.json`. Versions are MAJOR.minor: every release bumps one of them and the patch number stays 0 (`0.1.0`, `0.2.0`, …). Before 1.0 any minor release may break, so `^0.1.0` never upgrades across one.

## License

MIT, see [LICENSE](LICENSE).
