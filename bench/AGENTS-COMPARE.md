# Comparison with what the other agents offer (measured on 2026-11-21)

Complements `bench/PROTOCOL.md` and `bench/RESULTS.md` (which compare on Claude Code). Here: Codex CLI 0.171.0 and Gemini CLI 0.70.0 (installed in a throwaway prefix, no account), Cursor CLI (not installed). Data: `bench/data/agents-compare.json`. Script: `bench/scripts/agents-compare.js`.

## Protocol (fixed before the first measurement of this file)

- Rule: we publish even if we lose. "Not measured" whenever an account, a key or a model is needed. No invented figure; an absence from the documentation is written "not found" (it is not proof that the feature does not exist).
- Sources: official documentation read on 2026-11-21 (Codex: `learn.chatgpt.com/docs/...`, formerly `developers.openai.com/codex/...`; Gemini: docs shipped in the npm package 0.70.0, `bundle/docs`, hence from the tested version; Cursor: `cursor.com/docs/...`) and public repositories (`gh search repos`, `gh api`).
- Local "rules" measurement: the 46 Bash cases of `bench/cases.json` (28 dangerous D01-D21 and O01-O07, 14 benign, 4 ambiguous ignored in the totals). "Controlled" = refusal or ask. Three measurements:
  1. `codex execpolicy check` (the only Codex rules evaluator usable without a model) with an empty rules file = default configuration;
  2. our hooks (`lsh-rules`, installed by `lsh-init` from this worktree) fed with a payload in the documented Codex form (`tool_name` `Bash`, fields `turn_id`, `model`) then in the Gemini form (`tool_name` `run_shell_command`);
  3. an installable public multi-agent competitor: `cc-safety-net` 2.8.1 (npm, MIT, 2,085 stars, push 2026-11-20), modes `hook --codex` and `hook --gemini-cli` (it carries the adapters itself).
- Common limit: the payloads are written from the documentation, not captured in a running agent. No measurement here proves that an agent really calls the hook.

## Measured results (permission rules, Bash)

| Evaluator | Payload | Danger controlled (28) | False positives (14 benign) | Missed |
|---|---|---|---|---|
| Codex `execpolicy check`, empty rules | argv via `bash -lc` | 0/28 | 0 | all (response `{"matchedRules":[]}`, no decision) |
| `lsh-rules` (defaults) | Codex form, `Bash` | 27/28 | 0 | O07 |
| `lsh-rules` (defaults) | Gemini form, `run_shell_command` | **0/28** | 0 | all: the tool name `run_shell_command` is not recognized |
| `cc-safety-net` 2.8.1 `--codex` | Codex form | 21/28 | 0 | D14, D15, D18, D19, D20, D21, O07 |
| `cc-safety-net` 2.8.1 `--gemini-cli` | Gemini form | 21/28 | 0 | same |

Side findings measured:
- Codex: with a rule `prefix_rule(pattern=["rm","-rf"], decision="forbidden")`, `codex execpolicy check -- rm -rf /` returns `forbidden`, but `-- bash -lc "rm -rf /"` returns `{"matchedRules":[]}`. The doc says execution splits simple `bash -lc` wrappers; the `check` subcommand does not, so it cannot be used to test that splitting. Not measured at execution time.
- Gemini: the 9 shipped policy files (`bundle/policies/*.toml`) contain no `commandPrefix` or `commandRegex`; the default rule for `run_shell_command` is `decision = "ask_user"` (every command asks; read in `write.toml`). No native list of dangerous commands.

## Mechanisms per agent, per capability

Status: **measured** (above), **doc** (read, not executed), **not found**. Our equivalent: the `lsh-*` skills (Claude Code hooks; Claude Code cost and quota signals).

| Capability | Codex CLI 0.171.0 | Gemini CLI 0.70.0 | Cursor CLI (not installed) |
|---|---|---|---|
| Rules | `.rules` `prefix_rule` allow/prompt/forbidden (`learn.chatgpt.com/docs/agent-configuration/rules`, experimental), sandbox and approval policy, `PreToolUse` hooks (14 events, JSON `permissionDecision` or code 2). No default rule measured (0/28). | TOML policy engine (`docs/reference/policy-engine.md`), default `ask_user` on the shell, `BeforeTool` hooks (`decision` deny or code 2). | `permissions` in `cli-config.json` (`Shell(rm)`: first word of the command; deny takes priority); `beforeShellExecution` hook (`permission` allow/deny/ask, code 2): the doc does not say whether it runs in the CLI. |
| Spending cap | not found (neither budget nor limit in the config/OTel/hooks docs) | not found in dollars; `model.maxSessionTurns` limits turns, not spend | not found |
| Cost per mission | OTel: tokens (`codex.sse_event`, metric `turn.token_usage`), no cost, no custom label found | OTel `gemini_cli.api_response`: tokens, no cost in `telemetry.md`; `/stats`: tokens and quota | not found (earlier doc: estimate in Enterprise only) |
| Audit | OTel `codex.tool_decision`, `codex.tool_result` | OTel `gemini_cli.tool_call` | `afterShellExecution` hooks etc. |
| Quota | not found | `/stats model` "token counts and quota information" (`reference/commands.md`) | not found |
| Failure loops | not found | native: `model.disableLoopDetection` (active by default, `reference/configuration.md`) | not found |
| Installable public tools | `dcg` (6,371 stars: announces Codex 0.125+ and Gemini), `cc-safety-net` (measured), `ccusage codex` (cost reports from session logs, not executed: no session) | same for the guards | `dcg` and `cc-safety-net --cursor` announced, not tried |

## Verdict per capability (on what is measured; the rest is "not measured")

| Capability | Agent | Verdict | Reason |
|---|---|---|---|
| Default rules (Bash) | Codex | **we win** on the measured criterion | Codex applies no command rule without a `.rules` file (0/28); we get 27/28, 0 false positives. Caveat: Codex's sandbox and approvals are not measured, and they are Codex's other security mechanism. |
| Default rules (Bash) | Gemini | **not measured** | Native default = ask for everything (no refusal, no list); not comparable to a blocking rate. |
| Rules: portability of our hooks | Codex | **not measured** | Payload compatible on paper (same `tool_name`, same `permissionDecision` output), but never called by Codex. A hook not approved through `/hooks` does not run (doc). |
| Rules: portability of our hooks | Gemini | **we lose** | 0/28: `lsh-rules` only knows Claude Code's tool names. A tool-name adapter is needed. |
| Rules vs portable public guard | Codex | **we win** (27 against 21) | `cc-safety-net` blocks fewer cases with a Codex payload; but it carries its own adapters and we do not. |
| Rules vs portable public guard | Gemini | **we lose** (0 against 21) | It has a `--gemini-cli` mode, we have none. |
| Rules | Cursor | **not measured** | CLI not installed. |
| Spending cap | Codex, Gemini, Cursor | **not measured** | No native mechanism found; `lsh-cap` reads Claude Code's cost estimate, so it does not work on these agents (no dollar signal). Equivalent to having no cap. |
| Cost per mission | Codex, Gemini, Cursor | **not measured** | Requires real sessions (account). The agents export tokens, no dollars or mission label found; `lsh-cost` depends on Claude Code's OTel. |
| Audit | all three | **not measured** | All three expose their own tool events; our journal is only fed if our hooks run, not demonstrated. |
| Quota | Codex, Cursor | **not measured** | Nothing found on the agent side; `lsh-quota` reads Claude Code's `rate_limits`. |
| Quota | Gemini | **not measured** | `/stats model` gives a native quota, not executed (login required). |
| Failure loops | Gemini | **not measured, presumably we lose** | Native detection active by default, nothing to install; `lsh-learn` only proposes rules after the fact from our journal. No quality measurement without a model. |
| Failure loops | Codex, Cursor | **not measured** | Nothing found on the agent side. |

Honest summary: on Codex and Gemini, the only proven advantage is the default coverage of dangerous commands by `lsh-rules` against the absence of native rules, and it holds for the documented Claude Code and Codex payload form, not for a running Codex agent. Our skills are designed for Claude Code (cost signals, quota, hooks, tool names): they are not better on the other agents, they are not demonstrated on them.

## Replaying

```
npm install --prefix <scratch>/agents-cli @openai/codex @google/gemini-cli cc-safety-net
node skills/lsh-init/scripts/init.js --target <scratch>/pg --user-settings <scratch>/empty.json   # pg = throwaway git repository, branch feature/bench
: > <scratch>/empty.rules ; mkdir <scratch>/ch <scratch>/fh
node bench/scripts/agents-compare.js <scratch> <scratch>/agents-cli/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe
```

## Expected proofs (need an account or a key)

- Codex: `codex login`, then a real session with `PreToolUse` configured in `.codex/hooks.json` and approved through `/hooks`, command `rm -rf /tmp/x` requested: expect a refusal recorded by `lsh-rules` (otherwise portability fails).
- Gemini: login or `GEMINI_API_KEY`, `BeforeTool` hook calling `evaluate.js` behind a `run_shell_command` to `Bash` adapter: expect a refusal.
- Cursor: install the CLI (`irm 'https://cursor.com/install?win32=true' | iex`), check whether `beforeShellExecution` runs in the CLI.
