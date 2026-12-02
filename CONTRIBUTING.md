# Contributing to Leashr

Thanks for helping. Leashr is governance for coding agents: permission hooks, cost tracking, caps, audit. The skills live in `skills/`, the measurements in `bench/`.

By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Security vulnerabilities do not go in public issues: see [`SECURITY.md`](SECURITY.md).

## Before you start

- Search existing issues first.
- For anything larger than a small fix, open an issue and agree on the scope before writing code.
- One change per pull request.

## Setup

Skills need Node.js 24 (the version CI uses) and no dependencies: nothing to install.

```sh
git clone https://github.com/Leashr/leashr-skills.git
```

Run the commands below from the root of the clone.

## Conventions

- JavaScript, no TypeScript.
- Skills have zero dependencies (Node standard library only).
- Skills follow the Agent Skills format: `skills/<name>/SKILL.md` with frontmatter, validated by `scripts/validate-skills.js`.
- Never put a secret in code, logs or the audit journal.
- Match the style of the surrounding code. Do not reformat unrelated lines.

## Run the checks

These are the checks CI runs (`.github/workflows/ci.yml`) on Linux and Windows for every pull request, and on macOS too after each merge to `main`. Run them before opening a pull request:

```sh
for s in skills/lsh-*; do (cd "$s" && node --test); done
node scripts/validate-skills.js
node skills/lsh-rules/scripts/rules.js test
node --test "scripts/*.test.js"
node scripts/readme-check.js
```

A change that adds or alters behavior needs a test that fails without it. A hook or a rule that blocks something needs a case showing it blocks, one showing it allows the safe variant, and one for the failure path.

## Pull request flow

1. Fork the repository and create a branch from `main`. Nobody pushes directly to `main`.
2. Make small commits with clear messages. Do not rewrite shared history.
3. Open a pull request using the template: summary, linked issues (`Closes #n` or `Refs #n`), proof, what is not proven.
4. Keep the pull request description up to date: edit the "Updates" section with a dated line instead of stacking comments.
5. Every unproven item is either proven or tracked in a new issue linked from the pull request.
6. A pull request is merged only after CI is green and a review is confirmed.

Do not tick a box without proof, and do not close an issue without agreement from a maintainer.

## Automated review

Pull requests are read by an automated reviewer (`.github/workflows/review.yml`). It is advisory: it never approves, merges or blocks anything, and its `review` status is not a required check.

- **What it does.** A model reads the diff, the title and description, and the files the pull request touches (at most 12 files, 800 lines each, as they are in the base branch), and posts one comment that it updates on every new commit. The first line is a marker, `<!-- leashr-review verdict=<ok|fix|human> model=<model> head=<sha> -->`. `ok` means nothing to fix, `fix` means at least one verified problem, `human` means a maintainer should look closely (workflows, permissions, rules, release path, or the reviewer could not decide).
- **What it cannot do.** It is a single request to the model, with no tool: no shell, no network, no write. The code of the pull request is never checked out or run, the script that runs comes from the base branch, and the title, description and diff are treated as untrusted data. Its token cannot push or merge. The diff is cut at 300 KB and when the input is estimated to cost more than 1 USD, the call is skipped.
- **When it runs.** On pull requests opened from a branch of this repository (not from a fork, not drafts), when they are opened, updated, marked ready for review or reopened. It does nothing, and does not fail, when the review secret is not set.
- **Pull requests from forks.** They are not reviewed automatically, because a fork must never reach the review secret. A maintainer who has read the diff runs the workflow by hand: Actions, `review`, Run workflow, with the pull request number (or `gh workflow run review.yml -f pr=<number>`). Only maintainers can start it.
- **Your part.** The review does not replace the CI checks above or a human review: a green `ok` is not an approval.

## Releases

There are two levels of release. npm only accepts three numbers, so the version carries the level: the tens digit of the last number counts stable releases, the units count patches.

| Level | What it is | Version | Release title | First line of the notes |
| --- | --- | --- | --- | --- |
| Stable | A release that may change what the rules block or allow, or add a capability | `0.1.1`, `0.1.10`, `0.1.20`, then `0.2.0` | `v0.1.10 (stable)` | `Release type: stable` |
| Patch | A correction, a documentation change or a check that does not change what the rules block | `0.1.2` to `0.1.9`, `0.1.11` to `0.1.19` | `v0.1.2 (patch)` | `Release type: patch` |

- `0.1.1` is the first stable release of the `0.1` line, `0.1.10` the next one, then `0.1.20`. `0.2.0` is the release that connects the agent to the hosted dashboard.
- A fix that changes what the rules block or allow is a stable release, not a patch.
- A stable release must not do worse than the previous one on the published bench.
- The tag is `v<version of package.json>` and points to a commit of `main`. The release workflow publishes the package with provenance, then opens a draft GitHub Release from the CHANGELOG section. A maintainer completes the draft and publishes it.

Release notes use this template, in this order:

1. `Release type: stable` or `Release type: patch`.
2. **Highlights**: two or three lines.
3. **Install or upgrade**: the command, for example `npx leashr@<version> init`.
4. **Verify what you install**: `npm view leashr@<version> dist.attestations` and `npm audit signatures`.
5. **Known issues**: what is not fixed, or "None known".
6. **What changed**: the CHANGELOG section.
7. **Full changelog**: the comparison with the previous tag, generated by GitHub, and the pull requests grouped by label (`area: rules`, `area: plugins`, `area: cli`, `area: docs`, `area: release`, `bug`, `enhancement`).

## Triage

We acknowledge a pull request or an issue within 7 days and triage it within 14 days. Support happens in GitHub issues and pull requests; there is no other channel.

## License

The repository is licensed under the Apache License 2.0, see [`LICENSE`](LICENSE). Unless stated otherwise, contributions are accepted under the same license.
