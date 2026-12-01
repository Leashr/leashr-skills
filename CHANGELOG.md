# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/), versions follow [Semantic Versioning](https://semver.org/).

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
