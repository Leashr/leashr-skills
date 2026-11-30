# Statusline

Detail of the statusline handling shown in `SKILL.md`.

The cap needs its statusline to see the cost of interactive sessions. An existing statusline is never replaced silently:

- in `.claude/settings.json`, or in the user settings (`--user-settings`, default `$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`, only read): CONFLICT, the statusline is left as it is. Re-run with `--chain-statusline` to keep it: its command is saved in `.leashr/statusline-chain.json`, run first with the same input (through `$SHELL`), and the cap line is printed on the line below (observed on 2.1.310: both lines shown). A statusline chained from user settings is personal: do not commit that file. User settings that are not valid JSON are a CONFLICT too (an existing statusline cannot be ruled out).
- in `.claude/settings.local.json`: it overrides the project one, CONFLICT even with `--chain-statusline` (remove it or chain it by hand).

Without the cap statusline, interactive sessions with a cap set depend on the OpenTelemetry collector, or fail closed.
