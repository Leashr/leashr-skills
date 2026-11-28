---
name: lsh-mission
description: Set, show and end the current Leashr mission of a project so that agent cost and audit events are attributed to it, including subagents, after /clear and after a resumed session. Use when the user starts or switches a mission, task or ticket, asks which mission is active, ends one, or asks why cost is not attributed to a mission.
compatibility: Requires Node.js (tested on 24.14). Cost attribution through OTEL_RESOURCE_ATTRIBUTES works with Claude Code only (tested on 2.1.310).
---

# lsh-mission

A mission is a slug (`[a-z0-9][a-z0-9._-]{0,63}`, no spaces or commas). The current one is stored in `<project>/.mission/current.json`; every change is an event in the journal, `<project>/.mission/events/YYYY-MM-DD.jsonl` (one file per day).

## Commands

`node scripts/mission.js <command> [--dir <project>]` (`lsh-init` also installs it as `.leashr/bin/mission.js`):

- `start <slug> [--title <text>] [--switch] [--claude-local-settings]`: makes it current and emits `mission.started`. Refuses if another mission is current, unless `--switch` (which ends it first).
- `show`: mission, start time, sessions linked, sessions still bound to another mission, and whether this shell and the Claude Code local settings carry the same mission (warns otherwise).
- `end [--note <text>]`: emits `mission.ended`, clears the current mission (the file is kept, `mission: null`), removes the mission from local settings if it put it there.
- `env [--shell bash|powershell|cmd]`: prints the `OTEL_RESOURCE_ATTRIBUTES` line for the current mission, keeping other attributes already set.
- `session-start`: SessionStart hook (declared by `lsh-init`). Reads the hook JSON and binds the session to a mission: writes `.mission/sessions/<session id>.json` and emits one `mission.session` (`session`, `session_source` such as `startup` or `clear`, `attribution` `env` or `file`, `bound_by`). A session already bound is left alone (a `resume` or a second start writes nothing) and a notice says when the current mission differs. Never blocks a session.

Events carry `ts, mission, slug, type, model, effort, tier, tokens_in, tokens_out, cost_usd_est, source: "lsh-mission"` (cost fields `null`).

## How attribution works

1. Claude Code exports `leashr.mission` on every metric and event, subagents included, when `OTEL_RESOURCE_ATTRIBUTES` contains `leashr.mission=<slug>` at launch. The value is fixed for the life of the process. Observed in `claude -p` with the value set in `settings.local.json`; in the interactive TUI the same setting was NOT exported (`mission_attr: null` on every request, cause not established), so attribution there rests on the session binding (item 4). Set the variable in the shell to get the attribute in the TUI.
2. With `start --claude-local-settings`, the attribute goes into `<project>/.claude/settings.local.json` (`env`), merged with what is there. Observed on 2.1.310: Claude Code applies it to telemetry and it overrides the shell value. Every new session in the project then carries the mission without touching the shell.
3. Otherwise, launch the agent from a shell where the `env` line was run.
4. A session has one mission for good (the binding). The first Leashr component that sees a session with a mission binds it: the SessionStart hook, the rules/cap/learn hooks or the collector, in that order of arrival, from `OTEL_RESOURCE_ATTRIBUTES` if it has it (hooks do not receive the value Claude Code reads from `settings.local.json`; observed), else `.mission/current.json`. The binding file is created atomically, so racing components agree. Afterwards hooks (`guard.*`, `cap.*`, `tool.failed`) and the collector (`cost.request`) all read the binding: cost and decisions of a session never split between two missions. `lsh-cost`, `lsh-audit` and `lsh-cap` read the first `mission.session` link of a session before the attribute of a request; the attribute stays in the event as `mission_attr` when it differs.
5. A session with no mission yet stays unattributed until a component sees one, then binds to it. The events before that keep `mission: null`; the cost of the whole session goes to the bound mission.

## /clear, resume, switch

Observed live on Claude Code 2.1.310 (`claude -p` with haiku, `--setting-sources project,local`; steps in a private note, not published):

- `--resume` keeps the session id. Local settings are read again, so the request attribute is the new mission, but the session stays on the mission it was bound to: cost and hook decisions both stay there (`mission_attr` keeps the new value).
- `/clear` (stream-json input, same process) gives a new session id and fires SessionStart with `source: "clear"`: the new session is bound to the current mission.
- `start --switch` from inside a session (a Bash call) ends the mission for new sessions only: the running session keeps its binding until it ends. `mission.js start --switch` and `show` print how many sessions stay on the old mission.
- A different mission for work in a running session: start a new session (`/clear` or a new launch). Not observed: `/clear` and `/resume` typed in the interactive TUI (an Orca terminal could not be created for a scratch project); the hook input is the same as in the observed cases and `lsh-audit/test/mission-attribution.test.js` replays them.

## Rules

- Never put `OTEL_RESOURCE_ATTRIBUTES` in the shared `.claude/settings.json`: it would override every teammate's mission (observed: project and local settings override the shell).
- Ask before writing `settings.local.json` if the user manages it by hand.
- If the reader closes stdout early (`mission.js start … | head -1`), EPIPE is ignored: the command finishes its writes, prints no trace and exits with the code it would have had (0 on success, 1 on error). Same for mission.js, cap.js, rules.js, report.js, learn.js, quota.js, agents.js, init.js and audit.js (not the hooks evaluate.js and collector.js). cap.js guard and prompt keep code 2 for an exit-2 refusal whatever happens to stdout.

## Other agents

`OTEL_RESOURCE_ATTRIBUTES` attribution is documented for Claude Code only. Elsewhere the mission file, the `mission.*` events and the session links still work wherever a session-start hook exists (documented for Codex, Cursor, Gemini CLI and Antigravity, not tested), but cost is not tagged by the agent itself.
