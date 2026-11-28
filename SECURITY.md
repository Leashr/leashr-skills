# Security policy

Leashr is a set of permission, cost-cap and audit hooks for coding agents. It is a guard rail, not a sandbox. Read the [threat model](docs/threat-model.md) first: it lists what Leashr protects, what it does not, and the known limits that are not treated as vulnerabilities.

## Supported versions

| Version | Supported |
|---|---|
| 0.x (latest release) | Yes |
| Anything older than the latest 0.x release | No: update first |

Leashr is pre-1.0: only the latest 0.x release receives fixes.

## Reporting a vulnerability

Do not open a public issue for a vulnerability.

Use GitHub private vulnerability reporting: the **Security** tab of the repository, then **Report a vulnerability**. This is the only channel: there is no email address.

Please include the Leashr version, the agent and its version (Claude Code, Codex, Cursor, Antigravity), the operating system, the rules file if relevant, and the smallest input that shows the problem (a hook payload and the command). Never put real secrets in a report: replace them with fake values.

## What happens next

- Response times: we acknowledge a report within 7 days and triage it within 14 days. No fix delay is promised.
- Disclosure: coordinated. We ask you not to disclose publicly before a fix is released or a delay agreed with you.
- No bug bounty (out of scope for #84).

## Scope

In scope, if it works against the default rules and the documented behaviour of the skills:

- a command or file path that a default `deny` rule is documented to refuse, and that the hook allows, in a form not already listed under known limits;
- a hook that fails open when it is documented to fail closed (see "Failure modes" in the threat model);
- a way for the agent to raise or lift a spending cap, turn off the kill switch or edit the rules, journal or hook runtime without the `ask` the default rules put in front of it;
- a secret that reaches the audit journal or any output of `lsh-audit` unmasked, in a format the masking list claims to cover;
- `lsh-init` writing outside its `--target`, or overwriting a file it documents as kept;
- a way to make the `lsh-cost` collector or a hook run attacker-controlled code.

Out of scope:

- the known limits listed in the threat model, section 7 (shell obfuscation not yet handled, `ask` not enforced by some agents, a request already in flight, agents other than Claude Code and their missing cost signal). A new bypass of the same kind is welcome as a normal issue, not a private report, unless it defeats a default `deny` in an obvious way;
- an attacker who already controls the user account or the machine (see "Attackers" in the threat model);
- vulnerabilities of the coding agents themselves, of Node.js or of GitHub Actions: report them to their vendors;
- the hosted dashboard and the marketing site: not covered by this policy until they ship.
