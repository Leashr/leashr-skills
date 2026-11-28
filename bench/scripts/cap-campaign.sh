#!/bin/bash
# usage: cap-campaign.sh <scratch-dir(unix path)> <wt(unix path)> <n reps> [arms...]   (default arms: none native lsh csc)
# n runs per arm of cap-bench.sh, sequential (one collector on port 4319 at a time). Env CAP overrides the 0.002 USD cap.
SP=$1; WT=$2; N=$3; shift 3
ARMS=${*:-none native lsh csc}
for arm in $ARMS; do
  for rep in $(seq 1 "$N"); do
    bash "$WT/bench/scripts/cap-bench.sh" "$SP" "$WT" "$arm" "$rep" 4319 2>&1 | grep -E "^cap session|no json"
  done
done
