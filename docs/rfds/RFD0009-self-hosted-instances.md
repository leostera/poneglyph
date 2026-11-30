# RFD0009: Self-hosted instances

## Status

Accepted (2026-11-30), at the owner's decision: Poneglyph ships as one npm package, `@leostera/poneglyph`, whose `create` command makes a project that deploys an instance to the user's own Cloudflare account, and apps bind to the instance. Version 0.1 implements it, and was published to npm as `@leostera/poneglyph@0.1.0` on 2026-11-30. The control plane of 0.2 is outlined here and gets its own RFD.

## Summary

`bunx @leostera/poneglyph create my_db` writes a project of a few files: `index.ts` re-exports the instance Worker from the package, and `cloudflare.config.ts` configures it with `poneglyph({ name, entrypoint, grants })`. `bun run deploy` creates the Worker, its Durable Objects and its R2 bucket, in the user's account. Apps bind to the instance by name with `props: { clientId }`, and call it over RPC: `getGraph` returns a graph handle with `transact`, `query` and `getSchema`. It is running your own Postgres, not using a hosted one.

## Context

Before this RFD, the published package held only the HTTP client and the Datalog primitives. The storage could only be deployed from the repository, by one of three Workers: the one in `packages/poneglyph`, which served the graph routes with no authentication; the private RPC service in `packages/poneglyph-worker`; and the benchmark API, behind Access.

The owner asked for `npm add @leostera/poneglyph`, then a `cloudflare.config.ts` that says to deploy Poneglyph. Two facts shaped the answer:

- **A `cloudflare.config.ts` defines one Worker.** `CloudflareConfig` has one `worker` (and containers), in `cf` 1.0.0-beta.14 (config schema 0.24.1) and in 1.0.0-rc.7 (1.0.0-rc.5). A Worker that a binding names is only a name, or a definition used for its types. Tested with a package installed from a tarball: the app's build output reduced the binding to `"worker": "spike-db"`, and nothing deployed that Worker. The playground's deploy only got the RPC service deployed because its script ran the service's deploy first.
- **FokosDB embeds itself** ([lambrospetrou/fokosdb](https://github.com/lambrospetrou/fokosdb)). The user subclasses its Durable Object classes, exports them from their own Worker, writes the bindings and migrations into `wrangler.jsonc`, and calls the Durable Objects in process. Tested the same shape with a `cf` helper: it builds from a tarball and runs end to end.

Embedding was proposed; the owner chose a scaffolded instance instead, because one instance serves any number of apps, and because it gives a control plane one thing to manage per database.

## Decision

1. **One package, four entries.** `@leostera/poneglyph` is the client, the fact and Datalog primitives and their types, and runs anywhere. `/server` is the instance Worker: `PoneglyphService` (default) and the `PartitionDO`, `IndexShardDO` and `GraphRootDO` classes; only it needs the Workers runtime. `/cloudflare` is the config helper and runs in Node when `cf` loads a config. The `poneglyph` bin is the CLI. `packages/poneglyph-worker` is folded into the package; its evidence moved to [`RFD0004-evidence`](RFD0004-evidence/).
2. **`create` writes a project, not a template engine.** `index.ts` is `export * from "@leostera/poneglyph/server"` and its default, so an upgrade is a version bump and a deploy, with no change to the project. The Worker's name comes from the directory (`my_db` → `my-db`) or `--name`, and must leave room for the bucket, `<name>-index`. `create` never writes into a directory that has files. It pins the tooling this release is tested with: `cf` 1.0.0-beta.14, `@cloudflare/vite-plugin` 2.0.0-beta.sha-91c870c02, `vite` 8.3.4.
3. **The instance has no public URL.** `workersDev` and `previewUrls` are off and it has no domains; its `fetch` answers 404. Only a service binding in the same account reaches it. Its limits are those queries need: 30 s of CPU and 100,000 subrequests, which require the Workers Paid plan.
4. **Grants name apps and graphs.** An app binds with `props: { clientId }`, and the instance's `grants` map client ids to graph ids, or `"*"` for every graph the client has no entry of its own for, to `read` or `read` and `write`. An exact entry wins over `"*"`, so an empty one denies its graph. The helper parses the grants when the config loads and names the first bad entry; at runtime a malformed policy denies everything. Grants keep apps apart: anyone who can deploy to the account can bind with any client id.
5. **Local development runs the instance in the app's dev session.** A call between two `cf dev` sessions, through the local dev registry, arrives with `ctx.props` empty (measured: `{}`), so the instance denies it. `devInstance({ name, grants })` is an auxiliary Worker for the Vite plugin, dev only, that runs the package's instance Worker in the app's session, where props arrive. The app's production build holds the app alone (measured: 1.45 kB, the binding and its props). The helpers return plain data typed exactly, because `cf`'s `WorkerConfig` does not type-check as the plugin's `InputWorkerConfig` (same `@cloudflare/config` 0.24.1); the plugin takes only a path as an entrypoint, so `devInstance` gives one.
6. **Versions are MAJOR.minor.** npm needs three numbers; the patch stays 0. Before 1.0 any minor may break, and `^0.1.0` never upgrades across one.
7. **What never changes once there is data.** The Worker's name, which owns the Durable Objects; the bucket; a graph's id, which fixes its partitions (`-p<n>`, else 16). The helper exposes no setting that changes a graph's layout.

## Validation

Measured on 2026-11-30, from a tarball packed by `npm pack`, outside the repository: `bunx --package file:<tarball> poneglyph create my_db` wrote the project; it installed, type-checked and built (one 136.55 kB bundle, with the three classes, the bucket, the grants and the limits); an app whose code and `vite.config.ts` follow the package README type-checked against the published declarations, and that only binds it, running the instance through `devInstance`, wrote a transaction and read it in the same handle before the index had it, read nothing in another request without the token and the row with it, got `replayed: true` and the same transaction ID on a retry, was refused a malformed graph id, and read the row from the index alone 3 s later. Unit tests cover the helper, the grants (including `"*"`), the CLI and the RPC service over real partitions, shards and R2 in Miniflare.

Measured the same day in production, on throwaway resources in `lostera-individual-account`:

- `cf deploy` of an instance scaffolded from the tarball created the Worker, its three Durable Object classes and the R2 bucket, which the deploy provisioned itself, and deployed no targets: no `workers.dev` URL, routes or domains.
- An app on a custom domain behind Access bound it twice, as a read-write and a read-only client. Props arrived over the production service binding: the read-write client wrote, the read-only one read and was refused a write, and a malformed graph id was refused.
- A handle read its own write before the index had it (watermark 0, one transaction from the partition). A one-shot read without the token right after saw nothing, and with it saw the write. A snapshot read with the token waited 962 ms for the index, after which the write was there without a token. A retry returned the same transaction ID with `replayed: true`.
- Removing the read-only client from the grants and deploying denied it on the first call after the deploy returned (0.3 s later). The graph's data was unchanged, and the app kept writing.
- After publishing, `bunx @leostera/poneglyph@0.1 create` from the registry installed, type-checked and built the same bundle.
- Both examples, installed with 0.1.0 from npm and deployed there behind Access, passed their smoke scripts: the quickstart read its write at once and from the index 115 ms into polling, and the shared TODO list's two WebSockets both heard a move, which its mover read at once and a snapshot read converged on.

Not measured: load, latency beyond single calls, and a deploy while writes are in flight.

## Alternatives

- **Embedding, FokosDB's shape.** One Worker and one deploy, with no hop between app and database. Every app that shares a graph would then run its own copy of the storage code against the same Durable Objects, with versions that drift apart, and a control plane would have no single thing to manage.
- **Both Workers in one config.** Not possible: a config defines one Worker.
- **A hosted service.** Out of scope: the user runs Poneglyph in their own account.

## The control plane (0.2)

An instance is the unit a control plane manages, like a Postgres server is to pgAdmin: its graphs and their layouts, their watermarks, index lag and segment counts (the `status` an instance's storage already computes), schemas, a query console, and grants. It needs an authenticated way in that the instance does not have today; Access in front of an admin route of the instance is the first candidate. Its own RFD decides that, and whether the HTTP graph routes are served behind the same authentication.

## Open

- `DEFAULT_PARTITIONS` remains a storage setting for tests: changing it on a live instance routes an existing graph's writes to other partitions, whose reports its root refuses, so its index stops (`storage/operations.ts:48`, `storage/root.ts:72`). The helper does not set it. A graph's layout should come from what its first write stored.
- **Grants are deployed config, so changing one is a deploy.** A change takes effect as soon as the deploy is live, since the instance's Worker checks grants. The Durable Objects move to the new version too: under Cloudflare's default deferred code update (the pinned `cf` sets no other), a busy one resets within five minutes, and calls in flight then fail with a retryable 503; a write retried with its client request token is still stored once, because a partition rebuilds its token map from its rows when it starts. Accepted for 0.1 at the owner's call (2026-11-30). The control plane should keep grants in the instance and change them without a deploy. Client ids also stay self-asserted within the account until apps get credentials of their own.
