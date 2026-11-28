---
name: lsh-cost
description: Collect and report the estimated cost and tokens of coding-agent work per mission, per model and per agent or subagent, from real signals only (OpenTelemetry, or Claude Code transcripts as a token-only fallback). Use when the user asks what a mission, a session or a subagent cost, wants a cost breakdown, wants to check a cost total, or wants to start cost collection.
compatibility: Requires Node.js (tested on 24.14). Native cost signal tested with Claude Code 2.1.310 only.
---

# lsh-cost

Numbers come from signals, never from guesses. If a signal is missing, the report says so and shows `n/a`.

## Signals

| Signal | Gives | Where |
|---|---|---|
| OpenTelemetry `claude_code.api_request` events | cost estimated by Claude Code, tokens, model, effort, agent name and id, session, `leashr.mission` | Claude Code only (primary) |
| OpenTelemetry `claude_code.cost.usage` and `claude_code.token.usage` metrics (delta) | same totals, used as a cross-check | Claude Code only |
| Session transcript JSONL (+ `subagents/agent-*.jsonl`) | tokens and model per message, **no cost** | Claude Code (fallback, internal format that changes between versions) |

Codex and Cursor (Enterprise) document OpenTelemetry export with other event names; only Cursor documents a cost estimate (Antigravity: JSON usage in headless mode, not OpenTelemetry). This collector does not parse them yet: their sessions show no cost here.

## Collect (Claude Code)

1. Start the local collector (keep it running while the agent works):
   `node scripts/collector.js --dir <project>` (listens on `127.0.0.1:4318`, OTLP/HTTP JSON only, protobuf is refused with 415).
2. Enable telemetry for the agent in user settings or the shell, not in project settings (Claude Code ignores the switches there, observed on 2.1.310). `lsh-init` prints or writes the variables: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`.
3. Attribute sessions to a mission with `lsh-mission`.

The collector appends to today's file of the journal, `<project>/.mission/events/YYYY-MM-DD.jsonl` (the file name is recomputed at each request, so a collector left running over midnight changes file; `--events <file>` forces one file). `report.js --dir` reads every day file and the old `.mission/events.jsonl`:
- `cost.request`, one per API request: `ts, mission, slug, type, model, effort, tier, tokens_in, tokens_out, cost_usd_est, source: "otel"`, plus `tokens_cache_read, tokens_cache_write, agent ("main" or the subagent type), agent_id, session, request_id`.
- `cost.metric`, one per metric data point: `metric (cost|tokens), token_type, tokens, temporality`.

While it runs, the collector rewrites `<project>/.leashr/state/collector.json` every 2 s (`--heartbeat <file>` to move it): `lsh-cap` treats an older heartbeat as a dead signal and fails closed.

Privacy: events are built from an allowlist of fields. `user.email`, `user.account_uuid`, `user.account_id`, `user.id`, `organization.id`, prompt text and tool parameters are never written. Requests sent while the collector is stopped are lost for Leashr.

## Report

`node scripts/report.js [--dir <project> | --events <file>] [--mission <slug>] [--session <id>] [--expect <usd>] [--json]`

- Tables by mission, by model, by agent (`main` = main session, subagents as `type (id)`) and by agent name (every run of `lsh:standard` on one line, whatever its id; `custom` = a name masked by Claude Code, set `OTEL_LOG_TOOL_DETAILS=1`), with requests, tokens and `cost_usd_est`.
- Checks: the sum of the lines equals the total for each table (computed in integer nano-dollars), the metric total and its gap, and with `--expect` the gap against an outside figure (`total_cost_usd` of `claude -p --output-format json`, or the statusline cost).
- Requests are deduplicated by `session` + `request_id`. A request is attributed to the mission its session is bound to: the collector stamps it when it writes the event (the launch-time `leashr.mission` attribute is kept as `mission_attr` when it differs), and a report applies the first `mission.session` link of the session to any request not stamped that way (collector offline, older journal). Hooks use the same binding, so cost and `guard.*` decisions of a session never split between two missions (see `lsh-mission`). This code lives in the shared `events.js`, so `lsh-cap` (spend against a cap) and `lsh-audit` (cost in scope) count exactly the same requests (tested: no gap).
- Exit codes: 0 report, 1 no signal, 3 a check failed.

Fallback: `node scripts/report.js --dir <project> --transcript <session.jsonl>`. Transcripts are found under the agent's projects folder (Claude Code: `~/.claude/projects/<encoded path>/<session id>.jsonl`). Lines are deduplicated by `message.id` (one API message is written several times), subagent files are included, cost stays `n/a`. When OpenTelemetry events exist for the same session, the report prints the token gap between both.

## Say it right

- Always write "estimated cost" (`cost_usd_est`): it is Claude Code's client-side estimate at list price, not an invoice. On a subscription there is no per-token bill.
- Never fill a missing cost with a price table or an average. Say which signal is missing and how to get it.
