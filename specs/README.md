# Poneglyph specs

Executable [spock](https://github.com/leostera/spock) specs of Poneglyph's distributed and
concurrent protocols: state machines checked like TLA+ models, with their safety invariants,
terminal predicates, and liveness properties under fairness. Each file pairs a model of the design
(`fixed`) with bug models that reintroduce concrete bugs (`expect = invariant(...);` or
`expect = property;`), proving every check can fail when the design regresses.

All 19 `.spock` files (63 models) run in parallel via `spock` (`spock test specs`):

```sh
cargo install --locked spock-cli --version 0.6.0
bun run specs:check          # spock test specs
spock test specs --no-cache  # fresh check without cache
spock prove specs/projection-dlq.spock --model fixed_dlq_enabled  # unbounded Z3 inductive proof
```

Ten `fixed` models (`manifest-monotonicity`, `partition-commit`, `projection-delivery`,
`projection-dlq` enabled/disabled, `write-ordering-idempotency`, `token-claim-fencing`,
`shard-flush`, `manifest-alarm`, `layout-evolution`) are also proved inductively by `spock prove`
via Z3, and `packages/poneglyph/tests/node/spock-trace.test.ts` checks real Miniflare Worker +
Durable Object runs against `projection-dlq.spock`, `write-ordering-idempotency.spock`, and
`read-your-writes.spock` (using `hidden = [...]`, stdin `-`, and `--json`).

The earlier TypeScript `tsmodel` specs (`partitioned-writes.ts`, `growing-partitions.ts`) were
retired after migrating all of their properties and rules into the `.spock` suite below. Schema
tag counts are a local computation rather than a protocol and are checked exhaustively by
`packages/poneglyph/tests/storage/schema.test.ts`.

| Spec | What it covers |
| --- | --- |
| [`write-ordering-idempotency.spock`](write-ordering-idempotency.spock) | Causal write ordering (`readToken.after`) and single-partition `clientRequestToken` idempotency & payload-conflict rejection (`partition.ts`, `keys.ts`). Models: `fixed`; `ignores_read_token_after`, `allows_duplicate_token`, `ignores_payload_conflict`. |
| [`read-your-writes.spock`](read-your-writes.spock) | Read-your-writes, read tokens, isolate manifest caching, tail trimming, and cross-session idempotent replay (`operations.ts`): bypassing stale cached manifests below `token.watermark`, restarting when `tail.floor > watermark`, and waiting on `manifestAt` for cross-session replays. Models: `fixed`, `trace_observed` (`hidden` internal transitions); `trusts_stale_cache`, `ignores_trimmed_tail`, `cross_session_skips_wait`. |
| [`partition-commit.spock`](partition-commit.spock) | Multi-row partition group commits: wrapping all rows of a batch in one `transactionSync` and adopting into memory after commit prevents partial commits when a later row fails SQL. Models: `fixed`; `partial_group_commit`. |
| [`partition-trim-alarm.spock`](partition-trim-alarm.spock) | Partition alarm liveness and archival/trimming across restarts and refused `setAlarm`: awaiting `setAlarm` inside `alarm()` ensures workerd retries refused reschedules, and returning the root's published watermark from `ensureIndexing()` lets restarted partitions learn the watermark and trim expired rows. Models: `fixed`; `unawaited_set_alarm`, `forgets_indexed_on_restart`. |
| [`shard-handoff.spock`](shard-handoff.spock) | Partition-to-shard handoff and the closed-epoch barrier (`partition.ts`, `shard.ts`): bounded partial-epoch handoffs return `prevEpoch`, partition 0 caps handoffs below a new growth era's `since` for shards on old layouts, and restarted partitions recover `closedEpoch` from SQLite. Models: `fixed`; `partial_epoch_advances_watermark`, `uncapped_growth_handoff`, `restart_reopens_closed_epoch`. |
| [`shard-flush.spock`](shard-flush.spock) | An index shard's flush when storage refuses its transaction, which rolls back: a reader at the published watermark finds every fact at or below it, and the index comes to hold every fact. The shard takes the watermark it flushed to only once the transaction has committed. Models: `fixed`; `takes_the_watermark_first`. |
| [`compaction-lww.spock`](compaction-lww.spock) | LWW segment compaction and concurrent snapshot reads (`shard.ts`, `source.ts`): partial merges (`run.start > 0`) preserve retraction tombstones (`lastWrites`) so older segments cannot resurrect retracted facts, and compaction never merges segments above `graphWatermark`. Models: `fixed`; `drops_tombstones_on_partial_merge`, `merges_above_graph_watermark`. |
| [`compaction-gc.spock`](compaction-gc.spock) | Compaction and R2 segment garbage collection: retired segments stay in R2 until the root confirms a manifest past the compaction's seq and the grace period elapses, and are still eventually reclaimed. Models: `fixed`; `deletes_before_manifest`. |
| [`layout-evolution.spock`](layout-evolution.spock) | `GraphRootDO` coordination of partition growth and shard splits (`root.ts`, `partition.ts`): pending partition growth blocks concurrent shard splits, `pending` persists in SQLite across root restarts, and `partition 0.install` returns the same `era.since` on idempotent retry. Models: `fixed`; `split_during_pending_growth`, `root_restart_forgets_pending`, `non_idempotent_install`. |
| [`token-claim-fencing.spock`](token-claim-fencing.spock) | Cross-era `clientRequestToken` claiming and fencing during partition growth (`partition.ts`): new home claims from earlier homes before storing, and earlier homes fence empty claims so late era-1 attempts are refused with `moved`. Models: `fixed`; `skips_claim_from_earlier_home`, `unfenced_claim_allows_late_attempt`. |
| [`token-claim-growth.spock`](token-claim-growth.spock) | Client request token claims when partition growth publication is delayed: stamping `era.at` on publish ensures `earlierHomes` still claims from the prior era throughout the token window. Models: `fixed`; `stale_era_at_skips_claim`. |
| [`index-splits.spock`](index-splits.spock) | Shard splits, repeated adoption, root report persistence, and `manifestBuckets`: the root persists shard reports before taking them in memory, repeated `adopt` still reports before answering, and an owning shard that reports an empty bucket does not fall back to a pre-split shard. Models: `fixed`; `root_mutates_before_sql`, `fallback_on_empty_bucket`, `repeated_adopt_skips_report`. |
| [`manifest-alarm.spock`](manifest-alarm.spock) | The graph root's manifest alarm: shards report every second, the root sets an alarm that writes the manifest, and every report is published. Alarms are workerd's: setting the running alarm's own time changes nothing, and the alarm is deleted when the handler returns if its time is still the one that ran. Models: `fixed`; `reports_set_the_running_alarm`, `remembers_refused_alarms`. |
| [`manifest-monotonicity.spock`](manifest-monotonicity.spock) | Monotonicity of the published manifest watermark in R2 across failed `UPDATE root SET published`, restarts, and splits: syncing `published` from R2 after boot or a failed SQL update prevents overwriting R2 with a lower watermark. Models: `fixed`; `overwrites_r2_watermark`. |
| [`projection-delivery.spock`](projection-delivery.spock) | `ProjectionDO` incremental log delivery ([RFD0016](../docs/rfds/RFD0016-projections.md)): chunk-cursor resumption across R2 log archival, atomic pending-batch enqueue + cursor commit, `GraphRootDO` wake tracking across RPC drops, retries, dead-lettering, and replay. Models: `fixed`; `list_from_seq_skips_chunk`, `advance_cursor_before_persist`, `untracked_wake_loss`. |
| [`projection-backfill.spock`](projection-backfill.spock) | Overlapping backfill, live tailing, and built-in R2 snapshot freshness ([RFD0016](../docs/rfds/RFD0016-projections.md)): reading the latest published manifest prevents stale backfill/retry overwrites in R2, and anchoring the live cursor at backfill start ensures writes during backfill are never missed. Models: `fixed`; `r2_writes_stale_snapshot`, `live_cursor_after_backfill`. |
| [`projection-time-backfill.spock`](projection-time-backfill.spock) | Time-bounded `backfill({ since })` across archived R2 log chunks, live SQLite rows, mid-epoch group-commit rows, and concurrent active-index backfills (`projection.ts`): querying `logHead(sinceEpoch - 1)` avoids skipping same-epoch writes, checking the archived frontier avoids skipping R2 chunks, and resetting active-index backfill avoids races. Models: `fixed`; `log_head_uses_since_epoch`, `skips_archived_chunks`, `stale_index_backfill_races_log_backfill`. |
| [`projection-alarm.spock`](projection-alarm.spock) | `ProjectionDO` alarm re-arming, concurrent `stop()`, and concurrent `replayFromStart()` under workerd's alarm semantics ([RFD0016](../docs/rfds/RFD0016-projections.md)): tracking a running alarm avoids lost wakes, reading fresh `meta` on commit preserves `stop()`, and a replay generation counter prevents stale scans from overwriting reset cursors. Models: `fixed`; `wake_trusts_running_get_alarm`, `stale_meta_undoes_stop`, `stale_scan_overwrites_replay`. |
| [`projection-dlq.spock`](projection-dlq.spock) | `ProjectionDO` retries, dead-letter queue (`deadLetter: true` vs `false` error pause), `start()` recovery, replay, and discard (`projection.ts`): strict queue disjointness, exact batch accounting, and attempt reset on error recovery. Models: `fixed_dlq_enabled`, `fixed_dlq_disabled`; `drops_batch_when_dlq_disabled`, `dlq_replay_duplicates_pending`, `error_recovery_keeps_exhausted_attempts`. |
