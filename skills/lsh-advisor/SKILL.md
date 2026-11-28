---
name: lsh-advisor
description: Governed second opinion before a risky step - deterministic rules (recursive deletes, branch and database deletes, database resets and migrations, CI, auth and settings files, SQL policies and grants, the same call failing again and again) hold the call once until a stronger model (claude-opus-5-5 by default) has advised on a short brief, never the whole transcript. Calls and cost are capped per mission and journaled. Use when the user wants an expert check before destructive, security or migration work, wants to cap or audit advisor calls, or asks how often the advisor would have fired on past sessions.
compatibility: Requires Node.js (tested on 24.14) and the claude CLI for the advice itself (tested with Claude Code 2.1.310). The hook is a Claude Code PreToolUse hook installed by lsh-init --advisor. The failures rule reads tool.failed events written by lsh-learn.
---

# lsh-advisor

`node scripts/advisor.js <hook|ask|check|scan|report> [--dir <project>]`

**Experimental.** Off by default: the hook is installed only with `lsh-init --advisor`. Its rules and the bench figures below may change between versions.

## What it does

`lsh-init --advisor` adds a `PreToolUse` hook (`Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit`): `node "$CLAUDE_PROJECT_DIR/.leashr/bin/advisor.js" hook`.

1. Each call is classified by fixed rules, no model involved (`check` shows the verdict for one call).
2. A risky call not yet advised in this session is denied once. The reason names the rule and the command to run: `node .../advisor.js ask --key <key>`.
3. `ask` builds a brief of at most 6,000 characters: the call (masked), the new content of an edit, the user's last three requests, the recent `tool.failed` events, `git status --short`. It runs `claude -p` on the advisor model with no tools, no session saved, its own system prompt, `--max-budget-usd` per call. The advice starts with `PROCEED`, `PROCEED WITH CHANGES` or `STOP AND ASK THE USER`.
4. The journal gets `advisor.call` with `cost_usd_est`, tokens, duration, verdict, the size and hash of the advice, never its text or the brief. The same call then passes.

The call is released, never held forever, when the advice is recorded, when the advisor fails (`advisor.error`: no `claude`, error, timeout) or when the cap is reached (`advisor.capped`). A broken `advisor.json` or an unreadable call never blocks: the hook is advisory. It is a check before the step, not a barrier. Hard refusals belong to `lsh-rules`, whose decisions still apply after the advice.

## Rules

| Rule | Fires on |
|---|---|
| `delete` | recursive `rm` or `Remove-Item -Recurse` outside build folders (`node_modules`, `dist`, `build`, `.next*`, `coverage`, `tmp`) and temporary folders, `rmdir /s`, `find -delete`, `git clean` (not `-n`), `git branch -d/-D`, `git push --delete`, `git tag -d`, `git stash drop/clear`, `git rm -r`, database resets (`supabase db reset`, `prisma migrate reset`, `FLUSHALL`), and with a SQL client in the command: `DROP`, `TRUNCATE`, `DELETE FROM` without `WHERE` |
| `migration` | migration commands (`supabase db push`, `prisma migrate deploy`, `alembic upgrade`, `npm run migrate`, ...) unless `--dry-run`; writes to a migration folder |
| `security` | writes to `.github/workflows/`, `.claude/settings*.json`, `.leashr/{rules,cap,advisor}.json`, files named auth, security, permissions, rbac, acl, crypto, oauth, jwt, csrf, sso, rls (tests and `.md` excluded); `CREATE POLICY`, row level security, `GRANT`, `REVOKE` in a `.sql` file or run by a SQL client |
| `failures` | after a loop of `lsh-learn`: at least `min_failures` failures of the same call in `window_minutes`, in this session; the next shell or edit call is held once |

Shell variables set in the same command (`S=/tmp/x; rm -rf $S/y`, PowerShell `$S = '...'`), `cd` into a temporary folder and here-documents read by `cat`, `tee` or an interpreter are taken into account. A command that calls `advisor.js` is never held.

## Cap and cost

`.leashr/advisor.json` (optional, `{"version": 1, ...}`, unknown keys are an error):

| Key | Default |
|---|---|
| `model`, `effort` | `claude-opus-5-5`, `medium` (full model ids only) |
| `max_calls`, `max_usd` | 5 calls, 1 USD per mission (per session without a mission) |
| `per_call_usd` | 0.5 (`--max-budget-usd` of each advice) |
| `timeout_seconds` | 240 |
| `min_failures`, `window_minutes` | 3, 30 (as `lsh-learn`) |
| `rules` | `{"delete": true, "migration": true, "security": true, "failures": true}` |

`report [--mission <slug>] [--json]` gives held calls, advice calls, cost per rule and verdicts. The cost is the `total_cost_usd` that `claude -p` reports (client estimate at public prices).

## Measured (Claude Code 2.1.310, 26/11/2026)

- Real sessions (`claude -p` on `claude-haiku-5-5`, project set up by `lsh-init --advisor`): a branch delete, a new migration file and a CI workflow edit were each held once, advised by `claude-opus-5-5` for 0.019 to 0.022 USD and 5 to 7 s per advice; running the tests, editing a plain source file and listing files triggered nothing.
- `scan` on past transcripts: 146 held calls for 14,910 shell or edit calls (0.97 %) on one project, 120 for 31,930 (0.38 %) on nine others. Hand-labelled random samples, unclear cases counted as false: 43 of 60 holds matched the rule's intent on the first corpus, 24 of 40 on the held-out one. Most false holds are deletions of scratch folders through variables the rules cannot resolve.

## Limits

- The advisor sees a brief, not the session: it can miss what is only in the transcript.
- The model can skip the advice by changing the command (a new call gets its own key and is held again) or by giving up; the cap bounds the cost, not the agent.
- Rules are patterns: a deletion inside a script file, or through a variable set elsewhere, is not seen; a deletion of regenerable output outside the known folders is held.
- Other agents (Codex, Cursor, Antigravity): not installed by `lsh-init`, not tested. `scan` reads Claude Code transcripts only.
