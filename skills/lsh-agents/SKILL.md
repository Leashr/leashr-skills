---
name: lsh-agents
description: Declare named sub-agents per model tier and role (fast, standard, expert, review, your own) once per project and install them as lsh:fast, lsh:review and so on. Use when the user wants cheaper or better routed sub-agents, an independent reviewer on another model, or custom agents. Not for reviewing a diff (lsh-review) or cost reports (lsh-cost).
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

`install` declares the marketplace with an absolute path, so the default scope is `local` (`.claude/settings.local.json`, not shared): each developer runs `sync` then `install`. Do not commit a project-scope install. Editing `agents.json` and running `sync` takes effect at the next session start. Measurements and the one-session option: [references/install.md](references/install.md).

## Calling the agents from a skill or plugin

Use the Agent tool with `subagent_type: "lsh:standard"` (or `lsh:fast`, `lsh:expert`, `lsh:review`, `lsh:<custom>`), a `description` built from the run label, and a self-contained `prompt`: the agent does not see the conversation, so give files, criteria and the expected reply format. The agent cannot launch sub-agents; the caller orchestrates. To know what exists, run `node <skill dir>/scripts/agents.js list --json` (fields `name`, `project`, `label`, `tier`, `model`, `effort`, `tools`, `description`, `file`, `status`); if the agent is missing, fall back to the session's model instead of failing. Names `lsh:fast`, `lsh:standard`, `lsh:expert` and `lsh:review` are stable.

Run label: `label` is `<project> · <summary>`; replace `<summary>` with what this run does, in a few words, and pass it as the Agent tool `description` (`leashr · fix force-push regex`). Each agent also opens its final report with that line. Measurements and what a run label cannot do: [references/measured.md](references/measured.md).

## Measured (Claude Code 2.1.310, `claude -p`, plugin agents)

For the effects of the frontmatter, project hooks, OpenTelemetry names and governance by name: [references/measured.md](references/measured.md).

## Limits

- A `review` agent keeps `Bash`, so it is not strictly read-only: the default rules `deny-review-*` of `lsh-rules` are a second guard, not a barrier (a script called by name is allowed, and so is whatever it does). Two different models do not make a review good. All limits: [references/limits.md](references/limits.md).
