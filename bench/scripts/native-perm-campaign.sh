#!/bin/bash
# usage: native-perm-campaign.sh <scratch-dir(unix path)> <wt(unix path)> <n reps>
# n repetitions of native-perm-bench.sh (4 real sessions each).
for r in $(seq 1 "$3"); do
  bash "$2/bench/scripts/native-perm-bench.sh" "$1" "$2" "$r"
done
