---
name: lsh-init
description: Install Leashr governance in a project - default permission rules, the PreToolUse guard hook, the spending cap hooks and statusline, the failure recorder that feeds lsh-learn, the session hook that links sessions to missions, the audit reader, the .mission folder, and the OpenTelemetry settings that let cost be collected. Idempotent, merges without overwriting (an existing statusline is a conflict unless chained), refuses to write outside its target, and has a dry run that shows the diff. Use when the user wants to set up, install, initialise or repair Leashr in a repository.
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

### Statusline

The cap needs its statusline to see the cost of interactive sessions. An existing statusline is never replaced silently:

- in `.claude/settings.json`, or in the user settings (`--user-settings`, default `$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`, only read): CONFLICT, the statusline is left as it is. Re-run with `--chain-statusline` to keep it: its command is saved in `.leashr/statusline-chain.json`, run first with the same input (through `$SHELL`), and the cap line is printed on the line below (observed on 2.1.310: both lines shown). A statusline chained from user settings is personal: do not commit that file. User settings that are not valid JSON are a CONFLICT too (an existing statusline cannot be ruled out).
- in `.claude/settings.local.json`: it overrides the project one, CONFLICT even with `--chain-statusline` (remove it or chain it by hand).

Without the cap statusline, interactive sessions with a cap set depend on the OpenTelemetry collector, or fail closed.

The hook commands hold no machine path, so the settings file can be committed (observed on Windows with Claude Code 2.1.310: `$CLAUDE_PROJECT_DIR` is expanded). Commit `.leashr/` (except `state/`) with it, or every clone fails closed: a missing hook script blocks every tool call (observed with `onFailure: "block"`).

## Update an installed project: `--update-runtime`

By default an installed runtime file that differs from this skill version is a CONFLICT and is never overwritten. `--update-runtime --target <project root>` brings `.leashr/bin/` up to date instead, with `--dry-run` showing the diff of every file first:

- a file identical to this skill version: `unchanged`;
- a file that is a version Leashr shipped earlier (its SHA-256, line endings ignored, is listed in `scripts/runtime-hashes.json`): `update`, replaced;
- a missing file: `write`;
- any other file (modified by the user, or from an unknown version): CONFLICT, not replaced. `--force` replaces it anyway and keeps the old content next to it as `<file>.user-backup`.

It only touches the six files of `.leashr/bin/` (and their `.user-backup`), never settings, hooks, `rules.json`, `cap.json` or `.mission/`; project scope only; a `bin` folder that is a link leaving the target stops the run. Idempotent. Exit codes as above (3 on CONFLICT). It then compares `.leashr/rules.json` (yours, never edited here) with the bundled defaults and prints one line per default rule that is `missing`, `outdated` (an older Leashr version of that rule) or `modified` (differs from every Leashr version: yours), followed by the `lsh-rules` command to preview the merge (`rules.js merge-defaults --rules <file> --dry-run`) and to apply it (`--write`, which keeps your own and modified rules and writes a backup). Update the runtime first: the merge refuses rules that the installed hook cannot read. Run the normal init afterwards to add hooks a newer version needs.

Maintainers: every time a runtime script changes, append its new SHA-256 to `scripts/runtime-hashes.json` (the test of this skill prints the line to add). A version missing from the list is treated as modified.

## Remove: `uninstall.js`

`node scripts/uninstall.js --target <project root> [--dry-run] [--purge-audit]`. Project scope only; idempotent; `--dry-run` prints the actions and the `settings.json` diff. From the npm package: `npx leashr uninstall [--target <dir>]` (default: the current directory), same options and exit codes.

- `.claude/settings.json`: only the hook commands written by `init` are removed (the five governance hooks, plus the `--context` and `--advisor` ones; exact command match, so a hook of yours stays, even in the same group); the cap `statusLine` is replaced by the one saved in `.leashr/statusline-chain.json` (restored as it was when it came from the project settings, dropped when it came from user settings). A file left empty is deleted. `init` writes the file with 2-space indentation, so `init` then `uninstall` gives back the original byte for byte when it already had that format.
- `.leashr/statusline-chain.json` unreadable (not valid JSON): the original statusLine cannot be restored, so the cap `statusLine` stays in `.claude/settings.json` together with `.leashr/bin/cap.js` that it runs, `.leashr/bin/events.js` that `cap.js` requires (so the statusLine keeps working) and the chain file itself; the chain file is reported as CONFLICT (exit 3). Same outcome when the saved `statusLine` runs another command than the chained `command` (a statusLine that never ran is not written into the settings). Fix or delete the chain file by hand, then run `uninstall.js` again.
- `.leashr/bin/*.js` identical to a version Leashr shipped, `rules.json` identical to the defaults, `.gitignore` (`state/`), `statusline-chain.json`, `state/`: deleted. A modified runtime file is a CONFLICT (kept, exit 3); a changed `rules.json` is kept.
- `cap.json`, `kill.json`, `learn.json`, `advisor.json`: kept (your settings). `.mission/events/` (audit journal): kept, deleted with `--purge-audit`. Empty folders left behind are removed.
- Never touched: `.claude/settings.local.json`, user settings, the `--scope user` OTel keys.

## User scope: `--scope user --target <agent config dir>`

Merges into `<target>/settings.json` `env`: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_ENDPOINT=<endpoint>`, `OTEL_METRIC_EXPORT_INTERVAL=10000`, `OTEL_LOGS_EXPORT_INTERVAL=5000`. A key already set to another value is a CONFLICT and is kept. `OTEL_RESOURCE_ATTRIBUTES` is never written here (missions belong to `lsh-mission`).

Why a separate scope: Claude Code ignores the telemetry switches in project settings (observed on 2.1.310: no export at all), so they must live in user settings or in the shell. The real user config (`~/.claude`) is the user's: ask before targeting it, and show the dry run.

## Guarantees

- Idempotent: a second run changes nothing (`unchanged` / `kept`).
- Merge only: no key, hook, permission, statusline or rule is removed or replaced (a chained statusline is moved to `.leashr/statusline-chain.json`, only on request).
- Writes only inside `--target`; a path that resolves outside it through a link or junction stops the whole run before any write. Invalid JSON in an existing settings file also stops it.
- `--endpoint` must be a local `http://127.0.0.1|localhost|[::1]:<port>` collector.
- Exit codes: 0 done, 1 error (nothing written), 3 done with conflicts.

## Versions: `check.js` and the init warning

`node scripts/check.js --target <project root>` writes nothing. It prints the Claude Code version (`claude --version`), Node, and the state of each file of `.leashr/bin/`: `current`, `outdated` (a version Leashr shipped earlier: `init.js --update-runtime` replaces it), `modified` (kept; `--force` replaces it with a backup), `missing`. Exit 0 if every file is current, 3 otherwise, 1 if the target does not exist.

`init.js` ends with the same Claude Code line. Declared matrix in `scripts/compat.json`: Claude Code proved on 2.1.310 (minimum 2.1.310), Node proved on 24.14 (minimum 24). Any other Claude Code version, or one that cannot be detected, prints a WARNING that hooks, statusline and OpenTelemetry settings were not verified there; it never changes the exit code. Not proved: behaviour on a changed payload format, Node 20 and 22, any Claude Code version other than 2.1.310.

Maintainers: when a new Claude Code version is verified (payloads captured, live session), add it to `tested` in `compat.json`.

## After init

1. `node <skills>/lsh-rules/scripts/rules.js test --rules <project>/.leashr/rules.json`
2. `node <skills>/lsh-cost/scripts/collector.js --dir <project>` (keep running; also needed by the cap in `claude -p`)
3. `node <project>/.leashr/bin/mission.js start <slug> --dir <project> [--claude-local-settings]`. Without a mission, events still work with `mission: null`.
4. Optional cap: `node <project>/.leashr/bin/cap.js set --mission <usd> --day <usd>`
5. Restart the agent so it loads the hooks and the statusline, and accept the folder trust prompt (the statusline needs it).

## Other agents

Only Claude Code settings are written. Codex (`.codex/hooks.json`), Cursor (`.cursor/hooks.json`) and Antigravity (`.agents/hooks.json`) use other files and schemas: `lsh-rules` reads their real payloads (see its "Other agents"), but `lsh-init` writes no config for them yet. Gemini CLI is no longer a target (Antigravity replaces it).
