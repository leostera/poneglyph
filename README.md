<p align="center">
  <h1>
    <img src="assets/poneglyph.svg#svgView(viewBox(240,240,560,560))" alt="Poneglyph" width="64" height="64">
    Poneglyph
  </h1>
</p>

## What Poneglyph is

Poneglyph is an experimental, embeddable semantic graph database for Cloudflare Workers. It helps an application keep durable knowledge that is more useful as connected facts than as isolated records or a growing prompt: who owns a task, which service it blocks, where a decision came from, and what has changed since.

Poneglyph is a database you run in your own Cloudflare account, the way you would run your own Postgres—not a hosted database service, agent, or end-user app. `bunx @leostera/poneglyph create my_db` makes a project that deploys an instance: a Worker that stores each graph in partitioned logs on Durable Objects, with its index in R2 ([RFD0008](docs/rfds/RFD0008-fast-state-facts.md)). Your Workers bind to the instance and call it over RPC ([RFD0009](docs/rfds/RFD0009-self-hosted-instances.md)). The npm package, [`@leostera/poneglyph`](packages/poneglyph/README.md), holds the instance, its config helper, the `create` command, and the client and Datalog primitives.

## What you can build with it

Poneglyph is a fit for application data whose value comes from relationships and provenance, for example:

- Shared memory for agents across sessions: people, projects, documents, decisions, and their sources.
- Team workflows: tasks, owners, dependencies, release readiness, and related services.
- A connected knowledge map: concepts and references that can be queried together instead of copied into denormalized blobs.

These are application patterns, not prebuilt products. Your application defines its own entities, fields, and rules.

## What it gives your application

- **Traceable facts:** write assertions with a source and transaction ID; represent corrections as new evidence rather than erasing history.
- **Relationship queries:** ask questions that join facts across entities, using Poneglyph's bounded Datalog subset.
- **Atomic changes:** a multi-entity transaction becomes visible all at once, rather than exposing a half-finished move or update.
- **Consistent reads that keep up with you:** each query reads the graph at one watermark, a few seconds behind its writes, plus the caller's own newer writes, so an application always reads what it wrote.
- **Derived views:** query indexes built from the durable facts, and replayable from them.

Poneglyph favors those semantics over a general-purpose SQL surface, an analytics warehouse, or unbounded queries. It is still a prototype; see [the limits](#prototype-status-and-limits) before choosing it for a workload.

## Workspace

This is a Bun workspace. Install **Bun 1.4.2** and **Node.js 26**: Bun manages dependencies and scripts; Node runs the Cloudflare/Vitest/Miniflare harnesses.

| Package | Purpose |
| --- | --- |
| [`packages/poneglyph`](packages/poneglyph/) | The npm package: the instance Worker and its storage, its config helper, `poneglyph create`, the client and the Datalog primitives |
| [`packages/poneglyph-mcp`](packages/poneglyph-mcp/) | Reusable read-only Agents SDK MCP tools/handler and HTTP composition |
| [`packages/poneglyph-bench`](packages/poneglyph-bench/) | Hosted benchmarks: an open-loop load generator, query pools, results and charts |
| [`packages/write-path-bench`](packages/write-path-bench/) | The pinned One Piece corpus, prepared as facts |
| [`tests/conformance`](tests/conformance/) | Independent correctness oracle and disk-backed E2E tests within the root test battery |
| [`examples/quickstart`](examples/quickstart/), [`examples/shared-todo`](examples/shared-todo/) | Apps that bind an instance: the smallest one, and a shared TODO list with live updates |
| [`sites/poneglyph.dev`](sites/poneglyph.dev/) | The project's landing page |

One root `bun.lock` pins dependencies. Private harnesses link the library with `workspace:*`, consuming its built package exports. From the repository root:

```sh
bun install --frozen-lockfile
bun test                   # the complete unified Vitest battery
bun run check              # workspace typechecks and the same test battery
bun run build              # the package, the instance Worker, and every example and site
bun run test:focused       # optional focused correctness subset
# bun run test:small       # optional declared-case warm/cold checkpoint
```

At the repository root, `bun test`, `bun run test`, and `bun run check` all enter one Vitest test battery configured by [`vitest.config.ts`](vitest.config.ts). It contains separate Worker/Miniflare and Node-environment projects, including the independent oracle and disk-backed crash/recovery scenarios; these are coverage groups in one runner, not a separate conformance package or local-versus-remote test system. Bun discovers only a small compatibility wrapper that starts the Vitest command. No hosted tests, corpus loads or performance benchmarks run by default. The conformance oracle in `tests/conformance` still drives the storage RFD0008 replaced, and is being moved onto the new storage; until then the battery does not certify it.

## Try it locally

`bun run dev` runs the [quickstart](examples/quickstart/) app with a local instance beside it; no Cloudflare account resources are created:

```sh
bun install --frozen-lockfile
bun run build:package
bun run dev
curl -X POST http://localhost:5173/release
```

Each example is an app Worker that binds an instance, as yours would. Each has `dev`, `build`, `typecheck` and `check`; its tests run the app and an instance together in Miniflare, and its `smoke` script checks a deployed copy, which the default gates never run. Graph IDs use lowercase letters, digits, and hyphens. Answers include the watermark they read at and a read token: a graph handle sends its last one back, so its next call sees its own writes.

There is one storage implementation, in `packages/poneglyph/src/storage/` ([RFD0008](docs/rfds/RFD0008-fast-state-facts.md)). A write is one row in one of the graph's partition logs, Durable Objects picked by the write's client request token. Index shards move each closed 50 ms epoch into immutable segments in R2 and publish the graph's watermark; queries read the segments at the watermark and add the caller's own newer writes from the partitions. Writes are ordered by a hybrid clock, (epoch, partition, offset), not by one graph-wide sequence. A graph's partitions and index shards grow with its load ([RFD0011](docs/rfds/RFD0011-growing-graphs.md)). Multiple graph IDs remain separate graphs.

## Deploying to Cloudflare

`bunx @leostera/poneglyph create my-db` makes a project that deploys an instance to your account; your apps then bind it ([package README](packages/poneglyph/README.md), [RFD0009](docs/rfds/RFD0009-self-hosted-instances.md)). Deploying creates billable resources, and an instance needs the Workers Paid plan. Nothing in this repository deploys an instance; `packages/poneglyph-bench` deploys its own hosted benchmarks, to throwaway resources. Do not run large capacity or throughput experiments against a shared or production deployment.

## Prototype status and limits

`0.1.0` is on npm and experimental: it is not a compatibility promise or a production SLA. A transaction holds at most 1,000 facts and 1,000,000 bytes. A query reads at most 50,000 fact writes and returns at most 10,000 rows and 2,000,000 bytes, within 10 seconds. Other callers see a write once the watermark passes it, a few seconds after it is acknowledged. [RFD0008](docs/rfds/RFD0008-fast-state-facts.md) records what its prototype measured on Cloudflare, and the conditions: they are not production capacity or tail-latency claims.

## Technical details

The existing [RFDs](docs/rfds/) are authoritative for design decisions and contracts. READMEs provide orientation and runnable examples; they do not define a separate design contract.

[RFD0008](docs/rfds/RFD0008-fast-state-facts.md) is the storage design, with its measurements; its protocol is modelled as an executable [tsmodel spec](specs/README.md). RFD0003 to RFD0007 describe the storage it replaced and the designs before it, with their evidence ([write-path results](packages/write-path-bench/results/README.md) among it); historical Rust architecture records describe prior designs.

## License

MIT, see [LICENSE](LICENSE).
