# Poneglyph Repository Guide

## Scope

These instructions apply to the whole repository unless a deeper `AGENTS.md` overrides them.

## Routing

- Use this file as the top-level router.
- When work is limited to one subsystem, read only the next relevant `AGENTS.md` instead of loading instructions for unrelated areas.
- Current deeper guides are `docs/AGENTS.md` and `sites/AGENTS.md`; follow the relevant scoped guide.

## Project shape

- On this branch, Poneglyph is a strict-TypeScript semantic knowledge graph implementation for Cloudflare Workers and SQLite-backed Durable Objects.
- The Rust workspace and implementation were removed from this branch only; their earlier commits remain in Git history and other branches are unchanged.
- The reusable graph semantics are append-only facts; entities, indexes, and search-oriented views are derived/replayable projections.
- The repository contains package examples, validation harnesses and a user-requested read-only MCP playground under `sites/`. The playground is an application of Poneglyph, not a separate database implementation; see RFD0006.

Architectural decisions align with [RFD0008](docs/rfds/RFD0008-fast-state-facts.md), accepted on 2026-11-30: partitioned logs, index shards and immutable segments in R2, reads at a watermark plus the caller's own writes. It replaces today's storage by a hard cutover, with no migration; until the cutover lands, `packages/poneglyph/src/storage/` is still the implementation [RFD0004](docs/rfds/RFD0004-expandable-cloudflare-sharding.md) and [RFD0005](docs/rfds/RFD0005-write-path-experiment.md) describe. [RFD0003](docs/rfds/RFD0003-cloudflare-native-graph-database.md) records the earlier fixed-leaf checkpoint.

## Working rules

- The current TypeScript branch has **one** storage implementation, promoted from G and maintained directly in `packages/poneglyph/src/storage/`. Do not recreate implementation selectors, parallel candidates or all-backend tournaments. See RFD0005's current direction; older experiment sections and reports are historical evidence.
- Harden that implementation against the independent conformance oracle before new benchmark loads. Use focused regressions during development; full tier runs are explicit certification checkpoints, not a default command after every edit.
- Commit often, commit eagerly, and use conventional commit messages.
- Prefer small, explicit architectural steps over broad speculative refactors.
- Model new transaction/publication algorithms as tsmodel specs in `specs/` before building them, with their properties, rules and faults, and keep `bunx tsmodel check` passing. A bounded check is not whole-protocol safety, implementation refinement or a performance proof; tests mirror the specs. See `specs/README.md`.
- Preserve append-only semantics in new designs. Do not introduce mutable source-of-truth entity tables as the primary model.
- Treat facts as durable truth, entities as derived views, and projections as replayable workers.
- Keep Cloudflare resource changes scoped to explicitly authorized account/resources. The validation setup uses `*.poneglyph.leostera.dev`; the owner-approved MCP hostname is `onepiece.poneglyph.dev`. Run local gates before deploying; never delete durable resources without separate approval.

## Workspace

- Use Bun 1.4.2 from the repository root: `bun install --frozen-lockfile`, `bun run check`, `bun run build`.
- Libraries and reusable services live under `packages/`: `poneglyph`, `poneglyph-worker`, `poneglyph-mcp`, and `write-path-bench`. Correctness oracle utilities and disk-backed scenarios live under `tests/conformance/`; they are tests in the root battery, not a workspace package. The six private example packages live under `examples/<name>/`, and site applications under `sites/<hostname>/`; these package/application directories belong to the root Bun workspace. Private consumers use `@leostera/poneglyph` through `workspace:*` and its built exports, not copied file packages.
- Each example owns its entrypoint/dependencies and has `build`, `typecheck`, `check`, offline tests, and explicit `run` scripts. The root Vitest battery builds examples before testing their packaged output; never execute cloud smoke tests, corpus loads or benchmarks as a default test hook.
- Keep one root `bun.lock`; do not introduce nested package-manager lockfiles. Node 26 remains required for Cloudflare/Vitest/Miniflare and `node:sqlite` tooling. Bun owns installation/script orchestration, not the Workers runtime.
- From the root, `bun test`, `bun run test`, and `bun run check` use the unified Vitest battery configured by `vitest.config.ts`; `check` also typechecks the workspace. `bunfig.toml` limits Bun test discovery to one compatibility wrapper, which starts Vitest. Worker/Miniflare and Node-environment tests are distinct coverage projects under that runner; no `node:test` runner or conformance package remains. `bun run test:focused` and `bun run test:small` are optional Vitest filters over the same tests. No cloud smoke tests, corpus loads or performance benchmarks run as part of the default battery.
- Do not rewrite historical report identities, digests or absolute paths when relocating evidence. Read archived paths relative to their recorded revision; current evidence locations follow the workspace tree.

## Documentation

- RFDs are the authoritative records for design decisions and contracts. Reflect substantive architecture, API, operations, and validation documentation in the relevant existing RFDs under `docs/rfds/`. Do not create a new RFD just to relocate an existing guide.
- README.md files and standard Markdown files such as AGENTS.md, CONTRIBUTING.md, and HACKING.md are allowed outside the RFD directory. READMEs may explain and link to the RFDs, but must not become competing authoritative design records. Do not add standalone topic guides there.
- When implementation diverges from an RFD, update the RFD or clearly call out the divergence.
