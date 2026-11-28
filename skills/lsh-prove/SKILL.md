---
name: lsh-prove
description: Replay the Verify line of every acceptance criterion of an approved PRD and produce a CA to evidence table (pass, fail, unproved, or refused by the project rules) with exit codes and the tail of each output, secrets masked. Use when the user asks to prove the criteria, check that a phase is done, rerun the acceptance tests, or fill the proof table of a pull request.
compatibility: Requires Node.js 24 or later (tested on 24.14) and the lsh-prd skill next to it (same plugin). Works with any agent that can run a shell command.
---

# lsh-prove

Evidence, not opinion: each `- **CA-xx** ... Verify: \`<command>\`` line of the PRD is run as written, in the project folder, and its exit code decides. This skill never edits code and never marks a criterion as passed by reading it.

## Run

```sh
node scripts/prove.js run specs/<slug>.md [--phase P1] [--only CA-01,CA-03] [--out .ship/<slug>/proof.json]
```

- `pass`: exit 0. `fail`: any other exit, a timeout (`--timeout-ms`, default 300000), or an exit 0 after the runner reported zero tests (`ℹ tests 0`, `# tests 0`, `Tests: 0 total`). Not detected: `node --test --test-name-pattern=<x>` that matches no test still counts the file and exits 0; that is why `lsh-review` asks for a test that fails without the code. `unproved`: `Verify: manual, ...`, or the project's rules asked for approval. `denied`: the project's rules refused the command, which is not run.
- The same command shared by several CA runs once (`same run as above`).
- Output tails (6 lines, 500 characters) go through the same secret masking as Leashr's audit journal.
- Only an `approved` PRD is run: its commands were read by the user at the approval gate. `--allow-draft` runs a draft anyway; use it only when the user asks.
- Exit codes: 0 all pass, 1 a fail or a denial, 3 nothing failed but something is unproved, 2 usage error or a PRD that does not lint.
- `node scripts/prove.js table <file.json>` prints the markdown table again (for `lsh-pr`).

## Governance

If the project has Leashr installed (`.leashr/bin/evaluate.js`, written by `lsh-init`), every command is first submitted to the same rules as an agent's Bash call, and the decision is written to the audit journal. Without it, commands run with the rights of the current shell: read them before running a PRD you did not write. Each run also appends a `prove.result` event (counts per status, PRD sha256) to `.mission/events/<day>.jsonl`.

## How to use the result

- A `fail` goes back to whoever implements the phase with the CA id, the command and the output tail. Do not change the `Verify:` command to make it pass: that is a PRD change and goes back to the approval gate.
- An `unproved` stays written as unproved in the pull request, never ticked.
- A criterion that cannot be checked by a command in this project (browser rendering, a third-party service) stays `manual`: this skill ships no browser. If the project has one (Playwright, a screenshot script), put that command in `Verify:`.
