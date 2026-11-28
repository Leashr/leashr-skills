---
name: lsh-agents
description: Declare model-tier and role agents once in the project (fast, standard, expert, review, plus your own such as a lawyer or a debugger) and get them as a Claude Code plugin whose agents are called lsh:fast, lsh:standard, lsh:review and so on, each on its own model and effort. Use when the user wants cheaper or better routed sub-agents, an independent reviewer on another model, custom named agents per project, or wants another skill to call these agents.
compatibility: Requires Node.js (tested on 24.14). Plugin loading, model and effort, hook identity tested end to end with Claude Code 2.1.310 only; no other agent tool is verified.
---

# lsh-agents

Agents are declared in `.leashr/agents.json` (versioned with the code). `scripts/agents.js sync` turns them into a Claude Code plugin named `lsh`, so every agent is called `lsh:<name>`. This skill holds identity only (name, tier, model, effort, tools, role text). Rules per agent belong in `lsh-rules` and caps in `lsh-cap`; their hooks do not read `agents.json`, so a broken file never weakens a deny or a cap.

## Declare

```json
{
  "version": 1,
  "agents": {
    "fast": { "tier": "fast" },
    "standard": { "tier": "standard" },
    "expert": { "tier": "expert" },
    "review": { "tier": "review" },
    "lawyer": { "tier": "expert", "description": "Reviews a contract clause and lists legal risks.",
                "instructions": "@docs/agents/lawyer.md", "tools": ["Read", "Grep", "Glob"] }
  },
  "missions": { "billing-fix": { "review": { "model": "claude-sonnet-5-5" } } },
  "project": "leashr"
}
```

- `project` (optional, one line, at most 60 characters): the project name used in run labels (see below). Without it, `list` uses the repository's top folder name (the same for every worktree), else the folder name, and the agent files say `<project>`, so they do not depend on where a developer cloned.

- Name: `^[a-z][a-z0-9-]{0,39}$` (no `:`, `.`, capitals or spaces). Fields: `tier` (required), `description`, `model`, `effort`, `instructions` (text, or `@relative/path` to a project file), `tools`. Anything else is an error, as in `rules.json`.
- Tier defaults (`scripts/default-agents.json`): `fast` = `claude-haiku-5-5`, no effort of its own (it inherits the effort of the session that calls it: measured `low` under `claude --effort low`, `high` under `--effort high`; set `"effort"` on the agent to pin one); `standard` = `claude-sonnet-5-5`, `medium`; `expert` = `claude-opus-5-5`, `high`; `review` = `claude-opus-5-5`, `medium`, tools `Read, Grep, Glob, Bash`. Full model IDs only, never `haiku`, `sonnet` or `opus`. `effort` is `low|medium|high|xhigh|max`.
- No agent gets the Agent tool (`disallowedTools: Agent`); a `review` agent cannot list `Edit`, `Write` or `NotebookEdit`.
- `missions.<slug>.<agent>` overrides `model` and `effort` for one mission. It is applied only by `sync --mission <slug>` (or `--mission current`, read from `.mission/current.json` of `lsh-mission`). Without the option nothing is overridden, so the committed files do not depend on which mission is running.

## Commands

`node scripts/agents.js <command> [--dir <project>] [--json]`

| Command | Does |
|---|---|
| `check` | Validates `agents.json`. Exit 1 naming the agent and the problem. |
| `list` | Name, tier, model, effort and file status of each agent. `--json` is the contract for other skills. |
| `show <name>` | Prints the file `sync` would write. |
| `sync [--mission <slug>] [--dry-run] [--prune] [--force]` | Writes `.leashr/marketplace/` (marketplace `lsh-local`, plugin `lsh`, one `agents/<name>.md` per agent). Idempotent. An invalid config writes nothing. |
| `install [--scope local\|project\|user] [--dry-run]` | `claude plugin marketplace add` then `claude plugin install lsh@lsh-local`. Default scope `local`. Refuses if another plugin named `lsh` is installed. |
| `review-check [--mission <slug>] [--strict]` | Compares the model of `lsh:review` requests with every other request of the mission (OpenTelemetry events). Same model prints `review.same_model` (exit 3 with `--strict`). |

Generated agent files carry `<!-- lsh-agents:generated sha256=... -->`. A hand-edited generated file is `DRIFT` (exit 3, kept; `--force` overwrites it and keeps `.user-backup`). A file without the marker is `CONFLICT` and is never overwritten. `--prune` removes only generated files whose agent left `agents.json`. `sync` appends an `agents.sync` event (names, tiers, models, never instructions) to today's journal file `.mission/events/YYYY-MM-DD.jsonl`.

## Activate

`install` declares the marketplace with an absolute path, so the default scope is `local` (`.claude/settings.local.json`, not shared): each developer runs `sync` (or just clones) then `install`. Measured with `--scope project`: `.claude/settings.json` gets `extraKnownMarketplaces` with the absolute path and `enabledPlugins`, and the plugin loads with `--setting-sources project` alone; but a copy of the project at another path still loads the agents of the original folder (its new agent was missing), and on another machine the path does not exist. Do not commit a project-scope install. Editing `agents.json` and running `sync` takes effect at the next session start (the marketplace is read from its folder, no `plugin update`). For one session without installing: `claude --plugin-dir .leashr/marketplace/plugins/lsh`. Declaring `extraKnownMarketplaces` and `enabledPlugins` by hand in `.claude/settings.json` did not load the plugin in `claude -p` (not installed).

## Calling the agents from a skill or plugin

Use the Agent tool with `subagent_type: "lsh:standard"` (or `lsh:fast`, `lsh:expert`, `lsh:review`, `lsh:<custom>`), a `description` built from the run label, and a self-contained `prompt`: the agent does not see the conversation, so give files, criteria and the expected reply format. The agent cannot launch sub-agents; the caller orchestrates. To know what exists, run `node <skill dir>/scripts/agents.js list --json` (fields `name`, `project`, `label`, `tier`, `model`, `effort`, `tools`, `description`, `file`, `status`); if the agent is missing, fall back to the session's model instead of failing. Names `lsh:fast`, `lsh:standard`, `lsh:expert` and `lsh:review` are stable. Switching `lsh-review-pr`, `lsh-build` and `lsh-cadence` to these agents is a later phase.

Run label: `label` is `<project> · <summary>`; replace `<summary>` with what this run does, in a few words, and pass it as the Agent tool `description` (`leashr · fix force-push regex`). Each agent also opens its final report with that line. Measured on 2.1.310: the `description` is what the agents panel shows (`lsh:review(leashr · ...)`, `Agent "leashr · ..." finished`), and it is in the stream-json `task_started` event and the sub-agent's `.meta.json`. Not controllable: a sub-agent has no title of its own besides this `description` (the Agent tool has no name parameter; its parameters are `description`, `prompt`, `subagent_type`, `model`, `effort`, `isolation`, `run_in_background`), the frontmatter `name` is the agent type (`lsh:standard`) and its `description` is the text of the agent picker. The main conversation can be named with `claude -n "leashr · p2 governance"` (stream-json `session_title_changed`, transcript `custom-title`). The Agent tool also takes `effort`, which overrides the tier for one run.

## Measured (Claude Code 2.1.310, `claude -p`, plugin agents)

| Question | Observed |
|---|---|
| Name | `plugin.json` plus `agents/<name>.md` is enough; the agent is `lsh:<name>`; the file name is the name when `name` is absent |
| Model and effort of the frontmatter | Applied to the sub-agent (`modelUsage`, `cost.request`, hook input `effort`) |
| Project hooks in a plugin sub-agent | Run (the plugin ignores `hooks` in its own frontmatter, not the project's `settings.json`); the hook input has `agent_id` and `agent_type: "lsh:<name>"`; the main session has neither; an exit 2 on `lsh:lawyer` blocked its tool |
| Name in OpenTelemetry | `agent.name` is `custom` unless `OTEL_LOG_TOOL_DETAILS=1`; then `lsh:<name>`. Set it before relying on cost per agent name |
| Governance by name | A rule with `agent: "lsh:review"` refused the reviewer's `echo x > f.txt`, `git add` and (with `Write` added to its file by hand) `Write`, in `claude -p` and in an interactive session; `lsh:standard` created its files. An `agent_usd` cap on `lsh:fast` refused its tool call (`cap-agent`) while `lsh:standard` and the main session went on |
| Effort of `fast` | Inherited from the calling session (`--effort low` gives `low`, `--effort high` gives `high`) |

## Limits

- Plugin agents have the lowest priority and ignore `hooks`, `mcpServers` and `permissionMode` in their frontmatter; a project agent with the same name would shadow them.
- A `review` agent keeps `Bash` to run `git diff` and tests, so it is not strictly read-only: the default rules `deny-review-not-allowed` (an allow list of reads and known checks, everything else denied), `deny-review-writes` and `deny-review-write-tools` (also MCP tools that write) of `lsh-rules` (on the name `lsh:review`) are a second guard, not a barrier: a script called by name (`node fix.js`, `npm run format`, `make`, a test that writes) is allowed, and so is whatever it does. A sub-agent call without `agent_type` gets the same rules (journal field `agent_unknown`). Per-agent caps are `agent_usd` in `lsh-cap` and need the `lsh-cost` collector.
- Two different models do not make a review good; `review-check` only checks that they differ.
- Only Claude Code is verified. Other tools: see the compatibility note in a private note, not published. Without this plugin, `show <name>` prints the role text and model to paste by hand, and every other `lsh-*` skill keeps working. What is lost: the `lsh:` name in the cost and audit views, and per-agent caps and rules.
