---
name: lsh-quota
description: Show how much of the Claude subscription quota (5-hour and 7-day rate limit windows) is used and remaining, when it resets, and a linear projection from the use observed in the current window - only from recorded rate_limits samples, printing n/a when there is no signal. Use when the user asks how much quota is left, whether they will hit the limit before the reset, how fast the quota is going, or when it resets.
compatibility: Requires Node.js (tested on 24.14). Samples come from the Claude Code statusline (interactive sessions); tested with Claude Code 2.1.310 only.
---

# lsh-quota

`node scripts/quota.js [--dir <project>] [--flukx <file>] [--min-minutes 10] [--now <iso>] [--json]`

## Signals

| Signal | Status |
|---|---|
| Statusline input `rate_limits` (`five_hour`, `seven_day`, each `used_percentage` and `resets_at` in epoch seconds) | used. Observed: absent from the first statusline call, present after the first API response, with a Max subscription; interactive sessions only. The `lsh-cap` statusline appends a sample to `.leashr/state/quota.jsonl` each time a value changes |
| `flukx-quota.json` (`--flukx <file>`, points `t`, `five`/`week` with `used` and `reset` in ms) | read-only adapter for the file the flukx plugin already keeps |
| OpenTelemetry export of Claude Code | no rate-limit field in the 2.1.310 captures (a private note, not published): n/a |
| `.mission/events.jsonl` | cost and tokens only, no quota: n/a |
| Hook input | none in the inputs observed on 2.1.310 (`UserPromptSubmit`, `PreToolUse`, `PostToolUseFailure`): n/a |

`claude -p` has no statusline, so a headless-only project has no sample. Usage billed by API key has no such quota: use `lsh-cap` for spend.

## Output per window

- `used` and `remaining` (100 - used) from the latest sample, with its age, and the reset time.
- If the reset time of the latest sample has passed: `n/a`, the window restarted and no sample says where it is now.
- Projection, only with at least 2 samples of the current window (same reset time) spanning at least `--min-minutes`: rate in %/h from the first to the last sample, `used + rate x time to reset` at the reset, and the time the window would be exhausted if that comes before the reset. Otherwise `n/a` with the reason.
- The projection continues the observed rate in a straight line; it says nothing about the next prompts.

Exit codes: 0 report (including all `n/a`), 1 bad option or unreadable `--flukx` file.

## Other agents

No other agent documents a quota signal in the pages read for a private note, not published: n/a.
