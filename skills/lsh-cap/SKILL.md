---
name: lsh-cap
description: Set and enforce a spending cap per mission and per day, refuse calls before more is spent, and stop everything with a kill switch. Use when the user wants to cap, limit or set a budget for agent spend, see how much of a cap is left, stop a runaway agent, or learn why the cap blocked a call. Not for the subscription quota (lsh-quota) or a cost report (lsh-cost).
compatibility: Requires Node.js (tested on 24.14). Spend signals (statusline, OpenTelemetry) are Claude Code features, tested with Claude Code 2.1.310. Refusals of the hooks (kill switch, cap reached) tested end to end with Claude Code 2.1.310, Codex 0.171.0, Cursor CLI 2026.11.19 and Antigravity 1.5.14.
---

# lsh-cap

`lsh-init` installs it: `.leashr/bin/cap.js`, the `PreToolUse` hook `hook.js` (runs `cap.js guard` with the rules in one process, `timeout: 10`, `onFailure: "block"` except on read-only tools), a `UserPromptSubmit` hook (`cap.js prompt`: only a reached cap or the kill switch refuse a prompt, a failure warns) and the statusline (`statusline.sh`, `refreshInterval: 2`: it starts `cap.js statusline` only when the cost, the cap or the kill switch changed, and otherwise rewrites `.leashr/state/sessions/<session>.line`, whose time is the heartbeat the cap reads). No cap amount is set for you.

## Commands

`node scripts/cap.js <command> [--dir <project>]` (or `.leashr/bin/cap.js` in an initialised project):

- `set [--mission <usd|off>] [--day <usd|off>] [--agent <name>=<usd|off>]... [--warn <ratio>]`: writes `.leashr/cap.json`, emits `cap.set`.
- `status [--json]`: spend against each cap (and each agent cap), signals (collector heartbeat age, sessions seen by each signal), spend per session. Exit 3 when a cap is reached or the kill switch is on.
- `kill [--reason <text>]`: kill switch on (`.leashr/kill.json`), emits `cap.kill_on`; the free-text reason goes through the secret masking before it is written to `kill.json`, the journal and the output. Every tool call and every new prompt is refused until `resume` (emits `cap.kill_off`).

The default rules of `lsh-rules` ask a human before the agent runs `cap.js set` or `resume`, or edits anything under `.leashr/` or `.mission/`. The agent may still turn the kill switch on. Another default rule (`ask-leashr-shell-write`) asks a human before a Bash command writes, deletes or moves anything under `.leashr/` or `.mission/` (kill switch, cap, state, journal). It is a guard rail: a script called by name or a path built at run time is not seen, so it does not make the cap tamper-proof.

## `.leashr/cap.json`

```json
{ "version": 1, "mission_usd": 2, "day_usd": 10, "warn_ratio": 0.8, "stale_seconds": 15, "otel_wait_ms": 6000 }
```

`mission_usd` and `day_usd` are positive USD amounts or `null`. `agent_usd` (optional, `{ "lsh:expert": 2 }`) caps one sub-agent name: a positive amount per name (`lsh:<name>`, or a built-in type such as `general-purpose`; not `main` nor `custom`); remove the key to lift it. `stale_seconds` is how old a cost signal may be before a call is refused as `state_stale` (default 15); it must be greater than 0 and at most 300, because a longer limit would let a dead signal pass as live for more than 5 minutes. A value above 300 is a `config_error` that says so (`"stale_seconds" must be greater than 0 and at most 300 (got 600)`). `otel_wait_ms` is an integer from 0 to 8000. Any other key, a bad value or invalid JSON blocks every call (`config_error`): a typo must not lift a cap.

## Where the spend comes from

Two client-side estimates at list price (not an invoice): the statusline `cost.total_cost_usd` (interactive sessions) and the OpenTelemetry `cost.request` received by the `lsh-cost` collector (also `claude -p`). Per session the larger of the two counts; mission spend sums the sessions bound to the mission, day spend is everything today in the project. Table of signals, liveness, agent spend: [references/spend-signals.md](references/spend-signals.md).

## Decision order and audit

Every decision appends one event to today's journal `.mission/events/YYYY-MM-DD.jsonl` (`source: "lsh-cap"`; the prompt text is never written). In order:

1. Kill switch on: deny, rule `kill_switch`.
2. No cap set: defer, rule `no_cap`.
3. A cap reached (spent >= cap): deny, rule `cap-mission`, `cap-day` or `cap-agent`.
4. A session state file unreadable: deny, `state_unreadable`.
5. Tool call with no live signal (a mission or day cap set): deny, `state_stale` or `signal_missing`.
6. Estimate: the requests of the session not yet received plus the next one would reach the cap: deny, `cap.reached` with `projected_usd`.
7. Spent >= `warn_ratio` of a cap: defer with a `systemMessage`.
8. Otherwise defer, rule `under_cap`.

A deny is exit 2 with the reason on stderr (the form each agent enforces is in [references/other-agents.md](references/other-agents.md)); a mission or day cap reached on a tool call of the main session also stops the session (exit 0 with `continue: false`, not exit 2), so the model's answer to the refusal costs nothing. Invalid input, a stdin timeout, an audit trail that cannot be written or a crash also deny. Event fields, the estimate and the forms of refusal: [references/decision-order.md](references/decision-order.md).

## Limits (measured on the prototype, see a private note, not published)

- The check runs before each tool call and prompt: the text already being written, the refused call and background requests still cost (+16 % over a $0.03 cap in the prototype, 2 to 4 requests).
- `claude -p` has no statusline: without the collector every call is refused (`signal_missing`).
- A Bash command can still reach `.leashr/` through a script called by name or a computed path: a guard rail, not a sandbox.
- The chained statusline is a command run through the shell: only the user edits it, never accept a change made by the agent.

Lag, journal layout, locks and the other limits: [references/limits.md](references/limits.md).

## Other agents

Only Claude Code exposes a dollar estimate locally. The hooks still run in Codex, Cursor and Antigravity: the kill switch and a cap already reached are enforced there, but their own sessions have no cost signal, so with a mission or day cap set their tool calls fail closed (`signal_missing`). Measured table: [references/other-agents.md](references/other-agents.md).
