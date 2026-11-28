# Install, uninstall and cost collection

The short version is in the [README](../README.md#install). This page holds the details.

## Install in a project

```sh
node skills/lsh-init/scripts/init.js --target <project>   # from a clone of this repository
```

Needs Node 24 and Claude Code. Add `--dry-run` to see what would be written, then restart Claude Code in the project. `npx leashr init` does the same once the npm package `leashr` is published; it is not available before that. Everything `init` writes and every flag are in [`skills/lsh-init/SKILL.md`](../skills/lsh-init/SKILL.md).

## Uninstall

```sh
npx leashr uninstall [--target <your-project>] [--dry-run] [--purge-audit]   # after the npm release; default target: the current directory
node skills/lsh-init/scripts/uninstall.js --target <your-project> [--dry-run] [--purge-audit]   # from a clone
```

Both run the same script, with the same options and exit codes (0 done, 1 error, 3 CONFLICT). It takes out only what `init` added: your own hooks, rules, cap and settings stay, and a second run changes nothing. The audit journal in `.mission/events/` is kept unless you pass `--purge-audit`. If `.leashr/statusline-chain.json` is unreadable, or its saved statusLine runs another command than the chained one, the cap statusLine, `.leashr/bin/cap.js` with the `events.js` it needs, and the chain file are kept, and the chain file is reported as CONFLICT (exit code 3): fix the file and run it again.

## Cost and caps: OpenTelemetry

For cost and caps, also run the local collector and enable Claude Code's OpenTelemetry in your user settings; `lsh-init` prints the lines to add. Then start a mission:

```sh
node <your-project>/.leashr/bin/mission.js start <slug> --claude-local-settings
```

Details are in each `skills/lsh-*/SKILL.md`.

## Plugin

```sh
claude plugin marketplace add <path-to-the-clone>
claude plugin install leashr@leashr
```

The manifests are `.claude-plugin/marketplace.json` and `.claude-plugin/plugin.json`. `node --test scripts/plugin.test.js` checks them (`LSH_PLUGIN_LIVE=1` also installs the plugin into a throwaway Claude Code configuration and lists its skills). Tested with Claude Code 2.1.310 on Windows.
