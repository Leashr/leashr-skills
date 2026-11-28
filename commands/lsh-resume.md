---
description: Load the latest handoff of the current mission into this session (written by /lsh-handoff before a /clear).
argument-hint: [handoff file]
---

From this session's working directory, without `--dir` (the project is the working directory, never the folder of the plugin), run `node "${CLAUDE_PLUGIN_ROOT}/skills/lsh-context/scripts/context.js" resume $ARGUMENTS` and treat its output as the state of the work to continue. If it says no handoff was loaded, tell the user why in one line and stop.
