---
description: Write a handoff of this session to .mission/handoffs/ (requests, dead ends, refusals, proofs, files, decisions quoted from the transcript), then /clear and /lsh-resume.
argument-hint: [note]
---

Use the `lsh-context` skill, section "Handoff", with the script `${CLAUDE_PLUGIN_ROOT}/skills/lsh-context/scripts/context.js`. Run it from this session's working directory and do not pass `--dir`: the project is the working directory, never the folder of the plugin or of the script.

Note from the user, passed as `--note` when it is not empty: $ARGUMENTS
