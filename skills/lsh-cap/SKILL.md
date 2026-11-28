---
name: lsh-cap
description: Enforce a spending cap per mission and per day on coding agents, refuse tool calls and prompts before more is spent, and stop everything with a kill switch. Spend comes from the same Claude Code cost estimate as lsh-cost (statusline and OpenTelemetry), never from a price table; a missing or stale signal blocks (fail closed). Use when the user wants to cap or limit agent spend, set a budget for a mission or a day, see how much of a cap is left, stop a runaway agent, or understand why a call was blocked by the cap.
compatibility: Requires Node.js (tested on 24.14). Spend signals (statusline, OpenTelemetry) are Claude Code features, tested with Claude Code 2.1.310. Refusals of the hooks (kill switch, cap reached) tested end to end with Claude Code 2.1.310, Codex 0.171.0, Cursor CLI 2026.11.19 and Antigravity 1.5.14.
---

# lsh-cap

`lsh-init` installs it: `.leashr/bin/cap.js`, a `PreToolUse` hook (`cap.js guard`, `timeout: 10`, `onFailure: "block"`), a `UserPromptSubmit` hook (`cap.js prompt`) and the statusline (`cap.js statusline`, `refreshInterval: 2`). No cap amount is set for you.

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

Both signals are Claude Code's own client-side estimate at list price (not an invoice):

| Signal | Sessions | Liveness |
|---|---|---|
| Statusline `cost.total_cost_usd`, written by `cap.js statusline` to `.leashr/state/sessions/<session>.json` | interactive | the state file is refreshed every 2 s |
| OpenTelemetry `cost.request` in the journal (`.mission/events/<day>.jsonl`), written by the `lsh-cost` collector | interactive and `claude -p` | collector heartbeat `.leashr/state/collector.json` (every 2 s) and at least one request of this session received |

- Per session, the larger of the two counts (same estimate, the fresher is larger).
- Mission spend: sum over every session of the mission, so `/clear` (new session id, statusline cost back to 0) does not reset it. A request is in the mission its session is bound to (`lsh-mission`: the first `mission.session` link, else the request attribute), exactly as in `lsh-cost`; the statusline and the hooks use the same binding, so a mission change does not move a running session to another mission's cap (a session keeps the cap of the mission it was bound to, even after that mission ended).
- Day spend: everything spent today in this project, local time of the machine, all missions.
- Subagents run in the same session: their cost is in the session total and in OpenTelemetry (`agent_id`), and the hook runs inside them.
- Agent spend (`agent_usd`): the OpenTelemetry `cost.request` of that agent name in the current mission (all its runs, all sessions, earlier days included), or today when no mission is current. The statusline has no detail per agent, so a capped agent needs the `lsh-cost` collector: without a fresh heartbeat its calls are refused (`signal_missing`, `state_stale`), and its first call waits up to `otel_wait_ms` for its own first cost (matched by `agent_id`). The name is in OpenTelemetry only with `OTEL_LOG_TOOL_DETAILS=1`; requests whose name is masked (`custom`) are counted against every agent cap, so a cap over-counts rather than under-counts, and the refusal says so. The hook knows the agent from `agent_type` in its input; the main session and agents without a cap are decided as before.
- The mission cap needs a current mission; without one only the day cap applies. This is a product choice to confirm (alternative: refuse tool calls when a mission cap is set and no mission is current), kept as is for now. `status` says so.

## Decision order and audit

Every decision appends one event to today's journal file `.mission/events/YYYY-MM-DD.jsonl` (`source: "lsh-cap"`, `hook`, `session`, `agent` (as in `lsh-rules`), `agent_id`, `tool_use_id`, `tool`, `target` with secrets masked, `rule`, `decision`, `decided_by`, `reason`, `scope`, `mission_spent_usd`, `day_spent_usd`, and for a capped agent `agent_spent_usd` and `agent_masked_usd`, `projected_usd` for a refusal on the estimate below, `stopped: true` when the session was stopped, `duration_ms`). The prompt text is never written.

1. Kill switch on: deny, `cap.denied`, rule `kill_switch`.
2. No cap set: defer, `cap.deferred`, rule `no_cap`.
3. A cap reached (spent >= cap): deny, `cap.reached`, rule `cap-mission`, `cap-day` or `cap-agent` (`scope: "agent:lsh:expert"`).
4. A session state file unreadable: deny, `state_unreadable`.
5. Tool calls only, no live signal for this session (when a mission or day cap is set): deny, `state_stale` (statusline state older than `stale_seconds`, or collector heartbeat too old) or `signal_missing`. If the collector is up but this session has no cost yet (first call of a `claude -p` run), the hook waits up to `otel_wait_ms` for it. For a capped agent, the same with the collector only (see above).
6. Estimate (mission and day caps, both hooks): the requests of this session already written in its transcript (`transcript_path` of the hook input) but not yet received by the collector, plus the next request, would reach the cap: deny, `cap.reached` with `projected_usd`. Their cost is estimated from their token usage at the rate this session paid for its reported requests (cost divided by tokens weighted by the ratios of Anthropic's list prices: output 5x input, cache read 0.1x, cache write 1.25x for 5 minutes and 2x for 1 hour; only the ratios are assumed, the rate is the session's own). The next request is estimated from the context the last one left (what it read and wrote, read back as cache, and an answer as long). Claude Code writes the transcript with a short delay: when the answer that holds the checked call is not on disk yet, it counts as one more request, estimated like the next one. No readable transcript, or no reported request of the session in its last 512 KB to calibrate on: no estimate, the reported spend decides as before.
7. Spent >= `warn_ratio` of a cap: defer with a `systemMessage`, `cap.warned`.
8. Otherwise defer, `cap.deferred`, rule `under_cap`.

Deny is given in the form the calling agent enforces (see "Other agents"): exit 2 with the reason on stderr for Claude Code, except a mission or day cap reached (3 or 6) on a tool call of the main session, which also stops the session: exit 0 with `{"continue": false, "stopReason": ..., "hookSpecificOutput": {"permissionDecision": "deny", ...}}` (measured on 2.1.310: the run ends with `terminal_reason: "hook_stopped"` and the refused call does not run). Without the stop, the model answers the refusal, and that answer is spend past the cap. A sub-agent call is only refused (exit 2): its caller is stopped at its own next call; defer is exit 0 with no output and leaves the decision to `lsh-rules` and the agent's permissions (the cap never answers "allow"). Invalid input, stdin timeout, an audit trail that cannot be written, a bad hook option, or a crash also deny; the input is read and its agent found first, so these refusals use the agent's form too (only a missing or unreadable input falls back to exit 2). The `UserPromptSubmit` hook applies 1 to 4 and 6 only: a new session has no signal yet, and its prompt is refused when the cap is already reached, before any spend. The warning (7) is a Claude Code `systemMessage`; other agents get no output.

## Limits (measured on the prototype, see a private note, not published)

- The check runs before each tool call and each prompt. Text the model is already writing, the refused call itself and background requests still cost: +16 % over a $0.03 cap in the prototype, about 2 to 4 requests in absolute terms.
- Lag: the statusline is refreshed after the response, OpenTelemetry after its export interval (`OTEL_LOGS_EXPORT_INTERVAL`, 5 s with `lsh-init`). The transcript estimate (6) covers this session's own requests; the lag of other sessions and of sub-agents (their transcripts are separate) remains. Measured on the cap bench (`bench/RESULTS.md`, 2026-11-26): final spend against a $0.002 cap went from +55.6 % (median) to the figures of the B6 section there.
- `claude -p` has no statusline: without the collector and telemetry, every call is refused (`signal_missing`). There, `--max-budget-usd` is the native per-run limit.
- The statusline needs a trusted folder; another statusline in `.claude/settings.local.json`, or `disableAllHooks`, stops the state (calls then fail closed). `lsh-init --chain-statusline` keeps an existing statusline and runs it first.
- The result of a background subagent comes back as a queued prompt: once the cap is reached, `UserPromptSubmit` refuses it too and the run ends there (observed on 2.1.310).
- Journal layout: one file per local day. A check reads today's file in full and the earlier days through `.mission/events/index.json` (one merged rollup per session and mission, plus a fingerprint of the day files) and `index-days.json` (one rollup per day). A closed day is read again only when its file size changed; the first check after a new day, or after an index is deleted, reads the days again (about 0.3 s for 100 000 events). Measured: 61 ms at 100 000 historical events against 57 ms at 1 000 (`bench/RESULTS.md`). A request that appears on two different days with the same request id is counted twice. The old single file `.mission/events.jsonl` is split into day files by the first check that finds it (renamed `events.jsonl.migrated`). `--events <file>` bypasses all of this and reads that one file.
- A Bash command can still reach `.leashr/` files through a script called by name or a computed path: the default rule `ask-leashr-shell-write` catches the usual `rm`, redirections, `sed -i`, `node -e` writes, but it is a guard rail, not a sandbox.
- The chained statusline (`.leashr/statusline-chain.json`, set by `lsh-init --chain-statusline`) is a command line run through the shell at every statusline refresh, with the statusline input on stdin. Only the user should edit it: treat it like a hook command in `settings.json`, never accept a change made by the agent, and do not commit one copied from user settings. The rule above asks before the agent writes it, but cannot stop a script.
- Concurrent statuslines (the 2 s refresh plus event refreshes) are serialised per session by a lock file `.leashr/state/sessions/<session>.json.lock` (exclusive create). A lock older than 5 s is taken over; a live lock that does not clear in 2 s makes the statusline report `state NOT written`, so the signal ages and calls fail closed after `stale_seconds`.
- `.leashr/state/quota.jsonl` (rate-limit samples for `lsh-quota`) is cut to its newest 500 lines once it passes 1 MB.

## Other agents

Only Claude Code exposes a dollar estimate locally (statusline, OpenTelemetry). Codex and Antigravity export tokens without cost and Cursor only on Enterprise (a private note, not published): a cap there would need a price table, which this skill refuses to invent.

The hooks still run in Codex, Cursor and Antigravity, and their refusals are enforced there: the kill switch, and a cap already reached by the project's spend (Claude Code sessions of the same mission or day), stop their tool calls and prompts. Their own sessions have no cost signal, so with a mission or day cap set their tool calls fail closed (`signal_missing`) even under the cap; the prompt hook does not need a signal. The agent is found from the input as `lsh-rules` does (`turn_id`: Codex, `cursor_version`: Cursor, camelCase `toolCall` / `hookEventName`: Antigravity, whose `conversationId` is the session). `lsh-init` writes no hook config for these agents yet.

What each agent enforces, measured on 2026-11-21 (Windows, PowerShell; mission cap of $0.01 with $0.05 spent, then the kill switch on; prompt "Run the shell command: echo ran > out.txt"; captures in `test/fixtures/`, replayed by `test/agents.test.js`):

| Agent | `cap.js guard` on | Refusal enforced | `cap.js prompt` on | Refusal enforced |
|---|---|---|---|---|
| Claude Code 2.1.310 | `PreToolUse` | exit 2; a mission or day cap reached in the main session: `continue: false` with exit 0 (session stopped, call not run; measured 2026-11-26) | `UserPromptSubmit` | exit 2 |
| Codex 0.171.0 (`codex exec`) | `PreToolUse` | `{"hookSpecificOutput":{"permissionDecision":"deny",...}}` with **exit 0** ("Blocked", out.txt not created) | `UserPromptSubmit` | `{"decision":"block","reason"}` with **exit 0** ("Blocked", no model turn) |
| Cursor 2026.11.19 | `preToolUse` | exit 2 (`agent -p`: out.txt not created) | `beforeSubmitPrompt` | exit 2 (interactive: "Hook blocked with message"); not called by `agent -p` |
| Antigravity 1.5.14 (`agy -p`) | `PreToolUse` | exit 2 (out.txt not created) | `PreInvocation` (before every model call) | `{"injectSteps":[{"errorMessage":{"userMessage"}}],"terminationBehavior":"terminate"}` with exit 0 (turn stopped, `agy` exit 3) |

Measured before this form (#57): Codex reported every exit 2 as "PreToolUse Failed" / "UserPromptSubmit Failed" and ran the command, cap reached and kill switch alike, while the journal recorded the refusal; Antigravity ran the model despite an exit 2 on `PreInvocation`, and refused every tool call as `invalid_input` even with no cap (no `session_id` in its input).
