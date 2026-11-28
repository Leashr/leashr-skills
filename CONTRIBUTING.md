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
git clone https://github.com/leashr/leashr-skills.git
```

Run the commands below from the root of the clone.

## Conventions

- JavaScript, no TypeScript.
- Skills have zero dependencies (Node standard library only).
- Skills follow the Agent Skills format: `skills/<name>/SKILL.md` with frontmatter, validated by `scripts/validate-skills.js`.
- Never put a secret in code, logs or the audit journal.
- Match the style of the surrounding code. Do not reformat unrelated lines.

## Run the checks

These are the checks CI runs (`.github/workflows/ci.yml`) on Linux, macOS and Windows. Run them before opening a pull request:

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

## Triage

We acknowledge a pull request or an issue within 7 days and triage it within 14 days. Support happens in GitHub issues and pull requests; there is no other channel.

## License

The repository is licensed under the Apache License 2.0, see [`LICENSE`](LICENSE). Unless stated otherwise, contributions are accepted under the same license.
