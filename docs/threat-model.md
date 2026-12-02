# Leashr threat model

Status: first version, 2026-11-23, written from the code of `main` at `6d3c712` (issue #84). Every statement points to a file and line, to an issue, or to a measurement made for this document. A statement without a reference is not in this file.

Leashr is a guard rail around a coding agent. It decides on each tool call and each prompt (`skills/lsh-rules/SKILL.md:7`, `skills/lsh-cap/SKILL.md:9`), and writes what it decided to a local journal. It is not a sandbox: `skills/lsh-rules/SKILL.md:94` and `skills/lsh-cap/SKILL.md:67` say so. Security reports: see `SECURITY.md`.

## 1. What is analysed

| Part | Code |
|---|---|
| Permission hook (`PreToolUse`) | `skills/lsh-rules/scripts/evaluate.js`, rules in `scripts/default-rules.json` |
| Spending cap, kill switch, statusline | `skills/lsh-cap/scripts/cap.js` |
| Installer | `skills/lsh-init/scripts/init.js` |
| Journal and its reader | `skills/lsh-rules/scripts/events.js` (copied in every skill), `skills/lsh-audit/scripts/audit.js` |
| Cost collector (OTLP) | `skills/lsh-cost/scripts/collector.js` |
| CI and automatic review | `.github/workflows/ci.yml`, `.github/workflows/lsh-review.yml` |

Not analysed: the hosted dashboard (not built, `site/app/dashboard/` is a mock fed by `site/lib/dashboard/mock.js`), the marketing site, the npm package (#80, PR #127), `lsh-custom` (private, never published, `skills/lsh-custom/SKILL.md:11`).

## 2. Assets

| Asset | Where | Why it matters |
|---|---|---|
| Rules (`.leashr/rules.json`) | project, versioned | Decide what the agent may run. Weakening them is the cheapest attack. |
| Hook runtime (`.leashr/bin/*.js`) and hook declaration (`.claude/settings.json`) | project | If a script is changed, deleted or unhooked, protection stops. Installed by `skills/lsh-init/scripts/init.js:212-216`. |
| Caps and kill switch (`.leashr/cap.json`, `.leashr/kill.json`) | project | Limit spend and stop a runaway agent (`skills/lsh-cap/SKILL.md:15-19`). |
| Cost state (`.leashr/state/`) | project, git-ignored (`skills/lsh-init/SKILL.md:20`) | The liveness and spend signal of the cap. |
| Journal (`.mission/events/<day>.jsonl`) | project | Audit evidence. It holds commands and paths (masked, cut at 300 characters: `skills/lsh-rules/scripts/events.js:10`, `:302-322`). |
| Secrets in the user's environment and files | `.env*`, shell environment, CI secrets | What an attacker wants. `.env*` reads are denied by default (`default-rules.json:46`, `:53`); `env` sent to another host is denied (`:197`). |
| CI secrets `LSH_REVIEW_API_KEY`, `LSH_REVIEW_OAUTH_TOKEN`, `LSH_REVIEW_APP_ID`, `LSH_REVIEW_APP_KEY` | GitHub Actions | Spend the API credits or the review quota, or write to the repository as the review App. The API key is read only by the Agent SDK step (`.github/review/sdk-review.mjs`, SDK pinned by lockfile, installed with `npm ci --ignore-scripts`, subprocess without the other secrets); daily caps of 3 reviews per PR and 3 USD bound the spend (`.github/workflows/lsh-review.yml`, steps `cap`, `sdk`, `fallback`, `publish`). |
| The user's money | provider account | The cap exists to protect it. |
| Source code of the project | working tree | Integrity (destructive commands) and confidentiality (exfiltration). |

## 3. Trust boundaries

1. **Agent and model to hook.** The model's output (a tool call) is untrusted input. The hook receives it as JSON on stdin and judges it before it runs (`evaluate.js:631-668`). The hook script itself is trusted code, but the agent can try to edit it (see T-T1).
2. **Project files to the agent.** Everything the agent reads (code, issues, web pages, tool results) may carry instructions. Leashr does not read or filter prompts; it only sees the resulting tool calls. The `UserPromptSubmit` hook checks the cap, never the content (`skills/lsh-cap/SKILL.md:47`, `:57`).
3. **Hook to journal and state files.** Hooks and the collector write plain files in the project. Any process of the same user can write them (see T-T3).
4. **Collector to the local network.** The OTLP collector listens on `127.0.0.1:4318` by default (`collector.js:190`, `:224`) and has no authentication (`collector.js:144-176`).
5. **Repository to CI.** Pull request content reaches GitHub Actions. Secrets exist only in the `lsh-review` job (SDK and fallback steps) and the App-token job (`lsh-review.yml`, steps `sdk`, `fallback`, `publish`).
6. **Leashr to the outside.** The skills open no outbound connection: the only network code is the collector's `http.createServer` (`grep` of `node:http|https|net|fetch(` over `skills/**/scripts/*.js`, 2026-11-23: one match, `collector.js:4`). `lsh-init` accepts only a local `--endpoint` (`init.js:361`). Approval by phone and the hosted dashboard do not exist in the code yet.

## 4. Attackers

| Attacker | Capability | In scope |
|---|---|---|
| **A1. Agent steered by prompt injection** | Chooses any tool call: commands, file edits, MCP calls. Can try to edit Leashr's files, hide a command, or leak secrets. | Yes, the main one |
| **A2. Malicious repository** | Contains `CLAUDE.md`, scripts, `package.json` hooks, a `.leashr/rules.json` or `.claude/settings.json` of its own, test files that run code | Yes, partly (T-E2) |
| **A3. Careless user** | Approves an `ask` without reading, sets no cap, forgets to commit `.leashr/` | Yes, for documented defaults only |
| **A4. Malicious pull request** | Changes workflows, scripts, prompts read by the CI reviewer | Yes (CI) |
| **A5. Other local process of the same user** | Writes files, posts to the collector port | Partly: not defended (T-T3, T-S1) |
| **A6. Hostile local user with the user's rights** | Edits any file, kills processes, disables hooks | **No.** Leashr cannot protect a user from themselves (#84 states it out of scope) |
| **A7. Supply chain (npm, Actions, binaries)** | Replaces a dependency or action | Yes for CI (T-E4); the skills have no runtime dependency (`ls skills/*/` shows no `package.json`) |

## 5. Threats

STRIDE: Spoofing, Tampering, Repudiation, Information disclosure, Denial of service, Elevation of privilege. Status: **Mitigated** (control present and tested), **Partial**, **Open** (see section 8).

### Tampering

| ID | Threat | Mitigations (file:line) | Status |
|---|---|---|---|
| T-T1 | A1 edits `.leashr/rules.json`, `cap.json`, `kill.json`, the journal or `.leashr/bin/*` to lift limits | `ask` on edit tools: `default-rules.json:228-233`; `ask` on `cap.js set`/`resume`: `:235-240`; `ask` on `rules.js merge-defaults --write`: `:242-247`; `ask` on a shell command that writes, deletes or moves under `.leashr/` or `.mission/`: `:249-254`. Documented best effort: `skills/lsh-rules/SKILL.md:36`. | Partial: a script called by name or a computed path is not seen |
| T-T2 | A1 removes the hooks by editing `.claude/settings.json` | None. Measured 2026-11-23: `Edit` of `.claude/settings.json` with the bundled rules gives `defer` (rule `default`); the same `Edit` of `.leashr/rules.json` gives `ask`. `default-rules.json:228-233` only matches `.leashr` and `.mission`. | **Open** (section 8, O1). Decision 2026-11-24: the default will be `ask`, to be implemented in #131 |
| T-T3 | Another local process forges cost events, state files or heartbeat to lower the apparent spend | None beyond file location. `appendEvent` is a plain append (`events.js:45-49`); the collector accepts any POST (`collector.js:144-176`). No integrity check on the journal or on `.leashr/state/`. | **Open** (O2) |
| T-T4 | A1 abuses the chained statusline command, which runs through the shell on every refresh | Documented: treat like a hook command, `ask` before the agent writes it (`skills/lsh-cap/SKILL.md:68`, rule `ask-leashr-files` since it lives in `.leashr/`). A script cannot be stopped. | Partial |
| T-T5 | A bad `.leashr/rules.json` (typo) silently widens a rule | Unknown key is an error and the hook fails closed: `evaluate.js:16`, `skills/lsh-rules/SKILL.md:35`, `:73`. Same for caps: `cap.js:8`, `:59-80`, `skills/lsh-cap/SKILL.md:27`. | Mitigated |
| T-T6 | Runtime scripts in a project are outdated or modified | `lsh-init` never overwrites a differing file (CONFLICT); `--update-runtime` replaces only files whose SHA-256 is a shipped version (`init.js:135`, `skills/lsh-init/SKILL.md:52-61`). | Mitigated (detects, does not prevent) |
| T-T7 | A1 validates its own PRD: `lsh-ship-dev` starts building without the human approval (gate 1) | `ship.js approve` is the only writer of the `gate-1` decision (`scripts/ship.js:299`, `:330-345`); `building` is refused unless the spec itself says `approved` and the state holds a matching hash and a budget (`scripts/ship.js:255-261`); the repository guard asks before `ship.js approve` in every shape (`.claude/guard/rules.json:47-53`, 9 cases `.claude/guard/cases.json:61-69`). Tests: `scripts/ship.test.js:79`, `:612`, `:686`. | Partial: the guard matches text, a command built at run time is not seen (decision 8 of the lsh-ship design spec (private)); the `ask` is a pause for the human, not a barrier |

### Elevation of privilege

| ID | Threat | Mitigations | Status |
|---|---|---|---|
| T-E1 | A1 runs a destructive or exfiltrating command | Default deny rules: recursive forced delete, force push, hard reset, `--no-verify`, secret files, pipe-to-shell, disk overwrite, fork bomb, `chmod`/`chown` on root, `git clean -f`, docker prune, `DROP DATABASE`, `env` exfiltration (`default-rules.json:6`, `:22`, `:30`, `:38`, `:46`, `:53`, `:76`, `:85`, `:92`, `:101`, `:108`, `:124`, `:157`, `:181`, `:197`). Segments are judged separately, strictest wins (`SKILL.md:45-50`); quoted-string handling, `bash -c`, `eval`, heredocs, `$(...)`: `evaluate.js:87-190`, `:234-355`. 273 default cases replayed by `node skills/lsh-rules/scripts/rules.js test` (run in CI, `ci.yml`, step "Rule cases"). | Partial: shell is Turing-complete, see section 7 |
| T-E2 | A2 ships a `.leashr/rules.json` that allows everything, or its own `.claude/settings.json` that does not call the hooks | `lsh-init` never rewrites an existing `rules.json` (`skills/lsh-rules/SKILL.md:97`), so a malicious one is kept as is. No check that a cloned repository's rules are the user's. | **Open** (O3) |
| T-E3 | A1 uses a tool or agent Leashr does not map | Unknown tool names stay themselves and get the default decision, never `deny` (`SKILL.md:137`, `TOOL_ADAPTERS` `evaluate.js:356`); MCP tools judged as `mcp__<server>__<tool>` (`SKILL.md:123`). Sub-agent without a type: the reviewer's `deny` and `ask` rules apply (`SKILL.md:42`). | Partial |
| T-E4 | A4 or A7 runs code with CI secrets | Actions pinned by commit SHA (`ci.yml:31`, `:34`, `:62`, `:89`; `lsh-review.yml:201`, `:415`, `:476`, `:575`); `permissions` minimal (`ci.yml:19`, `lsh-review.yml:113` then per job); `persist-credentials: false` (`ci.yml:33`, `:65`; `lsh-review.yml:205`, `:335`); no `pull_request_target` anywhere in `.github/workflows/` (grep, 2026-11-23); review skips forks (`lsh-review.yml:123-125`, `:187-189`) and drafts; the reviewer reads agent configuration from the base branch, not from the PR (`lsh-review.yml:337-345`); reviewer tools limited to `Read,Grep,Glob` and four read-only commands, writes and web disabled (`lsh-review.yml:426-427`, `:486`); `--max-budget-usd` per run (`lsh-review.yml:425`). | Mitigated for forks; Partial for same-repo branches: anyone with write access can trigger the review with the secrets (O4) |
| T-E5 | `lsh-init` writes outside the project | Real path of every write checked against the target, a link or junction leaving it stops the run before any write (`init.js:46-54`, `skills/lsh-init/SKILL.md:73`). `--endpoint` must be local (`init.js:361`). | Mitigated |
| T-E6 | A skill made with `lsh-custom` steps out of the hooks (child process, `eval`, touches `.leashr/`, writes the journal) | Static checks (`skills/lsh-custom/scripts/governance.js:27-60`), described as "a guard rail, not a sandbox" (`:4-5`). Skill is private. | Partial, out of public scope |
| T-E7 | A1 or a third party fakes the independent review of `lsh-ship-dev` (a comment or a status that says `merge`) | The run reads the verdict only from a comment whose author is one of the review bots, and only when the `lsh-review` status of the head commit was created by one of them (`scripts/ship.js:535`, `:604-606`); a marker without a finished status of the head is not taken (`scripts/ship.test.js:588`, `:651`, `:658`); the reviewer is the workflow `lsh-review` alone, never a local reviewer (CLAUDE.md, flow of delivery). | Partial: anyone with write access can trigger the review (O4); no other author is read |

### Information disclosure

| ID | Threat | Mitigations | Status |
|---|---|---|---|
| T-I1 | A1 reads secret files or sends the environment out | Deny on `.env*` through shell and through `Read/Edit/Write` (`default-rules.json:46`, `:53`, the example `.env.example` allowed), deny on `env` to another host (`:197`), ask on stdin upload (`:205`). | Partial: a secret in another file name, in a shell variable, or in the process environment is not seen |
| T-I2 | Secrets end up in the journal or in `lsh-audit` output | Masking of bearer tokens, `Authorization`/`Cookie`/`X-*-Token` headers, `*TOKEN=`/`*SECRET=`/`*_KEY=`, `--password`-style flags, `-u user:pass`, `sk-`, `sk_live_`, `ghp_`, `github_pat_`, `xox*`, `AKIA`, URL credentials (`events.js:302-315`) and cut at 300 characters (`events.js:10`, `:319-321`). `lsh-audit` masks again at output and prints a fixed field list only (`audit.js:13`, `:70`, `:176`, `:178`); CSV cells starting with `=`, `+`, `-`, `@` are prefixed (`skills/lsh-audit/SKILL.md:44`). The prompt text is never written (`skills/lsh-cap/SKILL.md:47`). | Partial: a pattern list, "an unknown secret format can get through" (`skills/lsh-audit/SKILL.md:44`) |
| T-I3 | Personal data in telemetry reaches the journal | The collector drops `user.email`, `user.account_uuid`, `user.account_id`, `user.id`, `organization.id` (`collector.js:13`). Nothing is sent to Leashr: no outbound code (section 3, point 6). The telemetry policy and its test are #86, not done. | Mitigated locally; policy open (#86) |
| T-I4 | Secrets committed to the repository, then published | Scan of history and of the public export is #85. PR #121 adds a gitleaks job to CI (binary pinned by version and SHA-256, `--redact`, config `.gitleaks.toml` with three path-limited exceptions) and a tracked `.gitleaksignore`. A key in clear in a user settings file is recorded in #69 (see #85). The public repository will have no history (#79). | Partial until #85 and #121 are merged and #79's export scan is run |
| T-I5 | The journal, kept in the project, is committed or shared | `lsh-init` git-ignores `.leashr/state/` only (`init.js:229-230`); `.mission/` is created without an ignore entry (`init.js:232`). Its content is masked but still lists commands and paths. | **Open** (O5) |
| T-I6 | The collector exposes data or accepts remote posts | Binds to `127.0.0.1` (`collector.js:190`). `--host` is accepted (`collector.js:195`) and can bind a public interface; nothing prevents it. The collector never reads data back: it only writes. | Partial |

### Denial of service

| ID | Threat | Mitigations | Status |
|---|---|---|---|
| T-D1 | A1 or A2 makes a judgment slow (huge command, nested quotes) so the hook times out | Linear-time parsing, tested for every hostile input and every default pattern under 50 ms (`skills/lsh-rules/SKILL.md:133`, `skills/lsh-rules/test/perf.test.js`); `MAX_TARGETS = 1000` pieces then at least `ask` (`evaluate.js:303`, `:553`); stdin wait 3 s (`evaluate.js:19`); hook timeout 10 s, `onFailure: "block"` on every tool but the read-only ones (section 6, `init.js` `GUARD_GROUPS`). A slow read hook lets the read through: a read cannot destroy, publish or spend, and a hook that answers still refuses `.env*` and secrets. | Mitigated on Claude Code |
| T-D2 | Collector flooded or fed a huge body | Body capped at 16 MiB, then 413 and connection destroyed (`collector.js:8`, `:161-165`). | Partial: no rate limit |
| T-D3 | A dead cost signal leaves the user without a cap | Fail closed: a missing or stale signal denies every tool call (`cap.js:342-357`, `:372-400`); `stale_seconds` at most 300 (`cap.js:14`, `:74`). The price is the denial of service itself, by design (`skills/lsh-cap/SKILL.md:53`). | Mitigated |
| T-D4 | Lock on the statusline state blocks it | Stale lock (5 s) taken over, live lock past 2 s makes the state "NOT written" and calls fail closed after `stale_seconds` (`cap.js:20-21`, `:583-610`, `skills/lsh-cap/SKILL.md:69`). | Mitigated |
| T-D5 | The agent turns the kill switch on by itself | Allowed on purpose: "The agent may still turn the kill switch on" (`skills/lsh-cap/SKILL.md:19`). Only a human lifts it (`default-rules.json:235-240`). | Accepted |
| T-D6 | The `Stop` hook of `lsh-ship-dev` keeps a session running without end, or hangs the session | Relaunch only while the stage is `building`, `proving` or `reviewing`; refused at a gate, at `max_continuations` (20, or the lower value of `.leashr/ship.json`), at the mission cap and at the kill switch (`scripts/hooks/ship-goal.js:38-43`). Any failure, an unreadable state, a stdin that never closes, lets the session stop: exit 0, nothing printed (`scripts/hooks/ship-goal.js:13`, `:74-80`); declared with a 5 s timeout and no blocking on failure (`.claude/settings.json:16-25`). Tests: `scripts/hooks/ship-goal.test.js:70`, `:96`, `:114`, `:127`, `:164`. | Partial: the 20th relaunch is proved by the pure decision table and a replayed real `Stop` entry (`:152`, `:210`), not in a live session (see limit 12) |

### Spoofing and repudiation

| ID | Threat | Mitigations | Status |
|---|---|---|---|
| T-S1 | A5 posts fake `cost.request` events for a session | None: no authentication on the collector; session ids are not secret. | **Open** (O2) |
| T-S2 | A sub-agent passes as the main session to escape per-agent rules | An input with `agent_id` but no `agent_type` is an unknown agent and gets the stricter rules (`evaluate.js:519-531`, `skills/lsh-rules/SKILL.md:42`). | Mitigated |
| T-S3 | The reviewer in CI is steered by text in the PR | Reviewer cannot write or browse (T-E4); its verdict is published by a separate job holding the App token (`lsh-review.yml:555-570`). Residual: it reads untrusted diff text. | Partial |
| T-R1 | A decision is denied later, or events are missing | One journal line per decision, even for refusals and failures; both hooks joined on `tool_use_id` (`skills/lsh-rules/SKILL.md:86-90`, `skills/lsh-audit/SKILL.md:24`); a call decided by fewer hooks than the others is warned (`skills/lsh-audit/SKILL.md:39`). An audit write that fails denies the call (`audit_error`, `evaluate.js:718`, `cap.js:534`). | Partial: the journal is a plain file, an owner of the machine can edit it (T-T3) |

## 6. Failure modes

What happens when Leashr itself breaks. "Closed" means the call is refused.

| Situation | Claude Code | Codex | Cursor | Antigravity |
|---|---|---|---|---|
| Rules file missing, invalid, unknown key, bad regex | Closed (`rules_error`, exit 2) | Closed (JSON deny, exit 0) once the payload is read | Closed (exit 2) | Closed (exit 2) |
| Input unreadable, does not arrive, or the hook times out (a saturated machine) | Closed for writes, commands, MCP and unknown tools (`onFailure: "block"`); **open for the read-only tools** Read, Grep, Glob, LS, NotebookRead (decision of 2026-12-02, #243) | **Open**: exit 2 is not enforced by Codex | Closed (exit 2) | Closed (exit 2) |
| No Node.js on the machine, or no `.leashr/` in the project (a clone that did not keep it) | **Open**: every hook command exits 0 and `SessionStart` says in one line that Leashr is not active and how to turn it on (decision of 2026-12-02, #243) | Not installed by `lsh-init` | Same | Same |
| Node.js and `.leashr/` present, `hook.js` or `evaluate.js` missing or crashing | Closed for writes and commands (`onFailure: "block"`); open for reads | Not measured; no payload is read, so expected open like a `node` that cannot start (#64) | Not measured | Not measured |
| `evaluate.js` itself missing (projects installed before 0.1.11) | Closed (observed with `onFailure: "block"`, `skills/lsh-init/SKILL.md:48`) | Not measured; no payload is read, so expected open like a `node` that cannot start (#64) | Not measured | Not measured |
| `events.js` missing next to the hook | Closed (`runtime_error`, `SKILL.md:77`) | Closed (JSON deny, `SKILL.md:122`) | Closed (exit 2) | Closed (exit 2) |
| Hook not installed at all | Open: nothing runs | **Open: `lsh-init` writes no hook config for Codex, Cursor or Antigravity** (`skills/lsh-init/SKILL.md:87`, `skills/lsh-cap/SKILL.md:76`) | Same | Same |

Fail-open and fail-closed by tool class (Claude Code, decision of 2026-12-02 after #243, where a 16-thread build made every call time out and blocked every tool, reads included): `lsh-init` declares two `PreToolUse` groups that run the same `hook.js`. The read group (matcher `^(Read|Grep|Glob|LS|NotebookRead)$`) has no `onFailure`, so a hook that does not answer in time lets the read through; the other group (matcher `^(?!(Read|Grep|Glob|LS|NotebookRead)$)`, every other tool, MCP and unknown tools included) keeps `onFailure: "block"`. When the hook answers, nothing changes: a read of `.env*` or a secret is refused (exit 2), the kill switch and a reached cap refuse reads too. What a timed-out read can leak is limited to what the agent reads into its own context: it cannot send it anywhere without a command, a web call or an MCP tool, which stay closed. `UserPromptSubmit` has no `onFailure`: a prompt is refused only by a reached cap or the kill switch; a broken cap file or a crash warns and lets the prompt through, and the tool calls that follow fail closed. A machine without Node.js, or a project without `.leashr/`, is not guarded at all (open), on purpose: an open source project must not break a contributor's agent; tampering with `.leashr/` from inside a session goes through the human gates on `.leashr/` first.

Sources for the agent columns: `skills/lsh-rules/SKILL.md:108-113`, `:122`; #52 (last unchecked item), #64. These are measurements on Claude Code 2.1.310, Codex 0.171.0, Cursor 2026.11.19, Antigravity 1.5.14 on Windows (`SKILL.md:108`); other versions and systems are not measured.

Other ways to turn the hooks off, all outside Leashr's control: `disableAllHooks` or another statusline in `.claude/settings.local.json` (`skills/lsh-cap/SKILL.md:64`, `init.js:94-96`), starting the agent in a mode that skips hooks, or running the agent without trusting the folder (`skills/lsh-init/SKILL.md:83`). Leashr reports none of these as an event: when hooks are off, there is no journal line.

## 7. Known limits (accepted, documented)

These are not vulnerabilities; they are the edges of the product. Each has a reference.

1. **Shell is not resolved.** Variables (`$CMD`), aliases, functions, scripts that run a dangerous command inside, and other interpreters are not seen (`skills/lsh-rules/SKILL.md:94`). `ask` on `eval` only. Known open forms: `bash -c --`, `$'...'`, `${IFS}` as separator, `r""m`, `cat <<EOF | bash`, an unquoted heredoc with `$(...)` (#47, still open).
2. **`ask` is not enforced everywhere.** Codex never enforces it; Cursor `preToolUse` does not; Antigravity only in an interactive prompting mode the hook cannot see (`SKILL.md:111-113`). Policy: a risky `ask` becomes `deny`, a read is allowed and audited (`evaluate.js:613-630`, `SKILL.md:115`, #52). The user must add an `allow` rule to permit such an action in these agents. In a non-interactive Claude Code run, `ask` depends on the agent (`SKILL.md:98`).
3. **A request already sent cannot be cancelled.** The cap is checked before each tool call and each prompt. Text being generated, the refused call and background requests still cost: +16 % over a $0.03 cap, 2 to 4 requests (`skills/lsh-cap/SKILL.md:61`, measured in a private note, not published). One-request lag on the cost signals (`:62`).
4. **The cost is an estimate** by Claude Code at list price, not an invoice (`skills/lsh-cap/SKILL.md:31`).
5. **Agents other than Claude Code have no cost signal.** With a cap set, their tool calls are refused (`signal_missing`); the cap only serves Claude Code (#64; `skills/lsh-cap/SKILL.md:74-76`). Product decision pending (#64).
6. **Hooks of other agents are not installed by `lsh-init`** and some failure cases are not enforced by Codex (section 6, #52, #64, #96).
7. **Rules are regular expressions on text.** `SQL` inside a script file, a command built at run time, an MCP tool that writes under a name without a write word, and `PowerShell` for the review agent are not seen (`skills/lsh-rules/SKILL.md:36`, `:41`).
8. **Analysis limit:** more than 1000 distinct pieces in one command gives `ask`, not a full read (`SKILL.md:135`).
8b. **Auto mode trusts Claude Code on rules of doubt** (0.1.10). In Claude Code auto mode, an `ask` marked `"auto": "defer"` (`eval`, a command in a variable, `sudo`, production, `rm -r`, git discards) is left to Claude Code's own judgment and journaled with `decided_by: "auto-mode"`; it is not shown to a human. Human gates (`.leashr/`, caps, publication, data loss) and every `deny` are unchanged (`skills/lsh-rules/references/rules-format.md:13`). Only `claude` payloads with `permission_mode: "auto"` and an `ask` that is not human are deferred (`skills/lsh-rules/scripts/evaluate.js:950-955`, `:1015-1017`); `auto` is accepted on an `ask` rule only, as `"defer"` (`evaluate.js:51`). Tests: `skills/lsh-rules/test/rules.test.js:77`, `:88`, `:99`, `:105`, `:112`, `:122`.
9. **Default rules come with the runtime.** Since 0.1.11, `rules.json` holds only the user's changes (`"extends": "leashr-defaults"`) and the defaults are read from `.leashr/bin/default-rules.json`, replaced by `--update-runtime`. A file written before 0.1.11 is migrated once by `--update-runtime`: kept rules unchanged, no ask or deny weakened, an absent allow default stays off, a backup is kept; any doubt keeps the complete file, which then lacks newer defaults until `rules.js merge-defaults --write` runs (`skills/lsh-rules/scripts/rules.js` `toOverlay`).
10. **Defaults allow a short list of read-only commands and defer the rest** to the agent's own permissions (`default-rules.json:282-288`, `"default": "defer"` at `default-rules.json:3`). Leashr is additive to the agent's permissions, never a replacement.
11. **The kill switch can be turned on by the agent** (T-D5).
12. **The `Stop` hook of `lsh-ship-dev` is bound to the first session that stops, and its marker is a local file.** Another parallel session is not relaunched in its place, but a process that can write `.leashr/` can arm or disarm the marker; the hook is an aid against stopping too early, not a barrier (`scripts/hooks/ship-goal.js:38`, `:69`; decision 8 of the lsh-ship design spec (private)). The 20th relaunch in a real session is not proved: it was never run in a loop on purpose (instruction of 2026-11-24), only simulated and replayed on a real `Stop` entry (`scripts/hooks/ship-goal.test.js:70`, `:210`).

## 8. Threats not covered (to decide)

| ID | Gap | Evidence | Suggested follow-up |
|---|---|---|---|
| O1 | Nothing asks before the agent edits `.claude/settings.json` (hooks, permissions, statusline) or `.claude/settings.local.json`; one edit removes every hook | Measured 2026-11-23, see T-T2 | Decided 2026-11-24: a default `ask` rule (not `deny`) on `.claude/settings*.json` for edit tools and shell writes, with a case in `cases.json` (tracked in #131; it changes default rules and `runtime-hashes`) |
| O2 | The journal, the state files and the collector have no integrity or authentication; a local process can forge spend or events | `events.js:45-49`, `collector.js:144-176` | Decide whether A5 is in scope. If yes: signed or hash-chained journal, collector token. If no: say it in the public docs. |
| O3 | A cloned repository's `.leashr/` and `.claude/settings.json` are trusted as the user's | `skills/lsh-rules/SKILL.md:97`; Claude Code's folder trust is the only gate (`skills/lsh-init/SKILL.md:83`) | Document: review `.leashr/` and `.claude/` of any repository before trusting the folder |
| O4 | Anyone with write access to the repository can make the CI reviewer run with the review secret, within a per-run budget | `lsh-review.yml:153`, `:552` | Accept (private repository, one maintainer) or require approval; revisit when the repository is public and has contributors (#79) |
| O5 | `.mission/` journal not git-ignored by `lsh-init` | `init.js:229-232` | Decide: ignore it, or document why it is committed (it is the cost attribution source) |
| O6 | No telemetry policy or test yet; hosted dashboard ingestion will need its own model | #86, #87 | Extend this document when the dashboard exists |
| O7 | Public repository hygiene: secret scan of history and export, private vulnerability reporting, branch protection | #85, #121, #79, #84 | Tracked in those issues |
| O8 | Prompt injection itself is not detected: Leashr never reads prompts or tool results | `skills/lsh-cap/SKILL.md:57` (prompt hook checks the cap only) | By design: Leashr limits the damage of an injected agent, it does not prevent the injection |
| O9 | A hostile user of the machine (A6), malware of the same user, a compromised agent binary or Node.js | Out of scope in #84 | None |
| O10 | A tool call that never goes through a hook (agent features without a hook event) | Not measured | A test per agent and tool category is the proof (`lsh-prouver-hook`) |
| O11 | The CI trigger of `lsh-ship-dev` by label (`ship`, `ship:approved`, phase P3 of the lsh-ship design spec (private)) is not built: when it is, the label becomes a way to start a run with the write token, and anyone who can label can start one | lsh-ship design spec, private (CA-20 to CA-26, not started) | Build it with the maintainer-only label check and the per-slug `concurrency` of CA-24, then add the line to T-E7; until then nothing in CI starts a run |

## 9. Maintaining this document

Change it with the code: a new default rule, a new hook, a new workflow or a new outside connection needs a line here. Run `node skills/lsh-rules/scripts/rules.js test` (273 cases at the time of writing) before claiming a rule covers a threat. Review the document against the code with `lsh-relire` before each public release (#84).
