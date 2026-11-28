---
name: lsh-context
description: See what fills the context of a Claude Code session (tokens of the last call, biggest tool results), write a handoff of the session before a /clear (user requests verbatim, commands that failed, refusals, proofs, files touched, decisions quoted from the transcript), and load that handoff back in a fresh session. With lsh-init --context, /compact itself is guided (requests, dead ends and files kept verbatim, no reply-only summary) and the dead ends are recalled once compacted. No model call for the facts, no network. Use when the context is getting full, before /clear or /compact, when the user asks for a handoff, a resume of the previous session, or why the session is slow or expensive.
compatibility: Requires Node.js (tested on 24.14). Reads the Claude Code transcript format of version 2.1.310 (projects folder, JSONL); the report and the handoff need that format, other agents are not covered. Pairs with lsh-mission, lsh-audit and lsh-cost when they are installed.
---

# lsh-context

`node scripts/context.js <command> [--dir <project>] [--transcript <file> | --session <id>] [--json]`

Run it from the session's working directory, which is the project, and leave `--dir` out: never point it at the folder of this skill or of a plugin, or the script reads another project's transcript and writes there.

Without `--transcript` or `--session`, the transcript is the most recent `*.jsonl` of the project in Claude Code's projects folder (`$CLAUDE_CONFIG_DIR` or `~/.claude`, then `projects/<project path with every non-alphanumeric character replaced by ->`). The script prints which file it read. With two sessions open in the same folder, pass `--session <id>`: the most recent file may be the other one.

| Command | Use it for |
|---|---|
| `report [--top 10] [--big-bytes 20000]` | `/lsh-context`: tokens of the last call (input + cache write + cache read + output of the last main-chain assistant message), compactions, the biggest tool results with their `uuid`, and a preview of the handoff |
| `extract` | The session state as JSON (schema version 1); every element has a `source`: a transcript `uuid` or a journal event |
| `check <file>` | Schema check of a state or a handoff, exit 1 naming each problem |
| `handoff [--decisions <file>] [--note <text>] [--max-chars 8000]` | `/lsh-handoff`: writes `.mission/handoffs/<mission>-<stamp>.json` |
| `verify <handoff>` | Every quoted evidence must still be in the transcript, else exit 1 naming the element |
| `resume [<handoff>] [--mission <slug>] [--max-age-hours 24]` | `/lsh-resume`: prints the latest handoff of the current mission and marks it consumed |

## What the state holds, and where each part comes from

- `requests`: the user's own messages, verbatim (the first and the last seven), never skill text, slash-command wrappers or sub-agent messages.
- `files_touched`: paths of `Edit`, `Write`, `MultiEdit`, `NotebookEdit` calls.
- `commands_failed`: shell commands whose result is an error, with count, exit code and the end of the error. These are the dead ends a free summary forgets first.
- `proofs`: shell commands that look like tests or builds and succeeded.
- `denied`: `guard.denied`, `cap.reached`, `cap.denied` of this session, from the Leashr journal.
- `cost`: estimated cost of the mission, from `cost.request` events (`lsh-cost`); `null` without that signal.
- `mission`: the session's binding (`lsh-mission`), else the current mission.
- `git`: branch, short HEAD, changed files; `null` outside a repository.
- `decisions`, `open_tasks`: only through a handoff, written by the model, each with an `evidence` quote.

Secrets are masked (the journal's filter) in every text before it is written or printed.

## Handoff (`/lsh-handoff [note]`)

1. Run `context.js extract` and read the state.
2. Write a small JSON file outside the repository, `{"decisions": [{"text", "evidence"}], "open_tasks": [{"text", "evidence"}]}`. `evidence` is copied verbatim from the conversation (a sentence the user or you wrote, or a tool output), never rephrased, and is at least 15 characters long. Leave a list empty rather than invent.
3. Run `context.js handoff --decisions <file> --note "<note>"`. If one evidence is not found in the transcript, the whole handoff is refused and nothing is written: fix or drop that item and run it again. Without `--decisions` the handoff holds the facts only (no model needed, for example when a cap is reached).
4. Tell the user to type `/clear`, then `/lsh-resume` in the new session.

The text of a handoff is at most `--max-chars` (default 8,000) characters, cut by whole items in this order: objective, open tasks, dead ends, refusals, decisions, proofs, files. `.mission/handoffs/` holds a `.gitignore` of `*`, so handoffs are never committed. The journal gets one `context.handoff` event (counts and file name, never the text).

## Resume (`/lsh-resume`)

`context.js resume` prints the latest handoff of the current mission; paste nothing, the output is the context. A handoff of another mission, or older than 24 hours, is not loaded and the script says why (exit 1). A handoff loaded twice says so. Journal event: `context.resume`.

## Guided `/compact` (hooks, `lsh-init --context`)

**Experimental.** Off by default: the hooks are installed only with `lsh-init --context`. Their output and the bench figures below may change between versions.

`context.js hook <name>` reads the hook input on stdin and always exits 0: an unreadable transcript, a broken journal or any error prints nothing and logs `context.error`, so a compaction is never blocked or delayed.

- `pre-compact`: its output is what Claude Code gives the summarizer as instructions, so it improves a plain `/compact` and the automatic compaction alike. It starts with the user's own `/compact` instructions, then asks for a full summary (never a reply to the last message), and lists, verbatim and by whole items under 9,000 characters: the user's requests, the commands that failed with their error, the Leashr refusals, the files edited, the checks that passed. A session forked with `--fork-session` has no transcript file before its first message: the most recent transcript of the folder is read instead.
- `session-start` (`source: compact`): a short reminder after the compaction, the commands that already failed and the refusals. With `--auto-resume` (`source: clear` or `startup`): the latest handoff of the current mission, at most once, under 24 hours; an older one gives a one-line notice instead.
- `post-compact`: one `context.compact` event, trigger, tokens before and after, duration, size and SHA-256 of the summary, never its text.

Measured on `bench/context` (8 tasks, 80 runs per arm, `claude-haiku-5-5`, 2.1.310, `RESULTS.md`): with the hooks, a plain `/compact` led to 80 tasks out of 80 done after the cut, against 71 of 80 for `/compact` with a hand-written focus instruction and 60 of 80 for a plain `/compact`; 99.1 % of the facts planted before the cut were restituted without tools (83.4 % and 70.5 %); 3.8 % of runs replayed a command that had already failed (18.8 % and 30 %). The price: 15 % more cost for the cut and the task (0.0550 against 0.0478 USD) and 13 % more tokens on the first call after the cut (17,936 against 15,847), because the summary is fuller.

## Limits

- A skill cannot run `/clear` or `/compact`: the user types them. There is no `/lsh-compact`.
- The handoff and `/clear` path is not measured on the bench yet (`lsh-handoff` arm): nothing says it keeps a task on track better than the guided `/compact`.
- The bench is synthetic (about 48,000 tokens of context, Haiku only); a session of 900,000 tokens was not measured.
- A verified quote proves the words exist in the transcript, not that the decision was understood.
- The transcript format is Claude Code's internal format, read as observed on 2.1.310; a format change can empty a section, never invent one.
