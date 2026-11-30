# @leostera/poneglyph-worker

Private, deployable Workers RPC service for canonical Poneglyph storage. No public custom domain, workers.dev, preview URL, HTTP database endpoint or second storage implementation.

```ts
using graph = await env.PONEGLYPH.getGraph({ graphId: "onepiece" });
const result = await graph.query('wiki:page:title(Page, "Monkey D. Luffy")');
// Only a binding principal with write permission can do this:
const receipt = await graph.transact(facts, {clientRequestToken: "my-app:operation:one"});
// receipt is { txId, replayed, readToken }, minted by the service once the write is stored.
```

For independent reads, the service also exposes a one-shot RPC that returns data rather than a capability:

```ts
const result = await env.PONEGLYPH.query({
  graphId: "onepiece",
  query: 'wiki:page:title("wiki:onepiece:page:Monkey%20D.%20Luffy", Title)',
  readToken: receipt.readToken, // optional: also read the writes this token has seen
});
```

Each top-level query authenticates/authorizes the binding identity again. Unlike many calls on one long-lived `getGraph` handle, it has its own server execution context and request budgets. The caller still has its own invocation limits: a load generator must issue independent incoming requests, not thousands of calls inside a single Worker request. This API is not a cache or a latency guarantee.

Reads are at the graph's watermark, a few seconds behind writes, plus the caller's own writes above it ([RFD0008](../../docs/rfds/RFD0008-fast-state-facts.md)). A handle carries its session's read token from call to call, so it reads its own writes. Across requests, as from one page load to the next, pass the `readToken` of an earlier answer. With `consistency: "snapshot"`, a read instead waits until the watermark has passed the token's writes.

The binding's deployment-controlled `props.clientId` identifies the application. Deployment-owned JSON grants map that identity to allowed graphs and `read`/`write` permissions. Missing/malformed identity/policy, unknown clients and ungranted graphs deny access before storage. The generic runtime contains no application names or One Piece rules; the initial grants live in `cloudflare.config.ts`.

Read handles expose the same typed method shape but their write methods **always deny on the server**, before parsing facts or accessing storage. This is not advisory metadata/TypeScript enforcement. A write-enabled subclass supplies the canonical write operation. Handle acquisition does not create durable state. Handles delegate their captured authority when shared and do not survive the caller's invocation; dispose them with `using`. Static grants are captured at acquisition, not an immediate-revocation control plane.

Public RPC writes mint transaction IDs on the service and return `{ txId, replayed, readToken }` once the write is stored. To replay one logical request after uncertain delivery, resend the same `clientRequestToken` (up to 256 UTF-8 bytes) and exact facts. It is graph-scoped, and the graph answers with the first write for as long as it holds that write's row: at least 5 minutes, and until the index has it. After that, a retry is a new write. A replay from another session is answered once the index covers the write. Changed facts conflict. RPC failure/disconnection/timeout does not prove abort, and errors do not disclose an internal transaction ID. There are no automatic retries. RPC accepts no `AbortSignal`; HTTP clients retain their existing signal support. Results preserve complete tagged rows and duplicates, with their watermark, consistency, read token and metrics.

`poneglyph.svc.leostera.dev` is a logical service name, **not a registered public custom domain**. Consumers use service bindings, not DNS. See [RFD0006](../../docs/rfds/RFD0006-public-read-only-mcp-playground.md) for policy trust, RPC boundaries, rollout and evidence limitations.

```sh
# From repository root; default gates remain offline.
bun run build:package
bun run --cwd packages/poneglyph-worker check
bun run --cwd packages/poneglyph-worker build
# Explicit cloud operation, requires authorization:
bun run --cwd packages/poneglyph-worker deploy
```

## Isolated control-plane validation deployment

The `mavplus-validation` cf mode selects the existing private `poneglyph-mavplus-validation-worker` name. It adds one graph-scoped grant: `playground-loader` may read/write `control-plane-validation`. The default mode still selects `poneglyph-service-worker` with its existing grants. The validation Worker has no public domain, workers.dev, or preview URL. A deploy does not create test facts or run the live test.

The first deploy of either mode after RFD0008's hard cutover deletes the Worker's four Durable Object classes of the replaced storage, and every graph stored in them. It adds the partition, index shard and root classes, and binds the R2 bucket `<worker name>-index`. Reload the graphs afterwards. `evidence/` holds the measurements of the replaced storage that RFD0004 cites.

```sh
cd packages/poneglyph-worker
cf deploy --mode mavplus-validation --dry-run
# Only after verifying the selected Worker/config and receiving explicit approval:
cf deploy --mode mavplus-validation --message "isolated control-plane test grant"
```

This private package exports Worker source/config for in-workspace cf composition. It is not a new published npm storage-embedding API. The old canonical validation Worker/harness remains separate; this service does not expose its testing/admin routes.
