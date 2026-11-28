---
name: lsh-sync
description: Send the cost, token and rule-decision metrics of the local Leashr journal to the hosted Leashr dashboard, only after an explicit link with a per-repository token. Use when the user wants to connect a repository to the dashboard, push or check pending events, unlink a repository, or asks what leaves the machine.
compatibility: Requires Node.js (tested on 24.14). Talks to a Leashr dashboard that serves POST /api/v1/events (wire format leashr.events/1).
---

# lsh-sync

Nothing leaves the machine before `link`. After it, only level-1 metrics leave: the fields listed per type in `scripts/wire-format.json`, nothing else. Every string of an outgoing event also goes through `scripts/privacy.js` (e-mails, tokens, home-directory paths masked); the inventory and its proofs are in `docs/privacy.md`.

## Commands

`node scripts/sync.js <command> [--dir <project>]` (default project: the current folder).

| Command | Does |
|---|---|
| `link --endpoint <url>` | Reads the token (`lsh_…`, created on the dashboard settings page) from stdin, never from an argument, checks it with the host, then stores it in `~/.leashr/credentials` (one entry per absolute project path, mode `0600` outside Windows). `--endpoint` is required and has no default; it must be `https` (`http` only for `localhost`). |
| `push` | Reads every file of the journal (`.mission/events/*.jsonl` and the old `.mission/events.jsonl`), sends what is after the cursor in batches of at most 500 events or 512 KiB, and moves the cursor (`<project>/.leashr/state/sync.json`, one byte offset per file) only after a `2xx` answer. |
| `push --background` | Same as `push`, run in a detached process: returns `0` at once, never prints, never fails the caller. Output goes to `<project>/.leashr/state/sync.log` (cut when it passes 64 KiB). |
| `auto on` / `auto off` | Adds or removes one `SessionEnd` hook in `<project>/.claude/settings.json` that runs `push --background`, so a finished session syncs without blocking it. Opt-in: `lsh-init` never adds it, `auto off` restores the settings as they were. |
| `status` | Host, token prefix and number of events waiting. Never the token. |
| `unlink` | Removes the project's entry from `~/.leashr/credentials`. |

The token is a secret: paste it when `link` asks, do not pass it on the command line (it would land in shell history and in the audit `target`). `redact()` masks `lsh_…` tokens in the journal, and the default `lsh-rules` rule `deny-secret-files-shell` refuses `cat ~/.leashr/credentials`.

## What is sent

`push` uses the same attribution and deduplication as `lsh-cost` `report.js` (`attributedRequests`, `dedupeRequests` from `scripts/events.js`): a request takes the mission its session is linked to, and a request seen twice (same `session` and `request_id`) is sent once.

| Type | Fields (plus `event_id`, `ts`, `type`, `mission`, `session`, `agent`, `agent_id`, `source`) |
|---|---|
| `cost.request` | `model`, `effort`, `tokens_in`, `tokens_out`, `tokens_cache_read`, `tokens_cache_write`, `cost_nusd` (integer nano-dollars from `cost_usd_est`, absent when the cost is unknown, never 0), `request_id` |
| `mission.started` | `title`, masked by `scrub()` (`privacy.js`) before the cut to 120 characters |
| `mission.ended` | `started_at` |
| `mission.session` | none |
| `guard.*` | `tool`, `tool_kind`, `rule`, `decision`, `decided_by`, `duration_ms` |
| `cap.warned`, `cap.reached`, `cap.denied` | `tool`, `hook`, `rule`, `decision`, `decided_by`, `scope`, `mission_spent_usd`, `day_spent_usd`, `duration_ms` |

Never sent: `target` (command), `reason`, `note`, `tool_use_id`, prompts, paths, e-mail, account or organization ids, any field not in the table. Other types (`cost.metric`, `cap.deferred`, `cap.set`, `tool.failed`, …) stay local. `event_id` is the SHA-256 of the raw journal line, so the host drops a batch sent twice. An event over a database bound (mission over 64 characters, for instance) stays local and is counted as such.

## Exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | done | |
| 1 | usage, or no link for this project (`push` then opens no connection) | run `link` |
| 2 | host unreachable, no answer within 10 s (`LSH_SYNC_TIMEOUT_MS` changes it), `5xx` or `429` | run `push` later: the cursor did not move, nothing is lost or sent twice |
| 3 | token revoked or invalid (`401`) | create a token on the dashboard, run `link` again |
| 4 | batch rejected (`400`, `413`), with the index of the event | report it: the journal holds something the format does not accept |

The local journal is never modified.
