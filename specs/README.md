# Poneglyph specs

Executable [tsmodel](https://tsmodel.leostera.dev) specs of how Poneglyph behaves. Each spec is a
TypeScript model of the actors in the code, with the properties they must keep; `tsmodel check`
explores every interleaving within its bounds, faults included, and checks them.

| Spec | What it covers |
| --- | --- |
| [`growing-partitions.ts`](growing-partitions.ts) | How a graph adds partitions while it takes writes ([RFD0011](../docs/rfds/RFD0011-growing-graphs.md)): the root installs a layout through partition 0, new partitions start at their era's epoch, and a client request token that moved is claimed from its earlier home, which then refuses it as moved. Lost answers and partition restarts. |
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

`partitioned-writes` explores about 303,000 states in full with one client (about 4 s), and
`growing-partitions` about 847,000 (about 3 s), past tsmodel's default state limit, which is why
`tsmodel.config.ts` raises it. CI runs
`bun run specs:check` and fails when a search stops at a limit, since tsmodel reports such results
as "~" and exits 0. With two clients (`--instances Client=2`) it does not fit in memory: no
property breaks on any path of up to 21 events with one fault, or 26 without.

## spock specs

The `*.spock` files are [spock](https://github.com/leostera/spock) specs: state machines checked
like TLA+ models, with their invariants and, under fairness, what must eventually happen. Each
file has a model of the design and one model for each bug it guards against, which puts the bug
back and must fail, so the check is known to be able to fail. `bun run specs:spock` checks every
model against the exit code it must give (`check.sh`). It needs spock 0.4:
`cargo install --locked spock-cli --version 0.4.0`.

| Spec | What it covers |
| --- | --- |
| [`manifest-alarm.spock`](manifest-alarm.spock) | The graph root's manifest alarm: shards report every second, the root sets an alarm that writes the manifest, and every report is published. Alarms are workerd's: setting the running alarm's own time changes nothing, and the alarm is deleted when the handler returns if its time is still the one that ran. Models: `fixed`; `reports_set_the_running_alarm`, as before `b1f15cd`; `remembers_refused_alarms`, as before `da35768`. |
| [`shard-flush.spock`](shard-flush.spock) | An index shard's flush when storage refuses its transaction, which rolls back: a reader at the published watermark finds every fact at or below it, and the index comes to hold every fact. The shard takes the watermark it flushed to only once the transaction has committed. Models: `fixed`; `takes_the_watermark_first`, as before the fix, where a refused flush left memory past storage and the next flush handed off from past facts it never stored. |
