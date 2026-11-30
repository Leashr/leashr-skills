# Measured (Claude Code 2.1.310, `claude -p`, plugin agents)

Measurements behind `SKILL.md`, and the details of the run label.

| Question | Observed |
|---|---|
| Name | `plugin.json` plus `agents/<name>.md` is enough; the agent is `lsh:<name>`; the file name is the name when `name` is absent |
| Model and effort of the frontmatter | Applied to the sub-agent (`modelUsage`, `cost.request`, hook input `effort`) |
| Project hooks in a plugin sub-agent | Run (the plugin ignores `hooks` in its own frontmatter, not the project's `settings.json`); the hook input has `agent_id` and `agent_type: "lsh:<name>"`; the main session has neither; an exit 2 on `lsh:lawyer` blocked its tool |
| Name in OpenTelemetry | `agent.name` is `custom` unless `OTEL_LOG_TOOL_DETAILS=1`; then `lsh:<name>`. Set it before relying on cost per agent name |
| Governance by name | A rule with `agent: "lsh:review"` refused the reviewer's `echo x > f.txt`, `git add` and (with `Write` added to its file by hand) `Write`, in `claude -p` and in an interactive session; `lsh:standard` created its files. An `agent_usd` cap on `lsh:fast` refused its tool call (`cap-agent`) while `lsh:standard` and the main session went on |
| Effort of `fast` | Inherited from the calling session (`--effort low` gives `low`, `--effort high` gives `high`) |

## Run label, measured

Measured on 2.1.310: the `description` is what the agents panel shows (`lsh:review(leashr · ...)`, `Agent "leashr · ..." finished`), and it is in the stream-json `task_started` event and the sub-agent's `.meta.json`. Not controllable: a sub-agent has no title of its own besides this `description` (the Agent tool has no name parameter; its parameters are `description`, `prompt`, `subagent_type`, `model`, `effort`, `isolation`, `run_in_background`), the frontmatter `name` is the agent type (`lsh:standard`) and its `description` is the text of the agent picker. The main conversation can be named with `claude -n "leashr · p2 governance"` (stream-json `session_title_changed`, transcript `custom-title`). The Agent tool also takes `effort`, which overrides the tier for one run.
