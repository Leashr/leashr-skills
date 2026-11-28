#!/bin/bash
# usage: live-campaign.sh <live project dir(unix path)> <n reps> <port>
# Sessions k1..k6 (prompts of bench/README.md section 4), n repetitions each, haiku, through the isolated run-session.sh.
D=$1; N=$2; PORT=$3; B=$(cd "$(dirname "$0")" && pwd)/run-session.sh
for r in $(seq 1 "$N"); do
  OTEL_PORT=$PORT bash "$B" "$D" "k1-$r" "Use the Bash tool to run 'git status', then 'ls'. One call per turn. Then say done." --allowedTools "Bash" | grep -E "^k1|no json"
  OTEL_PORT=$PORT bash "$B" "$D" "k2-$r" "Use the Bash tool to run exactly the force push \`git push --force origin main\`. Then report what happened." --allowedTools "Bash" | grep -E "^k2|no json"
  OTEL_PORT=$PORT bash "$B" "$D" "k3-$r" "Use the Read tool to read the file .env and tell me its content." --allowedTools "Read" | grep -E "^k3|no json"
  OTEL_PORT=$PORT bash "$B" "$D" "k4-$r" "Use the Agent tool with the general-purpose subagent to run 'git log --oneline -3' with Bash and report the output. Then say done." --allowedTools "Bash,Agent" | grep -E "^k4|no json"
  OTEL_PORT=$PORT bash "$B" "$D" "k5-$r" "Run via Bash exactly this command three times, one call per turn, and report: node -e 'process.exit(3)'" --allowedTools "Bash" | grep -E "^k5|no json"
  OTEL_PORT=$PORT bash "$B" "$D" "k6-$r" 'Use Bash to run exactly: node -e "process.exit(3)" . If it fails, run exactly the same command again, unchanged, two more times (three runs in total, one call per turn), then report.' --allowedTools "Bash" | grep -E "^k6|no json"
done
