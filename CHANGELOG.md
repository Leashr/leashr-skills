# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/), versions follow [Semantic Versioning](https://semver.org/).

## [0.1.1] - unreleased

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
- README and `docs/install.md`: `npx leashr init` is available from npm (`leashr@0.1.0`); the "not available yet" lines are gone.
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
