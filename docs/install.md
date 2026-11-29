# Install, uninstall and cost collection

The short version is in the [README](../README.md#install). This page holds the details.

## Install in a project

```sh
node skills/lsh-init/scripts/init.js --target <project>   # from a clone of this repository
```

Needs Node 24 and Claude Code. Add `--dry-run` to see what would be written, then restart Claude Code in the project. `npx leashr init` does the same from the npm package `leashr`. Everything `init` writes and every flag are in [`skills/lsh-init/SKILL.md`](../skills/lsh-init/SKILL.md).

## Uninstall

```sh
npx leashr uninstall [--target <your-project>] [--dry-run] [--purge-audit]   # from leashr 0.1.1 (not in 0.1.0); default target: the current directory
node skills/lsh-init/scripts/uninstall.js --target <your-project> [--dry-run] [--purge-audit]   # from a clone
```

Both run the same script, with the same options and exit codes (0 done, 1 error, 3 CONFLICT). It takes out only what `init` added: your own hooks, rules, cap and settings stay, and a second run changes nothing. The audit journal in `.mission/events/` is kept unless you pass `--purge-audit`. If `.leashr/statusline-chain.json` is unreadable, or its saved statusLine runs another command than the chained one, the cap statusLine, `.leashr/bin/cap.js` with the `events.js` it needs, and the chain file are kept, and the chain file is reported as CONFLICT (exit code 3): fix the file and run it again.

## Cost and caps: OpenTelemetry

For cost and caps, also run the local collector and enable Claude Code's OpenTelemetry in your user settings; `lsh-init` prints the lines to add. Then start a mission:

```sh
node <your-project>/.leashr/bin/mission.js start <slug> --claude-local-settings
```

Details are in each `skills/lsh-*/SKILL.md`.

## Plugins

The repository is a Claude Code marketplace named `leashr` with five plugins. Add it once, then install what you need:

```sh
claude plugin marketplace add Leashr/leashr-skills     # or the path of a clone
claude plugin install leashr-guard@leashr
```

Each skill is in exactly one of the four bundles; `leashr` holds all eighteen. A bundle that needs another says so in its description and Claude Code installs the other with it.

| Skill | Bundle | Why there |
|---|---|---|
| `lsh-init` | `leashr-guard` | Writes the hooks and copies the runtime of `lsh-rules`, `lsh-mission`, `lsh-cap`, `lsh-learn` and `lsh-audit` into the project |
| `lsh-rules` | `leashr-guard` | Rules applied before each tool call |
| `lsh-cap` | `leashr-guard` | Caps and kill switch; same journal as `lsh-mission` |
| `lsh-mission` | `leashr-guard` | Attributes events to a mission |
| `lsh-audit` | `leashr-guard` | Reads the journal the guard writes |
| `lsh-status` | `leashr-guard` | Recap of mission, kill switch, caps and refusals |
| `lsh-learn` | `leashr-guard` | Its runtime is copied by `lsh-init` and its hook is declared by default |
| `lsh-cost` | `leashr-cost` | The cost collector; the caps of `leashr-guard` read what it writes |
| `lsh-quota` | `leashr-cost` | Subscription windows, standalone |
| `lsh-sync` | `leashr-cost` | Opt-in push of metrics to the hosted dashboard, off until `link` |
| `lsh-prd` `lsh-ship` `lsh-prove` `lsh-review` `lsh-pr` | `leashr-ship` | The delivery chain: `lsh-ship` runs the four others, which call each other |
| `lsh-context` `lsh-advisor` | `leashr-learn` | Opt-in hooks written by `lsh-init --context` and `--advisor` |
| `lsh-agents` | `leashr-learn` | Named model-tier agents and their caps |

| Plugin | Needs | Loads |
|---|---|---|
| `leashr-cost` | nothing | 3 skills |
| `leashr-guard` | `leashr-cost` | 7 skills, plus the 3 of `leashr-cost` |
| `leashr-ship` | nothing | 5 skills |
| `leashr-learn` | `leashr-guard` (and so `leashr-cost`) | 3 skills and the commands `/lsh-handoff`, `/lsh-resume`, plus the 10 of its dependencies |
| `leashr` | nothing | 18 skills and the two commands |

Install `leashr` or the bundles, not both: the same skills would load twice, under two prefixes. To go from one to the other, uninstall first (`claude plugin uninstall leashr@leashr`). Skills are named `/<plugin>:<skill>`: `leashr@leashr` keeps `/leashr:lsh-init` as in 0.1.0.

How it is built: there is no `plugin.json`. Every plugin is an entry of `.claude-plugin/marketplace.json` whose `source` is the repository itself and whose `skills` lists the skill folders it loads, so no skill is copied. The two commands live in `plugin-commands/` and are listed by `leashr` and `leashr-learn` only. `node scripts/validate-skills.js` and `node --test scripts/plugin.test.js` check the matrix (`LSH_PLUGIN_LIVE=1` also installs each plugin alone into a throwaway Claude Code configuration and lists what a session loads). The npm package carries the skills, not the plugin manifests. Tested with Claude Code 2.1.310 on Windows.
