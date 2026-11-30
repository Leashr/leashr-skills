# Other agents

Per-agent detail summarised in `SKILL.md`.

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
