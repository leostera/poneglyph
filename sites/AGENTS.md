# Sites

- Site applications belong under `sites/<hostname>/` and participate in the root Bun workspace and build/check/test gates. Keep one root `bun.lock`.
- FateDB remains a reusable database; applications own their HTTP/MCP surfaces. Do not add application-specific rules to canonical storage or fork its implementation.
- `fatedb.dev` is the static public landing page (Worker `fatedb-www`, Kumo + Tailwind). It has no bindings and calls no FateDB API. Keep its claims consistent with the README and RFDs.
- Default checks are offline. Never trigger deployment, account lookups, corpus loads or benchmarks through build/check/test.
- The One Piece playground (`onepiece.fatedb.dev`) and MemoryBench sites were deleted on 2026-11-30, code and hosted Workers; RFD0006 records them.
