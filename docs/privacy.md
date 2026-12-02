# What leaves your machine

Status: 2026-11-25, written from the code of `skills/lsh-sync/` (issue #86). Every guarantee below names the test that proves it, and `skills/lsh-sync/test/privacy-doc.test.js` fails if a named test disappears or if the inventory stops matching `skills/lsh-sync/scripts/wire-format.json`. A statement without a test is not in this file.

Scope: the local agent (open source) and `lsh-sync`, the only component that talks to the hosted dashboard. Not covered here: the website (waitlist, logs) and the hosted dashboard itself (storage, retention, subprocessors). Those are in the privacy policy of the website.

## Nothing leaves by default

`lsh-sync` sends nothing until you run `link` for a repository, with an address you give (`--endpoint`, no default). `unlink` removes the link. Without a link, `push` opens no network connection.

The autopilot of `lsh-rules` has an optional model judge: only when `"judge"` is set in `.leashr/rules.json` and `ANTHROPIC_API_KEY` is in the environment, the text of a command whose effect it cannot read (cut to 2000 characters, secrets masked as in the journal) is sent to the Anthropic API, `https://api.anthropic.com/v1/messages`. That address is built in: a `rules.json` (one committed by a repository included) cannot send the key or the command anywhere else, and a `"url"` other than that one disables the judge (the journal says why, and a human is asked). Without both, it makes no call.

## What is sent after `link`

Level 1, "metrics only". Each event carries these common fields: `event_id`, `ts`, `type`, `mission`, `session`, `agent`, `agent_id`, `source`. Then, per type:

<!-- inventory:start -->
| Type | Fields sent |
|---|---|
| `cost.request` | `model`, `effort`, `tokens_in`, `tokens_out`, `tokens_cache_read`, `tokens_cache_write`, `cost_nusd`, `request_id` |
| `mission.started` | `title` |
| `mission.ended` | `started_at` |
| `mission.session` | none |
| `guard.allowed`, `guard.asked`, `guard.denied`, `guard.deferred` | `tool`, `tool_kind`, `rule`, `decision`, `decided_by`, `duration_ms` |
| `cap.warned`, `cap.reached`, `cap.denied` | `tool`, `hook`, `rule`, `decision`, `decided_by`, `scope`, `mission_spent_usd`, `day_spent_usd`, `duration_ms` |
<!-- inventory:end -->

These types stay local: `cost.metric`, `cap.deferred`, `cap.set`, `cap.kill_on`, `cap.kill_off`, `tool.failed`, `agents.sync`, `merge.decision`. A field that is not in the table is never sent, even if the local journal holds it (for example the command, the reason of a decision, the note of a mission, the account e-mail, the prompt).

The mission `title` is free text typed by you. It is the only free text you type that leaves, 120 characters at most (the mission slug you choose, `agent` and `rule` are also strings, and are filtered like every other string).

## Guarantees and their proofs

<!-- proofs:start -->
| Guarantee | Proof (file, then test name) |
|---|---|
| No connection is opened without `link` | `skills/lsh-sync/test/privacy.test.js` : `CA-20 without link, push opens no network connection` |
| Only the fields above are sent; e-mail, account id, prompt, command, reason, note and unknown fields never are | `skills/lsh-sync/test/privacy.test.js` : `CA-20 no sensitive name or value in the bytes sent` |
| The address is required and must be https (http only for localhost); the token is read from stdin, never from an argument | `skills/lsh-sync/test/sync.test.js` : `CA-17 link: --endpoint is required, no default` and `CA-17 link refuses a token given as an argument and a public http address` |
| The token is stored in `~/.leashr/credentials` and `status` shows only its prefix | `skills/lsh-sync/test/sync.test.js` : `CA-17 link (real CLI, token on stdin) writes ~/.leashr/credentials, status hides the token, unlink removes it` |
| The autopilot judge makes no call without `"judge"` and a key | `skills/lsh-rules/test/autopilot.test.js` : `CA-27: an unknown effect goes to the auto mode classifier, else to a configured judge, else asks; each is journaled` |
| The judge sends the key only to the Anthropic API, and the command with its secrets masked | `skills/lsh-rules/test/autopilot.test.js` : `review #241: a rules.json cannot send ANTHROPIC_API_KEY elsewhere, and the action sent to the judge is redacted` |
| The agent's own rules refuse to read the credentials file | `skills/lsh-rules/scripts/cases.json` : `cat leashr credentials` |
| Types kept local are not sent | `skills/lsh-sync/test/sync.test.js` : `CA-18 push: attribution by mission.session, duplicates dropped, cost in nano-dollars, local-only types not sent` |
| A line still being written is not sent | `skills/lsh-sync/test/sync.test.js` : `CA-18 an incomplete line (being written) waits for the next push` |
| E-mails are masked in every sent string | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 emails are masked` |
| Strings that are not e-mails (`@scope/pkg`, `user@host`) are left alone | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 limit cases: what is not an email stays` |
| Tokens (GitHub, OpenAI-style, Slack, AWS, npm, Google, JWT, Leashr) are masked | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 tokens of every known family are masked` |
| A password inside a URL is masked | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 credentials inside a URL are masked before the email rule runs` |
| Paths under a home directory (`C:\Users\x`, `/Users/x`, `/home/x`) are masked whole | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 absolute paths containing a user name are masked, whatever the separators` |
| Windows drive paths are masked; web URLs and relative paths are not | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 other Windows drive paths are masked, URLs and relative paths stay` |
| The filter covers every string field, not only the title | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 toWire masks every string field, not only the title` |
| The title is masked before it is cut to 120 characters | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 title: an email straddling the 120-character cut is masked, not half-kept` |
| End to end, the bytes received by a host contain no e-mail, token or home path | `skills/lsh-sync/test/pii-filter.test.js` : `CA-23 end to end: the bytes received by the host carry no email, token or home path` |
| Deleting the dashboard account deletes the organization and its events | `site/tests/account.test.mjs` : `CA-22 le bouton supprime le compte : 0 ligne de l'organisation, sessions fermées, jeton refusé` |
<!-- proofs:end -->

## Limits, stated plainly

- The filter is pattern based. It knows the token families listed in `skills/lsh-sync/scripts/privacy.js` and `redact()` of `skills/lsh-sync/scripts/events.js`; an unknown token format in a free-text title is not detected. The only free text sent is the title.
- A Unix path outside `/home` and `/Users` is not masked; no field allowed at level 1 carries a path.
- A user name or folder name may contain spaces (`C:\Users\Jean Dupont\app`). To mask it whole, the words after a space are taken as part of the name when a punctuation mark or the end of the text follows, so `fix /home/jdoe bug` and `fix /home/jdoe bug, merci` both become `fix [PATH]`: text is lost, nothing leaks. Test: `CA-23 known limit: words after a user name are masked with it when punctuation or the end follows`.
- When plain words follow a spaced name and no punctuation closes it, the filter cannot tell the name from the sentence: `open /home/Jean Dupont now see /tmp` becomes `open [PATH] Dupont now see /tmp`, so the words after the first one of the name are sent. Test: `CA-23 known limit: a spaced user name followed by plain words keeps the words after its first one`.
- A bare user name, outside a path, is not masked: a mission slug may legitimately contain it.
- Masking changes the value, not the event: the metric (cost, duration) is still sent.
- Level 2 (excerpts) does not exist. Apart from the optional autopilot judge above, nothing in the code sends prompt or command content.
