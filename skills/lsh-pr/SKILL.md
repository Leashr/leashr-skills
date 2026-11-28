---
name: lsh-pr
description: Open or update a pull request whose body is built from evidence, a short section for the reviewer that says mergeable or not, a dated update line, linked issues, each acceptance criterion ticked only when its proof passed, the independent review verdict and the measured cost (or not measured, never 0). Use when the user asks to open the PR, prepare the pull request, update the PR body with proofs, or link the issues to a branch.
compatibility: Requires Node.js 24 or later (tested on 24.14), the lsh-prd skill next to it (same plugin), and the GitHub CLI gh to open the pull request. The body is plain markdown and works with any host.
---

# lsh-pr

The body says what was proven, not what was intended. Its first line answers the only question a busy reviewer has: can I merge this, and if not, what do I read.

## Steps

1. Inputs: the approved PRD (`specs/<slug>.md`), the proof (`lsh-prove ... --out .ship/<slug>/proof.json`), the review (`lsh-review ... --out .ship/<slug>/review.json`) if there is one, the issues, and a measured cost if there is one: `lsh-cost` (`report.js --mission <slug> --json`) or the `total_cost_usd` of a `claude -p` run. No measure: leave `--cost-usd` out, the body says "Not measured."
2. Build and check the body:
   ```sh
   node scripts/pr.js body --prd specs/<slug>.md --proof .ship/<slug>/proof.json --review .ship/<slug>/review.json --issue 12 --closes --out .ship/<slug>/body.md
   node scripts/pr.js check .ship/<slug>/body.md --prd specs/<slug>.md --proof .ship/<slug>/proof.json
   ```
   `body` refuses a proof run on another version of the PRD and a cost of 0. `check` refuses a ticked box without a passing proof, a reviewer section over 5 lines or without "Mergeable" / "Not mergeable" first, a missing CA, a missing `Updated YYYY-MM-DD.` line.
3. Push the branch (never the default branch), then open the pull request as a draft until the proof and the review are green:
   ```sh
   gh pr create --draft --base <base> --head <branch> --title "<PRD title>" --body-file .ship/<slug>/body.md
   node scripts/pr.js record --url <the URL gh printed> --prd specs/<slug>.md
   ```
   `record` appends a `pr.opened` event to the audit journal. When proof and review change, rebuild the body (the date moves) and `gh pr edit <n> --body-file ...`; `gh pr ready <n>` once mergeable.
4. Link the issues: `Closes #n` only when the PR delivers the whole issue, otherwise `Refs #n`. Comment on the issue only for a decision the user must take; the PR body carries the proofs.

## Rules

- Ask before the first push of a branch and before opening the pull request if the user has not already asked for it. Never push to the default branch, never force-push, never merge: merging is the user's gate.
- The PR body is the only place for proofs: no extra report file.
- Use the project's language for the title if its history uses one; the generated body is in English.
