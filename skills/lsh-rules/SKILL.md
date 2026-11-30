---
name: lsh-rules
description: Write, check and test permission rules (allow, ask or deny per command or path) that run as a PreToolUse hook and block dangerous agent actions. Use when the user wants to block or allow a command, add a guard rule, prove that a rule blocks, or debug a denied or blocked tool call. Not for reading past decisions (lsh-audit) or spend limits (lsh-cap).
compatibility: Requires Node.js (tested on 24.14). Hook tested end to end with Claude Code 2.1.310, Codex 0.171.0, Cursor CLI 2026.11.19 and Antigravity 1.5.14.
---

# lsh-rules

Rules live in the project, in `.leashr/rules.json`, versioned with the code. `scripts/evaluate.js` applies them before each tool call. `lsh-init` installs a copy of it as `.leashr/bin/evaluate.js` and declares the hook.

## Rules file

```json
{
  "version": 1,
  "default": "defer",
  "rules": [
    { "id": "deny-git-force-push", "decision": "deny", "tool": "Bash",
      "command": "\\bgit\\b.*\\bpush\\b.*(?:[\\s\"']--force(?![-\\w])|[\\s\"']-[a-zA-Z]*f[a-zA-Z]*\\b|[\\s\"']\\+\\S)",
      "quoted": "ignore",
      "reason": "Force push rewrites shared history." },
    { "id": "deny-secret-files-tools", "decision": "deny", "tool": "Read|Edit|Write",
      "path": "(?:^|/)\\.env(?!\\.example$)(?:\\.[\\w.-]+)?$" }
  ]
}
```

Fields of a rule: `id`, `decision` (`allow`, `ask`, `deny`), `tool`, and one of `command`, `path` or `content`; optional `agent`, `reason`, `quoted`, `flags`. Any other key is an error. Full field reference, the bundled defaults and the per-agent rules: [references/rules-format.md](references/rules-format.md).

## Evaluation order

A shell command is split into segments and each is judged as the shell reads it. The most restrictive matching rule wins per segment (`deny` over `ask` over `allow`); a segment no rule matches takes `default`; the call takes the most restrictive segment. Splitting, normalisation and side effects: [references/evaluation-order.md](references/evaluation-order.md).

## Commands

Run from the skill folder, or point to it:

- `node scripts/rules.js check [--rules <file>]`: validate a rules file.
- `node scripts/rules.js test [--rules <file>] [--cases <file>]`: replay the dangerous-case table (`scripts/cases.json`: destructive, git, secrets, production, bypass, benign, per agent, invalid input, stdin timeout) through the real hook script. A case with `"agent": "lsh:review"` is sent as that sub-agent (`agent_type` and `agent_id` in the input); the audit check then also verifies the `agent` of each event. Prints PASS or FAIL per case and checks there is exactly one audit event per decision. Exit 1 on any failure. Without `--rules` it uses `.leashr/rules.json` of the current folder, else the bundled defaults. Run it after every rule change.
- `node scripts/rules.js merge-defaults [--rules <project>/.leashr/rules.json] [--dry-run | --write]`: brings a project's rules up to the bundled defaults without losing yours. Each default rule is `current`, `outdated` (a version Leashr shipped earlier, listed by hash in `scripts/default-rules-history.json`: replaced), `missing` (added) or `modified` (differs from every shipped version: it is yours, kept). Rules with other ids are kept untouched. Without `--write` nothing is written (dry run). Before writing, the merged file is replayed through the project's installed hook `.leashr/bin/evaluate.js`: an older copy that cannot read a new key (`agent`, `quoted`) would deny every call, so the merge is refused until `lsh-init --update-runtime` has run. `--write` keeps the previous file as `rules.json.user-backup`; run `rules.js test --rules <file>` afterwards. The default rule `ask-leashr-rules-merge` asks a human before an agent runs it with `--write`, whatever the order of the arguments or the line breaks. Maintainers: when a default rule changes, append its new hash to `default-rules-history.json` (the test prints it).
- Hook: `node .leashr/bin/evaluate.js --project <dir> [--rules <file>] [--events <file>] [--stdin-timeout-ms 3000]`.

## Hook contract

Input: the PreToolUse JSON on stdin (`tool_name`, `tool_input`, `session_id`, `agent_id`, `agent_type`, `cwd`). Observed on Claude Code 2.1.310: inside a sub-agent the input has `agent_id` and `agent_type` (`lsh:review` for a plugin agent), in the main session neither.

| Decision | Output |
|---|---|
| deny | exit 2, reason on stderr |
| ask | exit 0, `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask",...}}` |
| allow | exit 0, same JSON with `allow` |
| defer | exit 0, no output |

Fail closed, always as a `deny` with the cause:
- rules file missing, unreadable, invalid JSON, wrong version, bad regex, unknown key (`rules_error`);
- stdin not a JSON object with `tool_name` (`invalid_input`);
- no complete input within the stdin timeout (`timeout`);
- audit trail not writable (`audit_error`);
- bad hook option (`invalid_options`), `events.js` missing or broken next to the hook (`runtime_error`, not audited: the journal code is what failed);
- unexpected crash (`crash`).

The payload is parsed before anything else is judged, so each of these refusals is given in the format the agent enforces (on Codex a JSON deny with exit 0, see "Other agents"). Only when the input itself is unreadable or does not arrive is the agent unknown: then the refusal is exit 2.

`lsh-init` declares the hook with `timeout: 5` and `onFailure: "block"`. Observed on Claude Code 2.1.310: a hook that hangs past its timeout blocks the call with `onFailure: "block"`.

The `lsh-cap` hook runs next to this one on every call, with the same contract (deny in the form the agent enforces, defer = no output) and the same audit format; any deny wins. `lsh-audit` joins both decisions of a call on `tool_use_id`.

## Audit trail

One line per decision in today's journal file `.mission/events/YYYY-MM-DD.jsonl`, even for refusals and failures:
`ts, mission, slug, type, model, effort, tier, tokens_in, tokens_out, cost_usd_est, source` (cost and model fields are `null` here), plus `session, agent` (`agent_type` of a sub-agent, `main` in the main session, `null` for a sub-agent without type, then `agent_unknown: true`)`, agent_id, tool_use_id, tool, target, rule, decision, decided_by (rule|default|rules_error|invalid_input|timeout|audit_error), reason, duration_ms`.
`type` is `guard.denied`, `guard.asked`, `guard.allowed` or `guard.deferred`. `target` is the command or path (the path for a `content` rule, never the written text) with secrets masked by the shared `events.js` (private key blocks, `aws_secret_access_key` values, bearer tokens, `Authorization`/`Cookie`/`X-*-Token|Key|Auth` headers, `*TOKEN*=`/`*SECRET*=`/`*_KEY=` values, `--password`/`--token`/`--secret-access-key` style flags, `-u user:pass`/`--user user:pass`, `sk-`, `sk_live_`, `sk_test_`, `ghp_`, `xox*-`, `AKIA`, URL credentials) and cut at 300 characters. Read it with `lsh-audit`. The mission is the one the session is bound to (`attribution: "session"`); a session not yet bound takes `OTEL_RESOURCE_ATTRIBUTES` (`leashr.mission`), else `.mission/current.json`, and is bound to it (see `lsh-mission`).

## Limits

- A guard rail, not a sandbox. Not resolved: variables (`$CMD`), aliases, shell functions, scripts that run a dangerous command internally, other interpreters (`node -e`, `python -c`) beyond the [recursive deletes](references/rules-format.md) and the shell commands their code spells out. The default rules only ask on `eval`.
- Splitting is quote-aware (a quoted `;` or `|` does not split). With unbalanced quotes it splits everywhere (fails safe). An unquoted mention (`echo git push --force`) is still refused: only quoted text is treated as text.
- Known false positive of `deny-code-recursive-delete`: a quoted word without a space is still read, so a search or an edit that spells a call (`sed -i 's/shutil.rmtree(p)/safe_rmtree(p)/' f.py`, `grep -rn 'rmtree(path' .`) is refused. Kept on purpose: the same spelling is how `python -c "__import__('shutil').rmtree('/srv')"` runs. Both are cases of `rules.js test` (family `limits`).
- `--force-with-lease` and `--force-if-includes` are allowed by `deny-git-force-push`; `--force`, `-f`, `+refspec` (also quoted) stay denied, and so does `--force-with-lease ... --force`.
- An existing `.leashr/rules.json` is yours: `lsh-init` never rewrites it. Projects that installed an earlier version keep the old `deny-git-force-push` pattern (it refuses `--force-with-lease`) and lack the rules added since. `lsh-init --update-runtime` lists one line per default rule that is missing, outdated or modified; `rules.js merge-defaults` merges them (see Commands).
- `ask` in a non-interactive Claude Code run (`claude -p`) depends on the agent's handling of a prompt it cannot show. On Codex, Cursor and Antigravity an `ask` is never sent: see "Ask policy" in [references/other-agents.md](references/other-agents.md).

## Other agents

Targets: Claude Code, Codex, Cursor, Antigravity (`agy`). Payload shapes, what each agent enforces, the ask policy and the tool-name tables are in [references/other-agents.md](references/other-agents.md). On Codex, Cursor and Antigravity an `ask` is never sent (ask policy, same file).
