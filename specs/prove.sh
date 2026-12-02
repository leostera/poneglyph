#!/usr/bin/env sh
set -eu
solver="${SPOCK_SOLVER:-z3}"
passed=0
for spec in specs/*.spock; do
  models=$(sed -n 's/^model \(fixed[A-Za-z0-9_]*\) {.*/\1/p' "$spec")
  for model in $models; do
    spock prove "$spec" --model "$model" --solver "$solver"
    passed=$((passed + 1))
  done
done
printf 'All %d fixed models proved inductively with %s.\n' "$passed" "$solver"
