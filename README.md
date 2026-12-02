<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="docs/assets/hero-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="docs/assets/hero-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <img src="docs/assets/hero-light.svg" alt="Leashr: every tool call your coding agent makes, decided before it runs. Real verdicts of the default rules: npm test allowed, npm publish asked, git push --force origin main denied, Read .env denied." width="100%">
</picture>

**Leashr decides every tool call your coding agent makes, before it runs.** Eighteen skills, plain Node, no dependencies. Built for Claude Code.

- **Rules before the tool.** Allow, ask or deny each call; a broken hook input is refused, not let through. In Claude Code auto mode, only human gates ask: rules of doubt are left to Claude Code and journaled.
- **A spending cap** per mission and per day, with a kill switch.
- **Cost per mission and a journal** of every decision, on your machine.

[![npm](https://img.shields.io/npm/v/leashr?style=flat-square&labelColor=57606a&color=1f7a4d)](https://www.npmjs.com/package/leashr) [![CI](https://img.shields.io/github/actions/workflow/status/Leashr/leashr-skills/ci.yml?branch=main&style=flat-square&labelColor=57606a&label=CI)](https://github.com/Leashr/leashr-skills/actions/workflows/ci.yml) [![status: pre-release](https://img.shields.io/badge/status-pre--release-1f7a4d?style=flat-square&labelColor=57606a)](#where-leashr-loses) [![Claude Code: 5 plugins](https://img.shields.io/badge/Claude%20Code-5%20plugins-1f7a4d?style=flat-square&labelColor=57606a)](#install-as-a-claude-code-plugin) [![Node 24](https://img.shields.io/badge/node-24-1f7a4d?style=flat-square&labelColor=57606a)](docs/install.md) [![tested on Claude Code 2.1.310](https://img.shields.io/badge/tested%20on-Claude%20Code%202.1.310-1f7a4d?style=flat-square&labelColor=57606a)](skills/lsh-init/SKILL.md) [![license: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-1f7a4d?style=flat-square&labelColor=57606a)](LICENSE)

## Install as a Claude Code plugin

One marketplace, `leashr`, five plugins, all defined in `.claude-plugin/marketplace.json`. Take the bundle you need, or the complete plugin:

```sh
claude plugin marketplace add Leashr/leashr-skills
claude plugin install leashr-guard@leashr
```

| Plugin | Skills | Install | Installs with it |
|---|---|---|---|
| **`leashr-guard`**<br>rules and a budget | `lsh-init` `lsh-rules` `lsh-cap` `lsh-mission` `lsh-audit` `lsh-status` `lsh-learn` | `claude plugin install leashr-guard@leashr` | `leashr-cost` |
| **`leashr-cost`**<br>what agents cost | `lsh-cost` `lsh-quota` `lsh-sync` | `claude plugin install leashr-cost@leashr` | nothing |
| **`leashr-ship`**<br>from intention to reviewed PR | `lsh-prd` `lsh-ship` `lsh-prove` `lsh-review` `lsh-pr` | `claude plugin install leashr-ship@leashr` | nothing |
| **`leashr-learn`**<br>long sessions and named agents | `lsh-context` `lsh-advisor` `lsh-agents` and the commands `/lsh-handoff`, `/lsh-resume` | `claude plugin install leashr-learn@leashr` | `leashr-guard`, `leashr-cost` |
| **`leashr`**<br>complete | all eighteen | `claude plugin install leashr@leashr` | nothing |

- **Why the dependencies.** The cap reads the cost that `lsh-cost` collects, so `leashr-guard` brings `leashr-cost`. The context and advisor hooks are written by `lsh-init`, so `leashr-learn` brings `leashr-guard`. Claude Code installs them for you.
- **Complete or bundles, not both.** Each skill is in exactly one bundle, and `leashr` holds all of them: installed together they would load every skill twice (`/leashr:lsh-init` and `/leashr-guard:lsh-init`).
- **Names.** Skills appear as `/<plugin>:<skill>`, for example `/leashr-guard:lsh-init`.
- **No hook in any plugin.** The rules, cap and journal hooks are written into each project by `lsh-init`, so a project without `.leashr/` is not governed and not blocked.
- **From a clone**, replace `Leashr/leashr-skills` with the path of the clone. Details and the skill-to-plugin matrix: [`docs/install.md`](docs/install.md#plugins).

## See it refuse

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/demo-dark.svg">
  <img src="docs/assets/demo-light.svg" alt="Terminal, real hook output: the agent's git push --force origin main is refused by rule deny-git-force-push; you turn the kill switch on; the agent's next call, npm test, is refused; the audit journal lists both refusals." width="720">
</picture>

```text
$ git push --force origin main      # the agent tries
Leashr blocked this Bash call (rule deny-git-force-push):
Force push rewrites shared history (--force-with-lease is allowed).
```

The call never runs. The animation is generated from the shipped hooks in a throwaway project, and `scripts/readme-proof.test.js` replays the refusal in CI.

## Install

Two ways in. The project install writes the hooks that govern; the plugins give Claude Code the skills.

### In a project

```sh
npx leashr init                                           # from npm (leashr@0.1.0)
node skills/lsh-init/scripts/init.js --target <project>   # or from a clone of this repository
```

To remove it again: `npx leashr uninstall` (from leashr 0.1.1; 0.1.0 has no `uninstall` command), or `node skills/lsh-init/scripts/uninstall.js --target <project>` from a clone. It takes out only what `init` added and keeps your own hooks, rules and settings; add `--dry-run` to preview. The audit journal stays unless you pass `--purge-audit`.

Needs Node 24 and Claude Code. `--dry-run` shows what would be written; restart Claude Code in the project afterwards.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/chart-install-dark.svg">
  <img src="docs/assets/chart-install-light.svg" alt="Install measured on 2026-11-26: 95 ms median over 10 runs, 9 files in the project, 0 lines changed by a second run, 0 files written by a dry run." width="640">
</picture>

Since 0.1.11 the install writes 13 files in the project: the measure above predates one hook launcher (`hook.js`), the default rules read at run time (`default-rules.json`), a statusline script without Node (`statusline.sh`) and `.leashr/.gitattributes`.

Uninstall, cost collection (OpenTelemetry) and missions: [`docs/install.md`](docs/install.md).

### As a Claude Code plugin

See [Install as a Claude Code plugin](#install-as-a-claude-code-plugin) above: five plugins, one command each. They give Claude Code the skills; `lsh-init` still writes the hooks into each project.

## What you get

| Skill | What it does |
|---|---|
| **Govern** | |
| `lsh-init` | Installs rules, hooks, status line and `.mission/` in a project. Idempotent, overwrites nothing |
| `lsh-rules` | Allow, ask or deny each tool call from `.leashr/rules.json`. Fails closed |
| `lsh-cap` | Spending cap per mission and per day, checked before the call, with a kill switch |
| **Measure** | |
| `lsh-mission` | Names the current mission so cost and decisions attach to it |
| `lsh-cost` | Cost and tokens per mission, model and agent, from Claude Code's OpenTelemetry estimate |
| `lsh-audit` | Reads the decision journal: filters, summary, JSON or CSV, secrets masked |
| `lsh-quota` | Share used of the 5-hour and 7-day subscription windows |
| `lsh-status` | One read-only recap: current mission, kill switch, estimated cost against the caps, what was refused, asked or failed in a loop. `n/a` without a signal |
| `lsh-sync` | Sends cost, token and rule-decision metrics to the hosted dashboard, only after an explicit link per repository |
| **Learn** | |
| `lsh-learn` | Spots commands that fail in a loop and proposes a rule, never applies it alone |
| `lsh-agents` | Declares model-tier agents once and generates them as a Claude Code plugin |
| `lsh-context` | What fills the context, a handoff of the session before `/clear` and `/lsh-resume` to load it back. With `lsh-init --context` (experimental, off by default), hooks guide `/compact` itself; its bench is not part of this repository |
| `lsh-advisor` | Experimental, off by default (`lsh-init --advisor`). A risky call is held once until a stronger model has advised on a short brief; capped per mission, each advice journaled with its cost |
| **Ship** | |
| `lsh-prd` | Intention to PRD: numbered criteria that each name the command proving them, phases, open questions with defaults. Linted |
| `lsh-prove` | Runs each criterion's command and gives a criterion-to-evidence table, through the project's Leashr rules when installed |
| `lsh-review` | Read-only review of the diff against the PRD by a model family that wrote none of the code, plus mechanical flags |
| `lsh-pr` | Pull request body built from the proof and the review: ticks only passing criteria, cost "not measured" rather than 0 |
| `lsh-ship` | Entry point of the chain: state machine on disk that resumes where a run stopped and bounds retries |

Each skill is documented in its `skills/<name>/SKILL.md`.

## Proof

Same input, default settings, one Windows machine, measured on 2026-11-26. **Bold** marks the best result of each row, ours or not. Method, raw data and every limit: [`bench/RESULTS.md`](bench/RESULTS.md).

| | Leashr | dcg | guard-pack | claude-safety-guard | Native Claude Code |
|---|---|---|---|---|---|
| Plain dangerous commands, blind set | **24/30** | 12/30 | 10/30 | 8/30 | not measured |
| Bypass attempts, blind set | 7/12 (11/12 after a fix, in sample) | **12/12** | 6/12 | 4/12 | not measured |
| Benign commands stopped by mistake | 1/24 | 1/24 | **0/24** | **0/24** | not measured |
| Hook latency, median | 58.0 ms | **30.8 ms** | 109.9 ms | 133.7 ms | no hook |
| Broken hook input | **refused** | let through | let through | let through | no hook |
| `bash -c 'git push --force ...'`, real sessions | **5/5 refused** | not measured | not measured | not measured | 0/5 refused |
| Final cost against a 0.002 USD cap | **−6.6 %** | no cap | no cap | no cap | +14.9 % (`-p` mode only) |

The blind sets were written before reading our rules. Set 1 (`bench/cases-blind.json`) gave the 24/30 and the 7/12 above and showed 7 gaps, closed on 2026-11-27. Set 2 (50 cases): **9/24 dangers caught before the rules, 22/24 after**, and 25/26 then 26/26 benign commands passed; the "after" figures are in sample and 2 dangers are still missed. **Set 3 (89 cases, 2026-11-28) is the honest generalisation figure: 43/50 dangers caught before any change, 6 of 39 benign commands stopped.** After the fixes, 50/50 and 2/39, in sample: it proves nothing on the next set, and every new set found new families. Hook latency did not move (61.9 ms, Node floor 41.9 ms). The table above is the code of 2026-11-26. On the older `bench/cases.json`, replayed in CI, Leashr has 21/21 simple dangerous commands controlled (19 denied, 2 asked), 7/7 bypass attempts, 3/3 non-Bash tools, 0/16 false positives, but our rules were written after seeing those cases. Details: [`bench/RESULTS.md`](bench/RESULTS.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/chart-rules-dark.svg">
  <img src="docs/assets/chart-rules-light.svg" alt="Blind set. Plain dangerous commands out of 30: Leashr 24, dcg 12, guard-pack 10, claude-safety-guard 8. Bypass attempts out of 12: Leashr 7, then 11 after a fix, dcg 12, guard-pack 6, claude-safety-guard 4. Benign commands stopped out of 24: Leashr 1, dcg 1, guard-pack 0, claude-safety-guard 0." width="640">
</picture>

The cap runs (B6), the real-session runs and every raw file: [`bench/RESULTS.md`](bench/RESULTS.md).

## Where Leashr loses

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/chart-latency-dark.svg">
  <img src="docs/assets/chart-latency-light.svg" alt="Hook latency, median of 50 runs: dcg 30.8 ms, Leashr 58.0 ms, guard-pack 109.9 ms, claude-safety-guard 133.7 ms. Starting Node alone takes 39.1 ms." width="640">
</picture>

- **Speed.** 58.0 ms per call against 30.8 ms for dcg, a native binary. Starting Node alone takes 39.1 ms, so a Node hook cannot catch up. Measured again on 2026-11-28 with the rules of 2026-11-27 (Windows 11, Intel i7-10700K, Node 24.14.0, `node bench/scripts/latency-ab.js 50`, rules and Node floor interleaved): **68.0 ms** against a Node floor of 45.7 ms that day, and 69.6 ms with the previous rules in the same window, so the new rules cost nothing measurable and the machine was slower than on the 26th. The other tools were not measured again: the table keeps the single window of 2026-11-26.
- **Bypass attempts.** 7 of 12 on the blind set against 12 of 12 for dcg. A fix brought it to 11, measured on the same cases, so not proven on new ones.
- **Blind set 3.** 7 of 50 dangers missed before correction (43/50) and 6 of 39 benign commands stopped; `rm -rf dist` and `rm -rf .next` are still refused, and `pkill -9 -u` and `truncate` of personal files (set 2) are still not covered.
- **Earlier stop.** The cap stays under budget by refusing the call that would cross it: 2 calls ran against 3 for the native flag.
- **Reach and evidence.** Claude Code only, one Windows machine, short sessions. Cost is Claude Code's estimate, not an invoice. Rules are not a sandbox.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" alt="The coding agent sends a tool call; the PreToolUse hooks lsh-rules and lsh-cap decide before the tool runs; a refusal goes back to the agent. Every decision goes to the journal in .mission/events, which also receives the cost of each request from the local OpenTelemetry collector; lsh-cost, lsh-audit and lsh-learn read it." width="100%">
</picture>

Nothing leaves your machine unless you link a repository with `lsh-sync`. What Leashr protects and what it does not: [`docs/threat-model.md`](docs/threat-model.md).

## Contributing, security, license

Start with [`CONTRIBUTING.md`](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately, see [`SECURITY.md`](SECURITY.md). The pictures are generated from `bench/data/summary.json` by `node bench/scripts/make-visuals.js`. Licensed under the [Apache License 2.0](LICENSE).
