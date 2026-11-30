# Versions: `check.js` and the init warning

Detail of the version check shown in `SKILL.md`.

`node scripts/check.js --target <project root>` writes nothing. It prints the Claude Code version (`claude --version`), Node, and the state of each file of `.leashr/bin/`: `current`, `outdated` (a version Leashr shipped earlier: `init.js --update-runtime` replaces it), `modified` (kept; `--force` replaces it with a backup), `missing`. Exit 0 if every file is current, 3 otherwise, 1 if the target does not exist.

`init.js` ends with the same Claude Code line. Declared matrix in `scripts/compat.json`: Claude Code proved on 2.1.310 (minimum 2.1.310), Node proved on 24.14 (minimum 24). Any other Claude Code version, or one that cannot be detected, prints a WARNING that hooks, statusline and OpenTelemetry settings were not verified there; it never changes the exit code. Not proved: behaviour on a changed payload format, Node 20 and 22, any Claude Code version other than 2.1.310.

Maintainers: when a new Claude Code version is verified (payloads captured, live session), add it to `tested` in `compat.json`.
