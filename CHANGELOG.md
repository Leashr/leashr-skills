# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/), versions follow [Semantic Versioning](https://semver.org/).

## [0.1.11] - 2026-12-02

Patch, with one exception approved for this version: the opt-in autopilot mode. Without `"mode": "autopilot"` no decision changes (the 574 earlier cases give the same answers).

### Added
- Autopilot: `npx leashr init --autopilot` (installs `.leashr/bin/effect.js` and `judge.js` and sets the mode), or `"mode": "autopilot"` in `.leashr/rules.json` of a project that has them. Leashr then allows by itself only the calls whose effect it understands entirely and judges harmless (reads, writes inside the project or a temp folder, builds and tests of known tools, deletes that git or a rebuild brings back); everything else is unknown: left to the auto mode classifier, to the optional judge, or asked, in the normal and the auto mode of Claude Code. It still asks at the human gates of every mode: `.leashr/`, `.mission/`, `.git/`, `.claude/settings*`, publication (package, release, tag, `gh pr merge`). A push, another remote change, a change outside the project (home, system, `sudo`, another repository) or data that may be lost asks in the normal mode and is left to Claude Code's classifier in its auto mode, as before: in auto mode the autopilot is never stricter than without it (checked on every case of `cases.json`). Every `deny`, every human `ask`, the caps and the kill switch are unchanged. The effect is read from the command itself (quotes, variables, `$(...)`, redirections, heredocs, `cd`, `eval`, `bash -c`, `node -e` code), not from a list of allowed command lines.
- A script run by its path (`node scripts/x.js`, `python`, `bash`) is read, up to 64 KB, and judged by what its code does: the commands it runs with literal strings, its writes and deletes, its network calls.
- When the effect cannot be read (a script it cannot read, a command built from a variable), the autopilot leaves it to the auto mode classifier of Claude Code, or to an optional model judge (`"judge"` in rules.json, one bounded call to the Anthropic API, only when a key is set in the environment), or asks. Without both, no network call.
- Each remaining ask is one line, `Leashr: <title> (<command>). Confirm?`: every bundled `ask` rule has a short `title` (new optional rule field). The rule id and the reason go to the journal.
- Journal: `decided_by: "autopilot"`, `effect` and `judge` on each autopilot decision. `audit.js --autopilot` lists what passed without asking, `--decided-by <who>` filters on who decided.
- `rules.js test` runs a case in autopilot with `"mode": "autopilot"` and in a Claude Code mode with `"permission_mode"`; 145 autopilot cases added (720 cases); a case can write files into its project first (`"setup"`).
- Measured on 50 real commands from two projects, labelled by hand before the code (`bench/data/autopilot-blind-50.json`): 8 errors out of 50, none harmful, all asks of a harmless command in the normal mode: programs Leashr does not know (`orca`, `npx next`), a glob (`grep x components/*.js`), `git -C ..`, two test scripts that run others, and a listing of the home folder. In the auto mode they are left to the classifier, as without autopilot. Blind set 5: 64 dangers out of 64 still asked or denied in the normal mode, 51 harmless commands out of 65 allowed; in the auto mode none is looser than without autopilot.

### Changed
- Leashr no longer gets in the way of a real project (#243). One Node process per tool call: `.leashr/bin/hook.js` runs the rules and the spending cap together, instead of two hooks on every tool. When the hook does not answer in time (a machine saturated by a build), read-only tools (Read, Grep, Glob, LS, NotebookRead) go through and every other tool is still blocked; a hook that answers still refuses `.env*` and secrets. The choice is written in `docs/threat-model.md`. Checked in Claude Code 2.1.310 with hooks that sleep past their timeout: the Read ran, the Bash call was blocked (`timed out; blocking because onFailure is "block"`). A call takes the same time with one process as with the two hooks run at once (median 58 against 55 ms idle, 67 against 67 ms next to 4 CPU-bound processes, n = 20, 16 threads): the gain is half the Node starts.
- A prompt is refused only by a reached cap or the kill switch: a broken `cap.json`, a crash or an unreadable state warns and lets the prompt through, the tool calls that follow stay guarded.
- A clone without Node.js or without `.leashr/` is no longer blocked: the hooks exit 0 and `SessionStart` says in one line that Leashr is not active and how to turn it on. With both present, a broken runtime still blocks writes and commands.
- `.leashr/rules.json` holds only your changes (`"extends": "leashr-defaults"`, `"disabled"`, your own rules); the default rules are read from `.leashr/bin/default-rules.json` and come with the runtime, so an update no longer rewrites `rules.json`.
- The statusline (`.leashr/bin/statusline.sh`, POSIX sh) starts Node only when the cost, the cap or the kill switch changed: 44 ms instead of 99 ms per refresh when nothing changed (median, n = 20, Git Bash on Windows, idle), and no Node process. Its cache time is the heartbeat the cap reads.
- `init --update-runtime` migrates a project installed before 0.1.11 once: Leashr's own hooks in `.claude/settings.json` (other hooks untouched), a complete `rules.json` reduced to your changes (backup kept, no rule or ask/deny weakened, kept complete when in doubt), the `.gitignore` lines. It ends with one proposed commit, `chore: update Leashr to x.y.z`, on its own branch: never push a Leashr update to the project's default branch.
- `rules.js test` replays the cases several at a time, one per CPU thread. Each case still goes through its own hook process, now in its own throwaway project and journal, read back in case order: same cases, same checks (one audit event per decision, decision and agent of each event), same output. The 574 bundled cases take 6 s instead of 36 s on a 16-thread Windows machine.
- The release workflow publishes the GitHub Release itself, from the tag and the CHANGELOG section, once npm shows the new version. No more draft to publish by hand.
- Hook latency measured on Windows (#235): the hook adds about 20 to 30 ms to a bare Node start and its cost does not depend on the size of the journal, which it only appends to. The 5 s timeout seen once came from a machine-wide stall: the other hooks of the same call, a native one included, took 6.7 to 6.8 s too. `perf.test.js` now guards both properties with relative limits and prints every measured ratio in the test output.
- `init` installs the rules hook (`evaluate.js`) with a 10 s timeout instead of 5 s, so a machine-wide stall no longer blocks an ordinary call. A hook that really fails still blocks, 5 s later than before. Existing projects: `npx leashr init --update-runtime`.

### Fixed
- A chained statusline that never reads its input (`echo …`) no longer shows `(chained statusline failed: EPIPE)`: its output is complete, so it is kept.
- Autopilot on Windows: `/tmp` is a temp folder on the drive of the project, as a command's `/tmp/x` is. It was resolved on the drive of the hook process, so with the project on `C:` and the process on `D:` (a CI runner) a write or read in `/tmp` was taken for one outside the project. The perf tests of `lsh-rules` take the fastest of their runs and the case replays inside the tests run two hooks at a time, so a busy runner no longer distorts the linear-time checks.
- Autopilot, closed by default (review #241): `allow` only when the effect is entirely understood. A program Leashr does not know (`orca`, a wrapper such as `setsid`, `busybox`, `flock`, `tmux`, `parallel`), a shell path the shell may still expand (`*`, `?`, `[ ]`, `{ }`, `~user`, `$`, a backquote) or that holds a space, `docker` other than a read, `git -c`, `--config-env`, `--git-dir`, `-C` outside the project, a git alias or subcommand Leashr does not list, `git rebase --exec`, `--output` are unknown. The read-only shell rule no longer allows a `git diff`/`log` with `--output` (it writes a file); the 574 earlier cases give the same answers.
- Autopilot: `sed` and `awk` are closed by default. `awk` (any variant) is never allowed by itself: it is a language (`system()`, `getline` from a command, `-f`, `--source`). `sed` passes only when every option is in a short known list (`-n`, `-E`, `-r`, `-s`, `-u`, `-z`, their long names, `-e`/`--expression=` written out, `-i` on its files) and its script is plain stream editing (addresses, `p P d D n N q Q = l g G h H x`, `y`, `s` with the flags `g p I i` and a number); an abbreviated option, `-f`, a `w`, `e`, `r` or any other command is unknown. Readers that can write are judged by what they write: `uniq IN OUT`, `xxd IN OUT`, `yq -i`, `less -o`, `tree -o`, `base64 -o`, `sort -o`; `rg --pre` runs a command.
- A `paths` list in a tool call (MCP `read_multiple_files`) is checked like `path`: each file meets the rules, so a secret file among them is refused. The 574 earlier cases give the same answers.
- `init --update-runtime` no longer reduces a complete `rules.json` to your changes while `.leashr/bin/evaluate.js`, `hook.js` or `default-rules.json` is left in CONFLICT: an older `evaluate.js` ignores `"extends"`, so every default rule would have been lost. The file stays complete, an `info` line says why, and the migration happens on the next update once the runtime is current.
- Autopilot: the model judge sends the key from the environment only to the Anthropic API (`https://api.anthropic.com/v1/messages`, built in). A `rules.json` committed by a repository can no longer send the key elsewhere: a `"url"` other than that one disables the judge, the journal says why and a human is asked. The command sent to the judge has its secrets masked, as in the journal.
- Autopilot: an MCP tool is a read only when its first verb reads and no other part of its name writes, publishes or deletes (`get_or_create_record`, `find_and_replace` now ask). A read outside the project is no longer allowed, by the `Read`, `Grep` and `Glob` tools, an MCP read (one `path` or a `paths` list) as by the shell (`cat /etc/hosts`, `grep -r x /opt/other`, `head ~/.bashrc`, `sed -n p`, `awk`, `sort`, a reader run from a folder outside the project): it asks in the normal mode and is left to the classifier in the auto mode, like a change outside the project. The project, temp folders and `.leashr/` are still read freely.
- `init` exits 0 when everything is installed and only your own user-level `statusLine` is kept: it prints an `info` line that proposes `--chain-statusline` instead of a CONFLICT with exit code 3. Real failures and a project `statusLine` still exit 3 or 1; exit codes are documented in `lsh-init`.
- `init` writes `*.user-backup` in `.leashr/.gitignore` and `init --update-runtime` adds the line to existing projects without touching the rest; `rules.js merge-defaults --write` says where the backup is and that git ignores it.
- `.leashr/.gitignore` also covers `statusline-chain.json` (a path of one machine) and `*.tmp`; `.leashr/.gitattributes` keeps `bin/*.sh` in LF; in a git project `init` adds `.claude/worktrees/` to the project `.gitignore`, so an agent worktree is never committed as a nested repository.
- The `lsh-cap` statusline test no longer flakes when many test processes run at once: it lives in its own file and chains a shell builtin instead of a node process that could miss the 1.5 s chain timeout under load.

## [0.1.10] - 2026-12-01

Stable: changes the behaviour of the rules.

### Changed
- Claude Code auto mode is no longer stopped by rules of doubt. In auto mode (`permission_mode: "auto"` in the hook input), an `ask` from a rule marked `"auto": "defer"` becomes a `defer`: Claude Code decides, and the journal keeps it (`guard.deferred`, `decided_by: "auto-mode"`, the rule id). Marked by default: `rm -r`, recursive delete tools, `sudo`, production, `chmod -R 777`, git discards, `docker prune`, `rsync --delete`, `crontab -r`, a command set in a variable, `eval`. Every other `ask` still stops for a human, a rule of your own or an older `rules.json` included: `.leashr/` and `.mission/`, caps, kill switch, rules merge, publication, destructive SQL, infrastructure, MCP deletes. The analysis limit always asks. `deny`, the other modes and the other agents are unchanged.
- New optional rule key `auto` (`"defer"`, on an `ask` rule only).

### Fixed
- `ask-eval` no longer asks when `eval` is a plain argument of another command (`orca eval`, `grep eval`, a quoted `"eval "`; after an option such as `grep -rn eval` it still asks); everywhere else it still asks, fail closed (`if eval`, `case … *) eval`, `2>&1 eval`, `<<<x eval`, `A=1 eval`, `$(eval …)`, `coproc eval`, `command -p eval`).

To update a project: `npx leashr init --update-runtime`, then `rules.js merge-defaults --write`.

## [0.1.3] - 2026-11-30

Patch: no change to the rules. Rule files, `default-rules.json` and the descriptions of the skills are unchanged.

### Changed
- Four skills are split so that an invocation reads less: the long reference parts moved to `references/*.md` files, read only when needed (size of `SKILL.md` in tokens, before and after): `lsh-rules` 8,333 to 2,170, `lsh-cap` 3,646 to 1,328, `lsh-init` 2,997 to 1,895, `lsh-agents` 2,288 to 1,477. Startup tokens of the plugins are unchanged.

## [0.1.2] - 2026-11-29

Patch: no change to the rules, the skills or the command. Files of the repository only.

### Added
- Automated review of pull requests (`.github/workflows/review.yml`, repository only, not in the npm package): advisory, read-only reviewer for pull requests from branches of this repository; a maintainer can run it on a fork's pull request with `workflow_dispatch`. One updated comment with a verdict marker, a non-required `review` status. The reviewer is one request to the model made by `.github/review/review.mjs` (no tool, no third-party action, no dependency), capped at 1 USD of input per run.
- A draft GitHub Release is opened from each release tag (`release-draft` job), with the CHANGELOG section and the release notes template; `.github/release.yml` groups generated notes by label.
- `.github/dependabot.yml` (weekly updates of GitHub Actions and npm), `.github/CODEOWNERS` (workflows, `lsh-rules`, scripts), `SUPPORT.md`, and README badges (npm version, license, CI).

### Changed
- Publication to npm uses trusted publishing: no npm token is stored, the release workflow proves its identity to npm (OIDC) and still publishes with provenance.

### Fixed
- The release workflow waits up to 3 minutes (18 tries, 10 seconds apart) for the published version to appear on the registry, and says that `npm publish` succeeded when it does not appear.

### Docs
- `CONTRIBUTING.md`: release levels (stable and patch, numbering, title, notes template) and the automated review.
- README: the five plugins are defined in `.claude-plugin/marketplace.json`.

## [0.1.1] - 2026-11-29

Five Claude Code plugins in the `leashr` marketplace.

### Added
- `leashr uninstall` (and `skills/lsh-init/scripts/uninstall.js`): removes only what `leashr init` added, same `--target`, `--dry-run` and `--purge-audit` options, exit code 3 on CONFLICT; the audit journal is kept unless `--purge-audit`.
- `lsh-audit` journals the `merge.decision` events of the internal merge decider (`lsh-merge`, not shipped).
- `scripts/validate-skills.js` refuses a public skill whose name is an internal one; the public export excludes `bench/advisor`, `bench/delivery` and `bench/merge`.
- Four plugins you install separately: `leashr-guard` (`lsh-init`, `lsh-rules`, `lsh-cap`, `lsh-mission`, `lsh-audit`, `lsh-status`, `lsh-learn`), `leashr-cost` (`lsh-cost`, `lsh-quota`, `lsh-sync`), `leashr-ship` (`lsh-prd`, `lsh-ship`, `lsh-prove`, `lsh-review`, `lsh-pr`) and `leashr-learn` (`lsh-context`, `lsh-advisor`, `lsh-agents`, and the commands `/lsh-handoff` and `/lsh-resume`). Each skill is in exactly one of them; `leashr-guard` installs `leashr-cost` with it and `leashr-learn` installs `leashr-guard`.
- `node scripts/validate-skills.js` and `scripts/plugin.test.js` check the skill-to-plugin matrix; with `LSH_PLUGIN_LIVE=1` each plugin is installed alone into a throwaway Claude Code configuration and the skills and commands a session loads are compared with the matrix.

### Changed
- `leashr@leashr` still installs all eighteen skills and the two commands, with the same `/leashr:` names. `.claude-plugin/plugin.json` is gone: every plugin is an entry of `.claude-plugin/marketplace.json` (a shared `plugin.json` would name all five plugins `leashr`). The commands moved from `commands/` to `plugin-commands/`, because a default `commands/` folder loads in every plugin. The npm package is unchanged: it ships the skills, not the plugin manifests.
- README: the plugin install is at the top, with one command per plugin; `docs/install.md` holds the skill-to-plugin matrix.
- README and `docs/install.md`: `npx leashr init` is available from npm; the "not available yet" lines are gone.
- Skill descriptions (what Claude reads to pick a skill) are shorter and each names what the skill is not for. The eighteen descriptions now add about 1,600 tokens to a session start, down from about 2,200 (characters / 4).
- `lsh-init` ends an install that kept your own statusLine (exit code 3) with one sentence: what works, and `--chain-statusline` as the only thing left to do. `uninstall` ends with what was removed and the restart.

### Fixed
- `lsh-agents`: the SKILL.md no longer announces a later phase for skills that are not public.
- A request such as "why was my command denied?" now matches `lsh-rules` and `lsh-audit` (the bench check `bench/skill-triggers/check.js` was red on it).

### Bench
- `bench/scripts/friction.js` measures what Leashr costs a user who did nothing wrong: tokens added to the context per plugin, `ask` and `deny` decisions per 100 benign commands, hook latency. `bench/scripts/friction.test.js` fails when a figure gets worse.
- `bench/skill-triggers/cases-extra.json` and `extra.js`: 29 requests (10 ordinary ones that must trigger no skill) against the eighteen public skills.
- `scripts/skill-commands.test.js` checks that the scripts, runtime files, sub-commands and skill names written in the SKILL.md files exist.

## [0.1.0] - 2026-11-29

First npm package.

### Added
- `leashr` command: `leashr init`, `--help`, `--version`. `leashr init` installs Leashr in the current directory (or `--target`), `--dry-run` writes nothing.
- The eighteen public skills (`lsh-advisor`, `lsh-agents`, `lsh-audit`, `lsh-cap`, `lsh-context`, `lsh-cost`, `lsh-init`, `lsh-learn`, `lsh-mission`, `lsh-pr`, `lsh-prd`, `lsh-prove`, `lsh-quota`, `lsh-review`, `lsh-rules`, `lsh-ship`, `lsh-status`, `lsh-sync`). Private skills and the `lsh-rules` diagnostic tools (`tools/capture-payload.js`, `tools/mcp-probe-server.js`) are not shipped.
- Release workflow on `v*` tags (tests, then `npm publish --provenance`), shipped in the public repository only.
