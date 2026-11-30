# Poneglyph specs

Executable [tsmodel](https://tsmodel.leostera.dev) specs of how Poneglyph behaves. Each spec is a
TypeScript model of the actors in the code, with the properties they must keep; `tsmodel check`
explores every interleaving within its bounds, faults included, and checks them.

| Spec | What it covers |
| --- | --- |
| [`partitioned-writes.ts`](partitioned-writes.ts) | The storage in `packages/poneglyph/src/storage/` ([RFD0008](../docs/rfds/RFD0008-fast-state-facts.md)): a write commits in one partition's log, epochs close, the indexer moves the watermark in R2, and queries add the caller's own writes from a read token. Partition restarts, lost answers, and client request tokens honoured while the partition holds the row, for a few minutes. |

A schema read takes the same view as a query, so this spec covers it too. The tag counts it is
computed from are a local computation, not a protocol: `packages/poneglyph/tests/storage/schema.test.ts`
checks them on every short history, in every segmentation.

The specs of the storage RFD0008 replaced, `write-publication.ts` and `observe-graph-schema.ts`,
were deleted with it. The RFDs that cite them describe that storage, at the commits they name.

```sh
bunx tsmodel check            # every spec, every property and rule
bunx tsmodel run <spec>       # the scenarios, as traces
bunx tsmodel dev              # the explorer
bunx tsmodel lock             # after changing a spec or the code its steps name
```

`partitioned-writes` explores about 303,000 states in full with one client (about 4 s), just past
tsmodel's default state limit, which is why `tsmodel.config.ts` raises it. CI runs
`bun run specs:check` and fails when a search stops at a limit, since tsmodel reports such results
as "~" and exits 0. With two clients (`--instances Client=2`) it does not fit in memory: no
property breaks on any path of up to 21 events with one fault, or 26 without.
