# Remove: `uninstall.js`

Detail of the removal shown in `SKILL.md`.

`node scripts/uninstall.js --target <project root> [--dry-run] [--purge-audit]`. Project scope only; idempotent; `--dry-run` prints the actions and the `settings.json` diff. From the npm package: `npx leashr uninstall [--target <dir>]` (default: the current directory), same options and exit codes.

- `.claude/settings.json`: only the hook commands written by `init` are removed (the five governance hooks, plus the `--context` and `--advisor` ones; exact command match, so a hook of yours stays, even in the same group); the cap `statusLine` is replaced by the one saved in `.leashr/statusline-chain.json` (restored as it was when it came from the project settings, dropped when it came from user settings). A file left empty is deleted. `init` writes the file with 2-space indentation, so `init` then `uninstall` gives back the original byte for byte when it already had that format.
- `.leashr/statusline-chain.json` unreadable (not valid JSON): the original statusLine cannot be restored, so the cap `statusLine` stays in `.claude/settings.json` together with `.leashr/bin/cap.js` that it runs, `.leashr/bin/events.js` that `cap.js` requires (so the statusLine keeps working) and the chain file itself; the chain file is reported as CONFLICT (exit 3). Same outcome when the saved `statusLine` runs another command than the chained `command` (a statusLine that never ran is not written into the settings). Fix or delete the chain file by hand, then run `uninstall.js` again.
- `.leashr/bin/*.js` identical to a version Leashr shipped, `rules.json` identical to the defaults, `.gitignore` (`state/`), `statusline-chain.json`, `state/`: deleted. A modified runtime file is a CONFLICT (kept, exit 3); a changed `rules.json` is kept.
- `cap.json`, `kill.json`, `learn.json`, `advisor.json`: kept (your settings). `.mission/events/` (audit journal): kept, deleted with `--purge-audit`. Empty folders left behind are removed.
- Never touched: `.claude/settings.local.json`, user settings, the `--scope user` OTel keys.
