#!/bin/sh
# Checks every spock model in specs/ against the exit code it must give: 0 for a design, and for a
# model that puts a bug back, the code of what it breaks (12 an invariant, 13 a property), so each
# check is known to fail when the design does. Needs spock 0.4:
#   cargo install --locked spock-cli --version 0.4.0
set -u
cd "$(dirname "$0")"
failed=0
out=$(mktemp)
while read -r spec model want; do
  case "$spec" in '' | '#'*) continue ;; esac
  spock check "$spec" --model "$model" > "$out" 2>&1
  got=$?
  if [ "$got" = "$want" ]; then
    echo "ok    $spec $model (exit $got)"
  else
    echo "FAIL  $spec $model: exit $got, expected $want"
    tail -20 "$out"
    failed=1
  fi
done <<'MODELS'
# spec                       model                            exit
manifest-alarm.spock         fixed                            0
manifest-alarm.spock         reports_set_the_running_alarm    12
manifest-alarm.spock         remembers_refused_alarms         12
shard-flush.spock            fixed                            0
shard-flush.spock            takes_the_watermark_first        12
compaction-gc.spock          fixed                            0
compaction-gc.spock          deletes_before_manifest          12
index-splits.spock           fixed                            0
index-splits.spock           root_mutates_before_sql          12
index-splits.spock           fallback_on_empty_bucket         12
index-splits.spock           repeated_adopt_skips_report      12
manifest-monotonicity.spock  fixed                            0
manifest-monotonicity.spock  overwrites_r2_watermark          12
partition-commit.spock       fixed                            0
partition-commit.spock       partial_group_commit             12
token-claim-growth.spock     fixed                            0
token-claim-growth.spock     stale_era_at_skips_claim         12
partition-trim-alarm.spock   fixed                            0
partition-trim-alarm.spock   unawaited_set_alarm              13
partition-trim-alarm.spock   forgets_indexed_on_restart       13
projection-delivery.spock    fixed                            0
projection-delivery.spock    list_from_seq_skips_chunk        13
projection-delivery.spock    advance_cursor_before_persist    12
projection-delivery.spock    untracked_wake_loss              13
projection-backfill.spock    fixed                            0
projection-backfill.spock    r2_writes_stale_snapshot         12
projection-backfill.spock    live_cursor_after_backfill       13
projection-alarm.spock       fixed                            0
projection-alarm.spock       wake_trusts_running_get_alarm    13
projection-alarm.spock       stale_meta_undoes_stop           12
projection-alarm.spock       stale_scan_overwrites_replay     12
MODELS
rm -f "$out"
exit $failed
