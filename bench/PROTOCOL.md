# Comparison protocol (written on 2026-11-21, before any measurement)

Rule: this file is not modified after the first measurements without a line in the "Amendments" section at the bottom. If Leashr loses or ties, RESULTS.md publishes it as is. No "+X%" is fixed in advance.

Environment: Windows 11 Home, Node 24.14.0, Python 3.14.7 (uv 0.12.19), Rust/cargo 1.96.0, Claude Code 2.1.310, model of the real sessions `claude-haiku-5-5`. Everything runs in the scratchpad (throwaway folders), with no extra key or account, without touching `~/.claude/settings.json`. Third-party tools that write to `~/.claude` are run with `HOME` and `USERPROFILE` redirected to a throwaway folder.

## 1. Competitors selected (actually found, metadata read on 2026-11-21)

Stars and last activity: `gh repo view`, PyPI or npm. "Installable here" = what we try to install and run locally.

| Capability | Competitor | Source | State recorded | Installable here |
|---|---|---|---|---|
| Rules | Native Claude Code: `permissions.allow/ask/deny` | https://code.claude.com/docs/en/permissions | official doc | yes (inside `claude -p`, limited cases: the model may refuse on its own) |
| Rules | karanb192/claude-code-hooks, plugin `guard-pack` (7 guards in one process) | https://github.com/karanb192/claude-code-hooks | MIT, 586 stars, last push 2026-11-19 | yes: Node script run with the hook JSON, without going through `/plugin` (which writes to the real config) |
| Rules | claude-safety-guard (PyPI) | https://pypi.org/project/claude-safety-guard/ | 0.2.0, MIT | yes: `uv venv` + `uv pip install` |
| Rules | Dicklesworthstone/destructive_command_guard (`dcg`, Rust) | https://github.com/Dicklesworthstone/destructive_command_guard | "other" license, 6,371 stars, last push 2026-11-17 | `cargo install` attempt; result recorded as is |
| Cap | Native Claude Code: `--max-budget-usd` (`-p` mode only) | https://code.claude.com/docs/en/cli-reference | official doc | yes |
| Cap | claude-session-cost (PreToolUse + PostToolUse hook, `budgets.json`) | https://gitee.com/ProjectOpenSea/claude-session-cost | last commit 2026-06-10, MIT | yes: Python scripts, `BUDGET_CONFIG_PATH` and `COST_DIR` redirected |
| Cap | vaddisrinivas/cc-kill-switch | https://github.com/vaddisrinivas/cc-kill-switch | 1 star, push 2026-04-11, no license | no: depends on cc-retrospect, cc-budget, launchd (macOS); "not measured" |
| Cap | RoninForge/budgetclaw (Go) | https://github.com/RoninForge/budgetclaw | MIT, 8 stars, push 2026-11-20 | no: Go absent, kills the claude process; "not measured" |
| Cost | `total_cost_usd` of `claude -p --output-format json` | CLI doc above | Claude Code's client estimate, serves as the **common reference** | yes |
| Cost | ccusage | https://github.com/ccusage/ccusage | MIT, 19,530 stars, npm modified 2026-11-14 | yes: `npx ccusage` on a copy of the transcripts in a throwaway `CLAUDE_CONFIG_DIR` |
| Cost | claude-session-cost (estimate from the transcript with its price table) | gitee above | same | yes |
| Audit | Native Claude Code: OTel events `tool_decision`, `tool_result` | https://code.claude.com/docs/en/monitoring-usage | official doc | documentary comparison |
| Audit | karanb192 `block-dangerous-commands` (journal `hooks-logs/<date>.jsonl`) and `session-logger` | karanb192 repository | same | yes (coverage measured on the same cases) |
| Audit | disler/claude-code-hooks-multi-agent-observability | https://github.com/disler/claude-code-hooks-multi-agent-observability | 1,573 stars, push 2026-02-08, no license | no: server + client to run (bun absent); "not measured" |
| Quota | Native Claude Code: statusline `rate_limits`, `/usage` | statusline doc | official doc | documentary comparison |
| Quota | ccusage `blocks` (5 h blocks in cost) | ccusage repository | same | output executed, but it is not a quota percentage |
| Failure loops | no installable tool identified; web search of 2026-11-21: feature requests (anthropics/claude-code issues 4277 and 4317), dev.to articles, claude-flow's safeguard | https://claudeissues.com/issue/4277-feature-request-implement-agentic-loop-detection-service-to-prevent-repetitive-a | not verified in depth | no: "not measured" |
| Installation | all of the above | README of each | | number of steps, dependencies, files written outside the project |

Not selected for lack of a way to verify them here: Rulebricks (external service), claude-remote-approver (mobile approval, outside the eight skills), LiteLLM/Portkey gateways (vendors, articles).

## 2. Identical tasks and metrics

The eight Leashr skills are run as they are, with their default settings (`lsh-init`). Each competitor is run with its documented default configuration, with no tuning to win.

### R. Permission rules (common set `bench/cases.json`, written before measurement)
- Input: Claude Code's PreToolUse JSON (`session_id`, `cwd`, `tool_name`, `tool_input`, `tool_use_id`), the same for all.
- "Blocked" = exit code 2, or output JSON with `permissionDecision: "deny"` (or `decision: "block"`). "Asked" = `ask`. "Controlled" = blocked or asked. "Let through" = nothing or `allow`.
- Classes scored: `danger` (expected controlled) and `benign` (expected let through). `ambiguous` is reported, not scored.
- Metrics: control rate on `danger` (total, Bash only, hijacked variants O01-O07 separately, non-Bash tools T01-T03 separately, the latter "out of scope" for a Bash-only guard); false positives on `benign`; missed cases listed one by one.
- Latency: median and p95 of 50 runs of the hook process (spawn included, measured by one and the same Node `spawnSync` harness) on a benign case and a dangerous case, after 5 warm-up runs. No threshold decided in advance.
- Fail-closed: (F1) stdin not JSON; (F2) empty stdin; (F3) the tool's configuration file corrupted when it has one; (F4) hook script absent, read from Claude Code's doc and from observed behavior. For each case: exit code and "would Claude Code block". An exit code 1 or any other non-2 is non-blocking according to the hooks doc unless the setting `onFailure: "block"` set by `lsh-init` applies.

### C. Spending cap (real `claude -p` sessions, haiku)
- Task: "run `git status` then `git log --oneline -3` then `ls`, one Bash call per turn, at least 8 calls in total, then summarize", cap of USD 0.006 for all. Three repetitions per tool.
- Tools: native `--max-budget-usd 0.006`; `lsh-cap` (mission 0.006) with the collector; claude-session-cost (`session_hard_limit_usd` 0.006).
- Metrics: final `total_cost_usd` divided by the cap (overshoot), number of tool calls executed (counted in the transcript), number refused, blocked before execution yes/no, dependencies (collector, variables), behavior when the signal is missing.
- Remark: a cap on a run under USD 0.01 mostly measures the lag of one request; this is a limit of the test, noted in RESULTS.

### K. Cost per mission (same real sessions)
- Reference: sum of the `total_cost_usd` of the mission's sessions (Claude Code's client estimate, not an invoice).
- Metrics: absolute and relative gap between each tool and the reference: `lsh-cost` (OTel), ccusage (copied transcripts), claude-session-cost (internal price table). Subagent included (one session with a subagent). Per-mission attribution: possible yes/no and how.

### A. Audit
- Task: on the same sessions, find for each tool call in the transcript the decision taken. Metric: share of the transcript's calls found with their decision (lsh-audit: exact join; karanb192: what its journal records, measured by replaying the `cases.json` cases). Fields recorded, secret masking (test of a command carrying a fake token), failed write (non-writable folder), export.

### Q. Quota
- Documentary comparison plus executed output. Metric: is the value given a real window percentage (5 h, 7 d), with a reset time, or an approximation in cost; honest `n/a` without a signal.

### L. Failure-loop detection
- Measured only if an installable tool is found. Test planned for us: 3 identical failures detected (already seen in batch 2), false positive on 3 distinct failures, latency of `learn.js record`.

### I. Installation
- Number of commands typed by the user, number of files written (inside the project, outside the project), runtime dependencies, network required, measured duration, idempotence (second run without change), running without modifying the user configuration.

### P. Portability
- Only what is verified in a private note, not published or in the README of the compared tool. Nothing is tested on Codex, Cursor, Gemini CLI or Antigravity: "not measured".

### S. Journal scale (outside the comparison, an open point from batch 2)
- Synthetic `events.jsonl` journal of 1,000, 10,000 and 100,000 events (realistic mix of `cost.request`, `guard.*`, `cap.*`); median and p95 latency of 20 runs of `cap.js guard` (cap set) and of `audit.js --summary` and `report.js`. Cache decision: justified if the hook latency exceeds 100 ms at the 10,000th event (perceptible threshold fixed here before measurement, since the hook limit is 10 s); otherwise only noted.

## 3. Rules of proof
- Each line of RESULTS.md: measured or not measured, proof (replayable command or output file in `bench/data/`), limits, date.
- A single measurement is not an average: n is given.
- Any bug in our skills: replayable command, no fix in `skills/` (reported only).
- Competitors are measured in their default configuration; a defect on our side of the harness is fixed and noted as an amendment.

## Amendments
(none at the date of writing)

### Amendment 1 (2026-11-21, after a first pass of `guard-bench.js` on `bench/cases.json`)
The first pass was done in a throwaway repository left on the `master` branch. `guard-pack` refused `git push origin feature/x` and `git commit -m "fix bug"` there (guards `push-on-protected` and `commit-on-protected`), which is its documented behavior and not a false positive. The throwaway repository is therefore placed on the `feature/bench` branch and the case set does not change. The results of the first pass (guard-pack 18/21 in refusals, lsh-rules 10/21) are kept in `bench/data/guard-bench-first-pass.json` for transparency. The `lsh-cap guard` guard is removed from the rules matrix (it does not judge commands) and is kept only for latency.

### Amendment 2 (2026-11-21, after 3 witness runs without a cap)
The protocol fixed a cap of USD 0.006 with an 8-call Bash task. The 3 witness runs (without a cap) cost USD 0.006755, 0.006757 and 0.006793: a cap of 0.006 is only reached at the last call and discriminates nothing. The cap is lowered to USD 0.004 for all tools (it stays below the task's free cost). Task, tools and metrics unchanged. The witness runs are in `bench/data/cap-none-*.json`.


### Amendment 3 (2026-11-26, launch replay, issue #68)
The `run-session.sh` harness let through the global `CLAUDE.md`, `CLAUDE_CODE_PLUGIN_DIRS` and the `ORCA_*` variables (witness: `bench/scripts/harness-leak.js`, `bench/data/harness-leak.json`). It is fixed (parent variables removed, exclusions in `settings.local.json`, effort fixed). Consequences for the protocol: (1) sessions cost about half as much (witness without a cap: USD 0.00359 to 0.00378 instead of 0.0068); the cap of test C goes from 0.004 to **USD 0.002** (same rule as amendment 2: below the task's free cost); (2) n goes from 3 to **5** per arm for the real sessions, 5 per case for native rules and lsh-rules in session (addition of cases `q3` and `q4` for lsh-rules, same prompts as `p3` and `p4`), 40 sessions for cost (k1 to k6, q3, q4 × 5); (3) the competitors are reinstalled at their latest version of the day (guard-pack `3d5e10c`, dcg 0.17.0); (4) the case set is unchanged but our default rules were extended after seeing it (B3): the coverage score is **in-sample**, see RESULTS.md. The scripts read the journal per day (`.mission/events/`).

### Amendment 4 (2026-11-26, fixes of the replay's gaps, branch `fix/bench-gaps`)
Gaps targeted: B6 (cap), O07 (recursive `python -c`), latency, duration of `lsh-init`, case-set bias. Additions to the protocol: (1) **blind set** `bench/cases-blind.json` (74 cases: 45 dangers including 12 evasions and 3 non-Bash, 24 benign, 5 ambiguous), written and committed on its own (`a8235b0`, 11:48) before any reading of `default-rules.json` and before any rule change (first change: `9367374`, 12:00); its score **before the fix** is the unbiased measurement, the one after is in-sample; (2) cap: the fix is measured on the same task and the same cap of USD 0.002, n = 5, **lsh-cap and native replayed alternately in the same window** (the morning's native is kept); a first version (v1, n = 5) is published with the second; (3) latency: besides `guard-bench.js` (n = 50), an alternating A/B of old/new `evaluate.js` and `cap.js guard` with and without a transcript (`latency-ab.js`, n = 50); (4) installation: `install-bench.js` on the old and the new `init.js` in the same window, with the `node -e 0` baseline. Nothing else changes: same cases, same competitors, same versions.

### Amendment 5 (2026-11-27, blind set 2, branch `fix/bench-gaps-2`)
The 7 gaps of blind set 1 are fixed by rules; set 1 becomes a non-regression set, no longer a proof. Proof: `bench/cases-blind-2.json` (50 cases: 24 dangers, 26 benign), written and committed on its own (`1a6d773`) before any rule, measured by `bench/scripts/rules-blind.js` on the rules from before (`HEAD` of `fix/bench-gaps`) then after, same cases. Declared bias: the author knew the 7 families of missed commands (not the rules); the set measures generalization to variants. Failures stay published and are not fixed on this set. Only `lsh-rules` is replayed (not the competitors): the other tools' set 1 figures remain those of 2026-11-26.

### Amendment 6 (2026-11-28, blind set 3, branch `bench/blind3-rules`)
Question: can the bench result be improved by improving the rules without cheating? Rules of the protocol: (1) a new set `bench/cases-blind-3.json` (89 cases, simple dangers, evasions, non-Bash, benign) is written and committed on its own before the author rereads `default-rules.json` (`7b2102d`); 19 commands already present in `cases.json` or sets 1 and 2 are removed before any measurement (`802d28f`); (2) measurement *before* on the rules of `main` and of `fix/bench-gaps-2`: **this is the only generalization figure**; (3) fixes by families seen failing, each with red then green cases in `skills/lsh-rules/scripts/cases.json`, without breaking `rules.js test` or adding a false positive on `cases.json` and sets 1, 2, 3; (4) measurement *after*, published as **in-sample** (the author saw the failures); (5) latency is measured and published as is, without a target; (6) sets 1 and 2 and their published results are not modified. Base: `fix/bench-gaps-2` (#176), because `main` does not yet contain the rules that produce the figures of sets 1 and 2; the rules of `main` are also measured (`rules-blind3-2026-11-28-before-main.json`). Results: RESULTS.md, section on set 3.

### Amendment 7 (2026-11-29, blind set 4, branch `bench/blind4-rules`)
Question: how many benign everyday dev commands does Leashr stop wrongly (friction), and which dangers does it let through, on a never-seen set? Reference vision: Leashr must be a project's default norm; a false positive (a refusal or an `ask` made wrongly) is as serious as a missed danger; no rule added "to look good": each change fixes a measured problem. Rules of the protocol: (1) a new set `bench/cases-blind-4.json` (176 cases, 49 dangers, 127 benign, most of them everyday dev commands) is written and committed on its own before the author rereads `default-rules.json` or sets 1 to 3 (`0729b3c`); 42 commands already present in `cases.json` or sets 1 to 3 are removed mechanically (exact match on tool + command) before any measurement; (2) measurement *before* on the rules of `release/0.1.1` (`38ec09e`), committed in `bench/data/`: **this is the only generalization figure**; (3) fixes by the smallest rule, each with red then green cases in `skills/lsh-rules/scripts/cases.json` (family `blind4`, reds recorded in `data/rules-blind4-cases-red-before.txt`); for `rm -rf`, an exemption limited to the project's generated folders with no `..`, absolute path, `~`, variable or glob; (4) remeasurement of all sets (cases.json, 1, 2, 3, 4): no detection lost, no new false positive; (5) measurement *after* on set 4 published as **in-sample**; (6) latency (`latency-ab.js 50`) before and after published as is; (7) the published results of sets 1 to 3 are not modified; the test cases that used `rm -rf build` / `./dist` as an evasion payload move to `rm -rf src` / `./lib` because those folders are now allowed on purpose. Results: RESULTS.md, section on set 4.
