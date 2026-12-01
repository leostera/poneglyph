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
MODELS
rm -f "$out"
exit $failed
