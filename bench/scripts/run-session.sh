#!/bin/bash
# usage: run-session.sh <project dir> <run name> <prompt> [extra claude args...]
# Real `claude -p` session (haiku, project+local settings only) with telemetry sent to the local lsh-cost collector (port 4319).
# Isolation (issue #68): the parent session's variables (CLAUDE_EFFORT, plugin dirs, session ids, ORCA_*) are removed, the user's
# global CLAUDE.md and rules are excluded through the project's settings.local.json (--setting-sources does not exclude them),
# auto memory and claude.ai connectors are off, effort is pinned. Proof: bench/scripts/harness-leak.js.
dir=$1; name=$2; prompt=$3; shift 3
here=$(cd "$(dirname "$0")" && pwd)
cd "$dir" || exit 1; mkdir -p runs
for v in $(compgen -e); do
  case $v in CLAUDE_EFFORT|CLAUDE_CODE_PLUGIN_DIRS|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_SESSION_ATTENDED|CLAUDE_CODE_MESSAGING_*|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_EXECPATH|CLAUDECODE|CLAUDE_PID|AI_AGENT|ORCA_*) unset "$v";; esac
done
node "$here/isolate-project.js" "$dir"
export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 ENABLE_CLAUDEAI_MCP_SERVERS=false DISABLE_AUTO_COMPACT=1
export CLAUDE_CODE_ENABLE_TELEMETRY=${CLAUDE_CODE_ENABLE_TELEMETRY:-1} OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${OTEL_PORT:-4319} OTEL_METRIC_EXPORT_INTERVAL=10000 OTEL_LOGS_EXPORT_INTERVAL=${LOGS_INTERVAL:-5000}
timeout 240 claude -p "$prompt" --model "${BENCH_MODEL:-claude-haiku-5-5}" --effort "${BENCH_EFFORT:-medium}" --setting-sources project,local --strict-mcp-config --output-format json "$@" > "runs/$name.json" 2> "runs/$name.err"
echo "exit=$?"
node -e "try{const r=require('./runs/$name.json');console.log('$name','session',r.session_id,'cost',r.total_cost_usd,'is_error',r.is_error,'turns',r.num_turns);console.log('result:',String(r.result).slice(0,200).replace(/\n/g,' '))}catch(e){console.log('no json', e.message)}"
head -c 400 "runs/$name.err"
