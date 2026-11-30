# Where the spend comes from

Detail of the spend signals summarised in `SKILL.md`.

Both signals are Claude Code's own client-side estimate at list price (not an invoice):

| Signal | Sessions | Liveness |
|---|---|---|
| Statusline `cost.total_cost_usd`, written by `cap.js statusline` to `.leashr/state/sessions/<session>.json` | interactive | the state file is refreshed every 2 s |
| OpenTelemetry `cost.request` in the journal (`.mission/events/<day>.jsonl`), written by the `lsh-cost` collector | interactive and `claude -p` | collector heartbeat `.leashr/state/collector.json` (every 2 s) and at least one request of this session received |

- Per session, the larger of the two counts (same estimate, the fresher is larger).
- Mission spend: sum over every session of the mission, so `/clear` (new session id, statusline cost back to 0) does not reset it. A request is in the mission its session is bound to (`lsh-mission`: the first `mission.session` link, else the request attribute), exactly as in `lsh-cost`; the statusline and the hooks use the same binding, so a mission change does not move a running session to another mission's cap (a session keeps the cap of the mission it was bound to, even after that mission ended).
- Day spend: everything spent today in this project, local time of the machine, all missions.
- Subagents run in the same session: their cost is in the session total and in OpenTelemetry (`agent_id`), and the hook runs inside them.
- Agent spend (`agent_usd`): the OpenTelemetry `cost.request` of that agent name in the current mission (all its runs, all sessions, earlier days included), or today when no mission is current. The statusline has no detail per agent, so a capped agent needs the `lsh-cost` collector: without a fresh heartbeat its calls are refused (`signal_missing`, `state_stale`), and its first call waits up to `otel_wait_ms` for its own first cost (matched by `agent_id`). The name is in OpenTelemetry only with `OTEL_LOG_TOOL_DETAILS=1`; requests whose name is masked (`custom`) are counted against every agent cap, so a cap over-counts rather than under-counts, and the refusal says so. The hook knows the agent from `agent_type` in its input; the main session and agents without a cap are decided as before.
- The mission cap needs a current mission; without one only the day cap applies. This is a product choice to confirm (alternative: refuse tool calls when a mission cap is set and no mission is current), kept as is for now. `status` says so.
