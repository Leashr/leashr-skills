# Limits

All limits of the agents, the first two summarised in `SKILL.md`.

- Plugin agents have the lowest priority and ignore `hooks`, `mcpServers` and `permissionMode` in their frontmatter; a project agent with the same name would shadow them.
- A `review` agent keeps `Bash` to run `git diff` and tests, so it is not strictly read-only: the default rules `deny-review-not-allowed` (an allow list of reads and known checks, everything else denied), `deny-review-writes` and `deny-review-write-tools` (also MCP tools that write) of `lsh-rules` (on the name `lsh:review`) are a second guard, not a barrier: a script called by name (`node fix.js`, `npm run format`, `make`, a test that writes) is allowed, and so is whatever it does. A sub-agent call without `agent_type` gets the same rules (journal field `agent_unknown`). Per-agent caps are `agent_usd` in `lsh-cap` and need the `lsh-cost` collector.
- Two different models do not make a review good; `review-check` only checks that they differ.
- Only Claude Code is verified. Other tools: see the compatibility note in a private note, not published. Without this plugin, `show <name>` prints the role text and model to paste by hand, and every other `lsh-*` skill keeps working. What is lost: the `lsh:` name in the cost and audit views, and per-agent caps and rules.
