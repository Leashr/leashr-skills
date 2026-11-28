---
name: lsh-learn
description: Spot agent tool calls that fail in a loop (the same command or file failing again and again) and calls the agent keeps retrying after a Leashr refusal, then propose a lsh-rules rule, a fix to look for, or an instruction for AGENTS.md - never applied automatically. Thresholds are explicit and configurable. Use when the user asks why the agent is stuck, which commands keep failing, wants rules learned from past sessions, or wants to stop an agent retrying the same broken command.
compatibility: Requires Node.js (tested on 24.14). The PostToolUseFailure hook is a Claude Code event, observed on Claude Code 2.1.310.
---

# lsh-learn

## Record (hook)

`lsh-init` declares a `PostToolUseFailure` hook (`matcher: "*"`): `node .leashr/bin/learn.js record`. Claude Code calls it when a tool call fails; observed on 2.1.310 for a Bash command that exits non-zero, with `error: "Exit code 3"`, `is_interrupt`, `duration_ms` and `tool_use_id` (`PostToolUse` is not called for those). It appends one `tool.failed` event to today's journal file (`.mission/events/YYYY-MM-DD.jsonl`): `session`, `agent_id`, `tool_use_id`, `tool`, `target` (command or path, secrets masked), `error` (masked, 300 characters), `exit_code`, `interrupted`, `tool_duration_ms`.

It only observes: bad input or a write error exits 0 without blocking the agent. Successful calls are not recorded.

## Analyse

`node scripts/learn.js analyze [--dir <project>] [--min-failures 3] [--window-minutes 30] [--scope session|all] [--decision ask|deny] [--no-denials] [--since <iso>] [--with-fixes [--transcripts <dir>]] [--json]`

A **loop** is at least `min_failures` failures of the same call (same tool, same target once whitespace is collapsed) inside any window of `window_minutes`, in one session (`scope: session`) or across sessions (`scope: all`). Interrupted calls do not count. Nothing else is inferred: no fuzzy grouping, no scoring.

For each loop the output gives the count, period, sessions, agents, exit codes, the last error, and:

1. **Fix first**: the call fails the same way each time; the cause (missing script, dependency, wrong path, config) is in the last error.
2. **A rule proposal** for `.leashr/rules.json` (Bash: `command`; file tools: `path`): the call is escaped and anchored, whitespace becomes `\s+`, a masked secret becomes `\S+`. Default decision `ask`. The script checks the pattern matches the observed call and warns otherwise. Tools without a command or path get no rule.

**Retried refusals** (`guard.denied` by a rule, same call, same thresholds) get an instruction to add to `AGENTS.md` or `CLAUDE.md` instead: the rule already blocks it, the agent should stop retrying.

**What worked instead** (`--with-fixes [--transcripts <dir>]`): for each failing shell loop, the session's transcript (default: Claude Code's projects folder of `--dir`) is read for the first successful shell command after the last failure, skipping read-only ones (`ls`, `cat`, `grep`, `git status`...). It becomes a proposed instruction: "`npm run typecheck` fails here (exit 2); `npx tsc -p tsconfig.app.json --noEmit` succeeded right after: check that it does the same job, then use it instead." It is a candidate, not a proof that the second command replaces the first. Off by default; nothing is written. The effect on repeated failures is not measured yet.

A loop also feeds `lsh-advisor` (rule `failures`): with `lsh-init --advisor`, the next shell or edit call of that session is held once for a stronger model's opinion.

## Validation stays human

`learn.js` never writes `.leashr/rules.json`, the journal or any other file; there is no apply option. To adopt a proposal: copy it into the rules file, then `rules.js check` and `rules.js test` (`lsh-rules`). The default rules ask a human before the agent edits `.leashr/`.

## Thresholds

Defaults: `min_failures` 3, `window_minutes` 30, `scope` `session`, `decision` `ask`, `include_denials` true. Override in `.leashr/learn.json` (`{"version": 1, ...}`, unknown keys are an error) or with the flags above (flags win). The values used are printed at the top of every analysis.

## Limits

- Only failures that reach `PostToolUseFailure` are seen; a command that prints an error but exits 0 is a success for the agent.
- Without recorded successes, a loop that ended in a success is still reported; check the period.
- Other agents: Cursor documents `postToolUseFailure`, Codex and Antigravity only a post-tool hook (not tested); the analysis works on any journal with `tool.failed` events.
