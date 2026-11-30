---
name: lsh-init
description: Install, update or repair Leashr in a repository (default permission rules, guard and spending-cap hooks, statusline, audit and mission folder), idempotent, with a dry run that shows the diff. Use when the user wants to set up, install, initialise or repair Leashr. Not for installing project dependencies or editing rules afterwards (lsh-rules).
compatibility: Requires Node.js (tested on 24.14). Writes Claude Code settings; tested with Claude Code 2.1.310 only.
---

# lsh-init

`node scripts/init.js --target <dir> [--scope project|user] [--dry-run] [--chain-statusline] [--update-runtime [--force]] [--user-settings <file>] [--endpoint http://127.0.0.1:4318] [--context [--auto-resume]] [--advisor]`

Always run with `--dry-run` first, show the diff to the user, then run without it. The script needs its sibling skills next to it (`lsh-rules`, `lsh-mission`, `lsh-cap`, `lsh-learn`, `lsh-audit`, and `lsh-context` or `lsh-advisor` with their flag): it copies their runtime.

## Project scope (default): `--target <project root>`

| Path | Action |
|---|---|
| `.leashr/rules.json` | written from `lsh-rules/scripts/default-rules.json` if absent; an existing file is kept as is |
| `.leashr/bin/evaluate.js`, `mission.js`, `events.js`, `cap.js`, `learn.js`, `audit.js` | runtime copies, so hooks do not depend on where skills are installed; an existing file that differs is reported as CONFLICT and not overwritten |
| `.claude/settings.json` | merged, see below. Hooks already present (detected by script path) are not added twice; other keys and hooks are kept |
| `.leashr/.gitignore` | `state/` (statusline cost states, collector heartbeat, quota samples stay local); an existing file is kept |
| `.leashr/statusline-chain.json` | only with `--chain-statusline`: the statusline that was there, run before the cap statusline |
| `.mission/` | created |

Hooks and statusline added to `.claude/settings.json`, all as `node "$CLAUDE_PROJECT_DIR/.leashr/bin/<script>"`:

| Event | Command | Options | From |
|---|---|---|---|
| `PreToolUse` (`*`) | `evaluate.js` | `timeout: 5`, `onFailure: "block"` | `lsh-rules` |
| `PreToolUse` (`*`) | `cap.js guard` | `timeout: 10`, `onFailure: "block"` | `lsh-cap` |
| `UserPromptSubmit` | `cap.js prompt` | `timeout: 10`, `onFailure: "block"` | `lsh-cap` |
| `PostToolUseFailure` (`*`) | `learn.js record` | `timeout: 5`, never blocks | `lsh-learn` |
| `SessionStart` | `mission.js session-start` | `timeout: 5` | `lsh-mission` |
| `statusLine` | `cap.js statusline` | `refreshInterval: 2` | `lsh-cap` |

Optional, only with their flag (nothing changes without them):

| Flag | Adds | From |
|---|---|---|
| `--context` | `.leashr/bin/context.js`; `PreCompact` (`context.js hook pre-compact`), `PostCompact` (`hook post-compact`), `SessionStart` matcher `compact` (`hook session-start`), all `timeout: 10`, never blocking | `lsh-context` |
| `--context --auto-resume` | the same, `SessionStart` matcher `compact\|clear\|startup` with `--auto-resume`: the last handoff of the mission is loaded once after `/clear` | `lsh-context` |
| `--advisor` | `.leashr/bin/advisor.js`; `PreToolUse` matcher `Bash\|PowerShell\|Edit\|Write\|MultiEdit\|NotebookEdit` (`advisor.js hook`, `timeout: 10`) | `lsh-advisor` |

`--update-runtime` and `check.js` handle `context.js` and `advisor.js` once they are installed. A project that already has a `context.js` hook for an event keeps it as it is (re-running with `--auto-resume` does not rewrite it).

Claude Code runs the two `PreToolUse` hooks for every call; any deny wins. Both write one decision each to the day file of the journal (`.mission/events/YYYY-MM-DD.jsonl`), joined by `lsh-audit` on `tool_use_id`.

No `.leashr/cap.json` is written: Leashr does not choose an amount. Without it the cap hooks only enforce the kill switch.

An existing statusline is never replaced silently (CONFLICT, kept; `--chain-statusline` runs it first); without the cap statusline, an interactive session with a cap depends on the collector or fails closed: [references/statusline.md](references/statusline.md).

The hook commands hold no machine path, so the settings file can be committed (observed on Windows with Claude Code 2.1.310: `$CLAUDE_PROJECT_DIR` is expanded). Commit `.leashr/` (except `state/`) with it, or every clone fails closed: a missing hook script blocks every tool call (observed with `onFailure: "block"`).

## Update an installed project: `--update-runtime`

`--update-runtime --target <project root>` brings `.leashr/bin/` up to date (`--dry-run` shows the diff of every file first). By default a runtime file that differs is a CONFLICT and is never overwritten; `--force` replaces it and keeps the old one as `<file>.user-backup`. It never touches settings, hooks, `rules.json`, `cap.json` or `.mission/`. States, exit codes and the comparison with the bundled rules: [references/update-runtime.md](references/update-runtime.md).

Maintainers: every time a runtime script changes, append its new SHA-256 to `scripts/runtime-hashes.json` (the test of this skill prints the line to add). A version missing from the list is treated as modified.

## Remove: `uninstall.js`

`node scripts/uninstall.js --target <project root> [--dry-run] [--purge-audit]` (from the npm package: `npx leashr uninstall [--target <dir>]`) removes only what `init` added; project scope only, idempotent. A modified runtime file or an unreadable `statusline-chain.json` is a CONFLICT (kept, exit 3); `cap.json`, `kill.json`, `learn.json`, `advisor.json` and the audit journal are kept. Details: [references/uninstall.md](references/uninstall.md).

## User scope: `--scope user --target <agent config dir>`

Merges the OpenTelemetry keys into `<target>/settings.json` `env` (a key already set to another value is a CONFLICT and is kept). Claude Code ignores these switches in project settings. The real user config (`~/.claude`) is the user's: ask before targeting it, and show the dry run. Keys: [references/user-scope.md](references/user-scope.md).

## Guarantees

- Idempotent: a second run changes nothing (`unchanged` / `kept`).
- Merge only: no key, hook, permission, statusline or rule is removed or replaced (a chained statusline is moved to `.leashr/statusline-chain.json`, only on request).
- Writes only inside `--target`; a path that resolves outside it through a link or junction stops the whole run before any write. Invalid JSON in an existing settings file also stops it.
- `--endpoint` must be a local `http://127.0.0.1|localhost|[::1]:<port>` collector.
- Exit codes: 0 done, 1 error (nothing written), 3 done with conflicts.

## Versions: `check.js` and the init warning

`node scripts/check.js --target <project root>` writes nothing: it prints the Claude Code version, Node, and the state of each file of `.leashr/bin/` (exit 0 if every file is current, 3 otherwise, 1 if the target does not exist). `init.js` ends with a WARNING on a Claude Code version that was not verified, and never changes its exit code. Matrix and states: [references/versions.md](references/versions.md).

## After init

1. `node <skills>/lsh-rules/scripts/rules.js test --rules <project>/.leashr/rules.json`
2. `node <skills>/lsh-cost/scripts/collector.js --dir <project>` (keep running; also needed by the cap in `claude -p`)
3. `node <project>/.leashr/bin/mission.js start <slug> --dir <project> [--claude-local-settings]`. Without a mission, events still work with `mission: null`.
4. Optional cap: `node <project>/.leashr/bin/cap.js set --mission <usd> --day <usd>`
5. Restart the agent so it loads the hooks and the statusline, and accept the folder trust prompt (the statusline needs it).

## Other agents

Only Claude Code settings are written. Codex (`.codex/hooks.json`), Cursor (`.cursor/hooks.json`) and Antigravity (`.agents/hooks.json`) use other files and schemas: `lsh-rules` reads their real payloads (see its "Other agents"), but `lsh-init` writes no config for them yet. Gemini CLI is no longer a target (Antigravity replaces it).
