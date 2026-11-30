<p align="center">
  <h1>
    <img src="assets/poneglyph.svg#svgView(viewBox(240,240,560,560))" alt="Poneglyph" width="64" height="64">
    Poneglyph
  </h1>
</p>

## What Poneglyph is

Poneglyph is an experimental, embeddable semantic graph database for Cloudflare Workers. It helps an application keep durable knowledge that is more useful as connected facts than as isolated records or a growing prompt: who owns a task, which service it blocks, where a decision came from, and what has changed since.

Poneglyph is a database library/runtime for product teams building their own Worker applications—not a hosted database service, agent, or end-user app. It stores each graph in partitioned logs on Durable Objects, with its index in R2 ([RFD0008](docs/rfds/RFD0008-fast-state-facts.md)). The scoped npm package, [`@leostera/poneglyph`](packages/poneglyph/README.md), includes portable fact and Datalog primitives plus a typed HTTP client for the prototype's Worker API; it does not bundle or expose the Durable Object storage runtime for direct embedding.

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
- **Derived views:** get current entity views and query indexes built from the durable facts.

Poneglyph favors those semantics over a general-purpose SQL surface, an analytics warehouse, or unbounded queries. It is still a prototype; see [the limits](#prototype-status-and-limits) before choosing it for a workload.

## Workspace

This is a Bun workspace. Install **Bun 1.4.2** and **Node.js 26**: Bun manages dependencies and scripts; Node runs the Cloudflare/Vitest/Miniflare harnesses.

| Package | Purpose |
| --- | --- |
| [`packages/poneglyph`](packages/poneglyph/) | Library, client, storage and the database Worker |
| [`packages/poneglyph-worker`](packages/poneglyph-worker/) | Private graph-scoped Worker RPC service that hosts the storage |
| [`packages/poneglyph-mcp`](packages/poneglyph-mcp/) | Reusable read-only Agents SDK MCP tools/handler and HTTP composition |
| [`packages/poneglyph-bench`](packages/poneglyph-bench/) | Hosted benchmarks: an open-loop load generator, query pools, results and charts |
| [`packages/write-path-bench`](packages/write-path-bench/) | The pinned One Piece corpus, prepared as facts |
| [`tests/conformance`](tests/conformance/) | Independent correctness oracle and disk-backed E2E tests within the root test battery |
| `examples/*` | Three individually built, typechecked and offline-tested client examples |
| [`sites/onepiece.poneglyph.dev`](sites/onepiece.poneglyph.dev/) | The public One Piece playground and read-only MCP endpoint |
| [`sites/poneglyph.dev`](sites/poneglyph.dev/) | The project's landing page |

One root `bun.lock` pins dependencies. Private harnesses link the library with `workspace:*`, consuming its built package exports. From the repository root:

```sh
bun install --frozen-lockfile
bun test                   # the complete unified Vitest battery
bun run check              # workspace typechecks and the same test battery
bun run build              # portable package + Workers + all example/site builds
bun run test:focused       # optional focused correctness subset
# bun run test:small       # optional declared-case warm/cold checkpoint
```

At the repository root, `bun test`, `bun run test`, and `bun run check` all enter one Vitest test battery configured by [`vitest.config.ts`](vitest.config.ts). It contains separate Worker/Miniflare and Node-environment projects, including the independent oracle and disk-backed crash/recovery scenarios; these are coverage groups in one runner, not a separate conformance package or local-versus-remote test system. Bun discovers only a small compatibility wrapper that starts the Vitest command. No hosted tests, corpus loads or performance benchmarks run by default. The conformance oracle in `tests/conformance` still drives the storage RFD0008 replaced, and is being moved onto the new storage; until then the battery does not certify it.

## Try it locally

The repository includes a runnable Worker prototype with an HTTP API. Start it locally (no Cloudflare account resources are created):

```sh
bun install --frozen-lockfile
bun run check
bun run dev
```

Use the local URL printed by `bun run dev` as `PONEGLYPH_URL`, then run the typed client example in a second terminal:

```sh
PONEGLYPH_URL=http://127.0.0.1:5173 bun run --cwd examples/client-quickstart run
```

Each example has its own `build`, `typecheck`, `check`, `test` and explicit `run` command. The default workspace gates never run the cloud smoke/load entrypoints. The quickstart uses `createDatabase`, defines a graph-scoped handle, writes facts with a caller-provided idempotency key, and runs a Datalog query. The Worker serves `POST /v1/graphs/{graphId}/transactions`, `/query` and `/schema`, and `GET /v1/graphs/{graphId}/status`. Graph IDs use lowercase letters, digits, and hyphens. Query results include the watermark they read at and a read token, which the client sends back so the next call sees the caller's writes.

There is one storage implementation, in `packages/poneglyph/src/storage/` ([RFD0008](docs/rfds/RFD0008-fast-state-facts.md)). A write is one row in one of the graph's partition logs, Durable Objects picked by the write's client request token. Index shards move each closed 50 ms epoch into immutable segments in R2 and publish the graph's watermark; queries read the segments at the watermark and add the caller's own newer writes from the partitions. Writes are ordered by a hybrid clock, (epoch, partition, offset), not by one graph-wide sequence. Multiple graph IDs remain separate graphs.

## Deploying to Cloudflare

Deploy only after the local checks pass and after adapting [`packages/poneglyph/cloudflare.config.ts`](packages/poneglyph/cloudflare.config.ts) to resources you control. Its checked-in Worker name and hostname belong to an isolated validation setup; choose a unique Worker name, hostname, Durable Object namespaces and R2 bucket for your account. Cloudflare deployment creates billable resources.

```sh
cd packages/poneglyph
bun run cf auth whoami
bun run check
bun run build
bun run cf deploy --dry-run
bun run deploy
```

The [Cloudflare operations and validation material in RFD0004](docs/rfds/RFD0004-expandable-cloudflare-sharding.md#local-operating-and-review-gates) covers runtime configuration, isolated deployment validation, cost/evidence limits, and cleanup. Do not run large capacity or throughput experiments against a shared or production deployment.

## Prototype status and limits

This is an experimental `0.1.0` implementation, not a released compatibility promise or a production SLA. A transaction holds at most 1,000 facts and 1,000,000 bytes. A query reads at most 50,000 fact writes and returns at most 10,000 rows and 2,000,000 bytes, within 10 seconds. Other callers see a write once the watermark passes it, a few seconds after it is acknowledged. [RFD0008](docs/rfds/RFD0008-fast-state-facts.md) records what its prototype measured on Cloudflare, and the conditions: they are not production capacity or tail-latency claims.

## Technical details

The existing [RFDs](docs/rfds/) are authoritative for design decisions and contracts. READMEs provide orientation and runnable examples; they do not define a separate design contract.

[RFD0008](docs/rfds/RFD0008-fast-state-facts.md) is the storage design, with its measurements; its protocol is modelled as an executable [tsmodel spec](specs/README.md). RFD0003 to RFD0007 describe the storage it replaced and the designs before it, with their evidence ([write-path results](packages/write-path-bench/results/README.md) among it); historical Rust architecture records describe prior designs.
