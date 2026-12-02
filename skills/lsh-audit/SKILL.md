---
name: lsh-audit
description: Read the audit trail of what the agent was allowed, denied or asked to do, filtered by period, rule, mission or session, summarised or exported as JSON or CSV (read-only, secrets masked). Use when the user asks why a call was blocked or denied, which rule fired, what happened in a session or mission, or wants an audit export. Not for writing rules (lsh-rules) or costs (lsh-cost).
compatibility: Requires Node.js (tested on 24.14). Reads the journal written by lsh-rules, lsh-cap, lsh-learn, lsh-mission and lsh-cost; any agent whose hooks write it.
---

# lsh-audit

`node scripts/audit.js [--dir <project> | --events <file>] [filters] [--summary] [--format table|json|jsonl|csv]`

`lsh-init` also installs it as `.leashr/bin/audit.js`. It only reads the journal: `.mission/events/YYYY-MM-DD.jsonl` (one file per local day) and the older single file `.mission/events.jsonl` if one is still there (the next `cap.js` call splits it into day files). It writes nothing, not even an export file (redirect the output). `--events <file>` reads one file as it is.

## What is in the journal

| Type | Written by | Meaning |
|---|---|---|
| `guard.allowed`, `guard.deferred`, `guard.asked`, `guard.denied` | `lsh-rules` hook, before each tool call | permission rule decision |
| `cap.deferred`, `cap.warned`, `cap.reached`, `cap.denied` | `lsh-cap` hooks, before each tool call and prompt | spending cap and kill switch decision |
| `cap.set`, `cap.kill_on`, `cap.kill_off` | `lsh-cap` commands | cap or kill switch changed |
| `tool.failed` | `lsh-learn` hook, after a failed tool call | input of `lsh-learn` |
| `mission.started`, `mission.ended`, `mission.session` | `lsh-mission` | mission changes, session bindings (one per session, the first wins) |
| `cost.request`, `cost.metric` | `lsh-cost` collector | estimated cost (OpenTelemetry) |

Decision events carry `session`, `agent` (the sub-agent name Claude Code gives the hook, such as `lsh:review`; `main` in the main session; absent before P2 of `lsh-agents`), `agent_id` (set inside a subagent), `tool_use_id`, `tool`, `target` (command or path, secrets masked), `rule`, `decision`, `decided_by`, `reason` and `mission`. Events written before lot 2 have no `tool_use_id`.

## Filters

- Default view: decisions and cap or kill switch changes. `--all`: every event type.
- `--since` / `--until`: ISO date, `today`, or a duration (`30m`, `24h`, `7d`). Without `--events`, a listing reads only the day files of the period plus one day on each side; a `--summary` reads every day, because cost attribution needs the session links of earlier days.
- `--type guard,cap.reached`: a family (`guard`, `cap`, `cost`) or an exact type, comma separated.
- `--decision allow|defer|ask|deny`, `--rule <id>`, `--mission <slug>`, `--session <id or prefix>`, `--tool <name>`, `--decided-by <who>` (`autopilot`, `rule`, `default`...).
- `--autopilot`: what the autopilot let through without asking anyone (`decided_by: "autopilot"`, `allow`); its `effect` is in the JSON output.
- `--agent main` (main session only) or `--agent <agent name, id prefix or subagent type>`. A name is compared literally, not as a regular expression: `--agent lsh:review` returns exactly the decisions taken inside `lsh:review` runs (both hooks), and not `lsh:reviewer`.
- `--limit N`: the last N events.

## Summary (`--summary`)

Counts by type, decision, rule, mission, session, agent id and agent name (all runs of a name together); refused or asked calls; kill switch changes; and:

- **Tool calls**: lsh-rules and lsh-cap each decide every call; events are joined by `session` + `tool_use_id`. The final decision is the strongest vote, as Claude Code applies it: deny over ask over allow, and a defer is no vote. A warning lists calls decided by fewer hooks than the others (hook missing, crashed or added later).
- **lsh:merge decisions**: one `merge.decision` event per decision of the merge agent (`merge`, `ask-human`, `wait`), written by the lsh:merge workflow or its local agent. They are listed by default (`--type merge` to see only them), counted in `Decisions` and `By rule`, and a separate line gives how many were executed and how many only observed. Printed fields: `pr`, `head`, `base`, `mode`, `executed`, `cost_usd`, with the usual decision fields.
- **Estimated cost in scope**: `cost.request` events, deduplicated by session and request id and attributed to missions by the same `events.js` code as `lsh-cost`, so the total equals the `lsh-cost` report for the same mission or session (tested). With `--since`/`--until` only requests in the period count.

## Privacy

Only a fixed list of fields is ever printed; any other field an event may carry (prompt text, tool input, personal OpenTelemetry attributes) stays out of every format. `target`, `reason` and `error` go through the shared secret masking again before printing The masking is a pattern list:,In csv, a text cell starting with =, +, -, @, tab or CR is prefixed with an apostrophe so a spreadsheet does not run it as a formula. The masking is a pattern list: a third-party tool wrote them in clear. The masking is a pattern list: an unknown secret format can get through, so do not log secrets in the first place.

## Exit codes

0 output printed (even with no match), 1 bad option.
