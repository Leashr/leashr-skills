# How the installed hooks run

Detail of the hooks table in `SKILL.md`.

One `PreToolUse` group matches each call, so one Node process judges it: `hook.js` runs the rules (`evaluate.js`) and the cap (`cap.js guard`); any deny wins, a cap stop first. Both write one decision each to the day file of the journal (`.mission/events/YYYY-MM-DD.jsonl`), joined by `lsh-audit` on `tool_use_id`. Why reads fail open and the rest fail closed: `docs/threat-model.md`, section 6.

The hook commands hold no machine path, so the settings file can be committed (observed on Windows with Claude Code 2.1.310: `$CLAUDE_PROJECT_DIR` is expanded). Commit `.leashr/` (its `.gitignore` keeps the machine files out) with it. A clone without Node.js or without `.leashr/` is not blocked: the hooks exit 0 and `SessionStart` says in one line how to turn Leashr on. With both present, a missing or crashing hook script blocks every call but reads (`onFailure: "block"`).
