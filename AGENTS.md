# Poneglyph Repository Guide

## Scope

These instructions apply to the whole repository unless a deeper `AGENTS.md` overrides them.

## Routing

- Use this file as the top-level router.
- When work is limited to one subsystem, read only the next relevant `AGENTS.md` instead of loading instructions for unrelated areas.
- Current deeper guides are `docs/AGENTS.md` and `sites/AGENTS.md`; follow the relevant scoped guide.

## Project shape

- Poneglyph is a strict-TypeScript semantic knowledge graph implementation for Cloudflare Workers, on Durable Objects and R2.
- The Rust workspace and implementation were removed from this branch only; their earlier commits remain in Git history and other branches are unchanged.
- The reusable graph semantics are append-only facts; entities, indexes, and search-oriented views are derived/replayable projections.
- The repository contains package examples, validation harnesses, hosted benchmarks and, under `sites/`, the landing page.

Architectural decisions align with [RFD0008](docs/rfds/RFD0008-fast-state-facts.md), accepted on 2026-11-30: partitioned logs, index shards and immutable segments in R2, reads at a watermark plus the caller's own writes. It replaced the storage [RFD0004](docs/rfds/RFD0004-expandable-cloudflare-sharding.md) and [RFD0005](docs/rfds/RFD0005-write-path-experiment.md) describe by a hard cutover, with no migration: no graph of that storage was carried over. [RFD0003](docs/rfds/RFD0003-cloudflare-native-graph-database.md) records the earlier fixed-leaf checkpoint.

## Working rules

- There is **one** storage implementation, RFD0008's, maintained directly in `packages/poneglyph/src/storage/`. Do not recreate implementation selectors, parallel candidates or all-backend tournaments; older experiment sections and reports are historical evidence.
- Harden that implementation against the independent model (`packages/poneglyph/tests/node/model.ts`, which `properties.test.ts` checks a built instance against through its binding) before new benchmark loads. Use focused tests during development and the full battery at checkpoints.
- Commit often, commit eagerly, and use conventional commit messages.
- Prefer small, explicit architectural steps over broad speculative refactors.
- Model new transaction, publication, layout, and projection protocols as [spock](https://github.com/leostera/spock) specs in `specs/` before building them—paired with failing bug models (`expect = invariant(...);` / `expect = property;`)—and keep `bun run specs:check` (`spock test specs`) passing. A bounded model check is not whole-protocol safety, implementation refinement or a performance proof; tests mirror the specs. See `specs/README.md`.
- Run `bun run semguard:check` (`semguard check`) after edits to verify code-graph invariants (`semguard.toml`, `.semguard/rules/*.dl`, and `.semguard/baseline.json`), and fix any new violations before finishing a task.
- Preserve append-only semantics in new designs. Do not introduce mutable source-of-truth entity tables as the primary model.
- Treat facts as durable truth, entities as derived views, and projections as replayable workers.
- Keep Cloudflare resource changes scoped to explicitly authorized account/resources. Throwaway validation deploys go to `lostera-individual-account`, on `*.lostera.me.cloudflare.dev` behind Access. Run local gates before deploying; never delete durable resources without separate approval.

## Workspace

- Use Bun 1.4.2 from the repository root: `bun install --frozen-lockfile`, `bun run check`, `bun run build`.
- Libraries and reusable services live under `packages/`: `poneglyph` (the published package: instance Worker, config helper, `create`, client), `poneglyph-console` (the console the instance serves, embedded by the package's build), `poneglyph-bench` (hosted benchmarks) and `write-path-bench` (the One Piece corpus). The private example apps live under `examples/<name>/`, and site applications under `sites/<hostname>/`; these package/application directories belong to the root Bun workspace. Private consumers use `@leostera/poneglyph` through `workspace:*` and its built exports, not copied file packages.
- Each example is an app Worker that binds an instance, and owns its dependencies: it has `dev`, `build`, `typecheck` and `check`, offline tests that run the app and an instance in Miniflare from the built package, and a `smoke` script for a deployed copy. Never execute cloud smoke tests, corpus loads or benchmarks as a default test hook.
- Keep one root `bun.lock`; do not introduce nested package-manager lockfiles. Node 26 remains required for Cloudflare/Vitest/Miniflare and `node:sqlite` tooling. Bun owns installation/script orchestration, not the Workers runtime.
- From the root, `bun test`, `bun run test`, and `bun run check` use the unified Vitest battery configured by `vitest.config.ts`; `check` also typechecks the workspace. `bunfig.toml` limits Bun test discovery to one compatibility wrapper, which starts Vitest. Worker/Miniflare and Node-environment tests are distinct coverage projects under that runner; no `node:test` runner or conformance package remains. No cloud smoke tests, corpus loads or performance benchmarks run as part of the default battery.
- Do not rewrite historical report identities, digests or absolute paths when relocating evidence. Read archived paths relative to their recorded revision; current evidence locations follow the workspace tree.

## Documentation

- RFDs are the authoritative records for design decisions and contracts. Reflect substantive architecture, API, operations, and validation documentation in the relevant existing RFDs under `docs/rfds/`. Do not create a new RFD just to relocate an existing guide.
- README.md files and standard Markdown files such as AGENTS.md, CONTRIBUTING.md, and HACKING.md are allowed outside the RFD directory. READMEs may explain and link to the RFDs, but must not become competing authoritative design records. Do not add standalone topic guides there.
- When implementation diverges from an RFD, update the RFD or clearly call out the divergence.
