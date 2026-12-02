# Update an installed project: `--update-runtime`

Detail of the update shown in `SKILL.md`.

By default an installed runtime file that differs from this skill version is a CONFLICT and is never overwritten. `--update-runtime --target <project root>` brings `.leashr/bin/` up to date instead, with `--dry-run` showing the diff of every file first:

- a file identical to this skill version: `unchanged`;
- a file that is a version Leashr shipped earlier (its SHA-256, line endings ignored, is listed in `scripts/runtime-hashes.json`): `update`, replaced;
- a missing file: `write`;
- any other file (modified by the user, or from an unknown version): CONFLICT, not replaced. `--force` replaces it anyway and keeps the old content next to it as `<file>.user-backup`.

It also adds the missing lines of `state/`, `*.user-backup`, `statusline-chain.json` and `*.tmp` to `.leashr/.gitignore` (written if absent, rest untouched), so the files of one machine stay out of git, writes `.leashr/.gitattributes` and, in a git project, adds `.claude/worktrees/` to the project `.gitignore`. Besides the files of `.leashr/bin/` (and their `.user-backup`) it touches only what an install before 0.1.11 wrote (below), never `cap.json` or `.mission/`; project scope only; a `bin` folder that is a link leaving the target stops the run. Idempotent. Exit codes as above (3 on CONFLICT). It then compares `.leashr/rules.json` (yours, never edited here) with the bundled defaults and prints one line per default rule that is `missing`, `outdated` (an older Leashr version of that rule) or `modified` (differs from every Leashr version: yours), followed by the `lsh-rules` command to preview the merge (`rules.js merge-defaults --rules <file> --dry-run`) and to apply it (`--write`, which keeps your own and modified rules and writes a backup). Update the runtime first: the merge refuses rules that the installed hook cannot read. Run the normal init afterwards to add hooks a newer version needs.

## What an install before 0.1.11 wrote, and how it is migrated

Hooks and statusline added to `.claude/settings.json`, all as `node "$CLAUDE_PROJECT_DIR/.leashr/bin/<script>"`:

| Event | Command | Options | From |
|---|---|---|---|
| `PreToolUse` (`*`) | `evaluate.js` | `timeout: 10`, `onFailure: "block"` | `lsh-rules` |
| `PreToolUse` (`*`) | `cap.js guard` | `timeout: 10`, `onFailure: "block"` | `lsh-cap` |
| `UserPromptSubmit` | `cap.js prompt` | `timeout: 10`, `onFailure: "block"` | `lsh-cap` |
| `statusLine` | `cap.js statusline` | `refreshInterval: 2` | `lsh-cap` |

Claude Code runs the two `PreToolUse` hooks for every call; any deny wins. Commit `.leashr/` (except `state/`) with it, or every clone fails closed: a missing hook script blocks every tool call (observed with `onFailure: "block"`).

| `.leashr/rules.json` | written from `lsh-rules/scripts/default-rules.json` if absent; an existing file is kept as is |
|---|---|
| `.leashr/.gitignore` | `state/` (statusline cost states, collector heartbeat, quota samples stay local); an existing file is kept |

In a real project (#243) this cost two Node processes per tool call, blocked every call, reads included, when a heavy build made the hooks time out, blocked prompts when `cap.js` crashed, blocked every clone without Node, and rewrote an 860-line `rules.json` at each update. `--update-runtime` rewrites them once: the two `PreToolUse` groups become the two `hook.js` groups at the same place, the other commands get the Node and `.leashr/` check, `onFailure` leaves `UserPromptSubmit`, the statusline runs `statusline.sh`, and `rules.json` keeps only the user's changes (`rules.js` `toOverlay`: a default in a Leashr version is dropped unless the user's version is stricter, an absent `allow` default goes to `"disabled"`, an absent ask or deny default is turned on, and the result is checked: no kept rule changed, no ask or deny weaker; otherwise the complete file is kept). Hooks that are not Leashr's are never touched.

## Migration of an install made before 0.1.11

It migrates, once, what an install before 0.1.11 wrote: Leashr's own hooks in `.claude/settings.json` (other hooks untouched), a complete `rules.json` reduced to the user's changes (backup kept, no rule or human gate lost, any doubt keeps the file), the `.gitignore` lines. It ends with one proposed commit, `chore: update Leashr to x.y.z`, on its own branch: never push a Leashr update to the host project's default branch, open a pull request.
