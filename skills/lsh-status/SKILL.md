---
name: lsh-status
description: One read-only recap of a project governed by Leashr - the current mission, whether the kill switch is on, the estimated cost of the mission and of today against the caps, and what was refused, asked or failed in a loop recently. Reads only local files and prints n/a when a signal is missing. Use when the user asks where things stand, what is blocked, why the agent stopped, how much the mission has cost so far, or wants a status before resuming work.
compatibility: Requires Node.js (tested on 24.14). Reads the files written by lsh-init, lsh-mission, lsh-rules, lsh-cap, lsh-cost and lsh-learn; works on any agent that can run node, but only Claude Code produces the cost signal today.
---

# lsh-status

`node scripts/status.js [--dir <project>] [--mission <slug>] [--window 24h] [--now <iso>] [--json]`

Read only: it never writes a file, never calls a model or the network, and never estimates a figure. Run it from the project root or pass `--dir`.

## What it prints

| Section | Source | When the signal is missing |
|---|---|---|
| Mission: slug, title, start, sessions bound, last activity | `.mission/current.json`, `.mission/sessions/`, the journal | `none current`, or `unknown` with the reason if the file is broken |
| Kill switch | `.leashr/kill.json` (`lsh-cap`) | absent = off; broken = `unknown` |
| Cost of the mission and of today, against `mission_usd` and `day_usd` | `cost.request` events (`lsh-cost` collector), `.leashr/cap.json` | `n/a` with the reason, never `$0` |
| Blocked in the window (default the last 24 h, `--window 7d` to widen) | `guard.denied`, `cap.reached`, `cap.denied`, `guard.asked`, `tool.failed` | `nothing refused, asked or failing in a loop` |
| Other missions, latest first (5) | `mission.started`, `mission.ended`, `cost.request` | not shown |
| Journal health | `.mission/events/*.jsonl` | unparsable lines are counted, never hidden |

- Scope: the current mission, or `--mission <slug>`. Without a mission, refusals and loops cover all missions.
- Cost: one line per Claude Code request (`session` + `request_id` counted once); a request whose session is bound to a mission counts for that mission (same attribution as `lsh-cost`). It is Claude Code's estimate, not an invoice.
- Caps: the cap hook of `lsh-cap` also reads the status line, so `node <lsh-cap>/scripts/cap.js status` stays the reference for why a call was refused; this recap only puts the journal figures next to the configured caps.
- A loop is one session failing on the same tool and target at least `min_failures` times in the window (`.leashr/learn.json`, default 3); interrupted calls do not count. `lsh-learn` uses a tighter window (30 minutes by default) and proposes the rule.
- The whole journal is read at each call: fine on demand, not meant for a status line.
- Targets are masked with the shared secret filter of the journal and cut at 80 characters.

`--json` returns the same report (`mission`, `kill_switch`, `cost`, `blocked`, `other_missions`, `journal`) for another skill or a status line.

## Limits

- Local only: it does not read GitHub, so it cannot tell that an issue still says "in progress" after its branch was merged (#32).
- `guard.asked` says a human was asked, not whether they answered.
- Tested on Windows with Node 24.14; the journal format is the one of Claude Code 2.1.310 sessions.
