#!/usr/bin/env node
'use strict';
// Read-only view of the Leashr journal (.mission/events/YYYY-MM-DD.jsonl, and the legacy .mission/events.jsonl). Never writes anything.
const path = require('node:path');
const { eventsDir, readEvents, readProjectEvents, attributedRequests, toNano, fromNano, localDay, redact } = require('./events.js');

const DECISION_TYPES = ['guard.allowed', 'guard.deferred', 'guard.asked', 'guard.denied', 'cap.deferred', 'cap.warned', 'cap.reached', 'cap.denied'];
const CONTROL_TYPES = ['cap.kill_on', 'cap.kill_off', 'cap.set'];
// lsh:merge writes one merge.decision per decision (merge, ask-human, wait), executed or only observed.
const MERGE_TYPES = ['merge.decision'];
const RANK = { allow: 0, defer: 1, ask: 2, deny: 3 };
// Across hooks a "defer" abstains: Claude Code applies deny over ask over allow, and no output adds no vote.
const COMBINED = { defer: 0, allow: 1, ask: 2, deny: 3 };
// Only these fields are ever printed; anything else an event may carry stays in the file.
const SHOWN = ['ts', 'type', 'decision', 'rule', 'decided_by', 'tool', 'target', 'reason', 'session', 'agent', 'agent_id', 'tool_use_id', 'mission', 'hook', 'scope', 'source',
  'mission_spent_usd', 'day_spent_usd', 'agent_spent_usd', 'agent_masked_usd', 'mission_cap_usd', 'day_cap_usd', 'error', 'exit_code', 'model', 'cost_usd_est', 'tokens_in', 'tokens_out', 'session_source', 'attribution', 'pr', 'head', 'base', 'mode', 'executed', 'cost_usd', 'effect', 'judge'];
const FREE_TEXT = ['target', 'reason', 'error'];
const TABLE = ['time', 'type', 'decision', 'rule', 'tool', 'target', 'session', 'agent', 'mission'];

class AuditError extends Error {}

function parseTime(value, nowMs, label) {
  if (value === null || value === undefined) return null;
  if (value === 'today') {
    const d = new Date(nowMs);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  const relative = /^(\d+)([mhd])$/.exec(value);
  if (relative) return nowMs - Number(relative[1]) * { m: 60000, h: 3600000, d: 86400000 }[relative[2]];
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new AuditError(`${label} must be an ISO date, "today" or a duration like 30m, 24h, 7d`);
  return ms;
}

const list = (value) => (value ? String(value).split(',').map((v) => v.trim()).filter(Boolean) : null);

function typeMatches(type, wanted) {
  return wanted.some((w) => type === w || (!w.includes('.') && String(type).startsWith(`${w}.`)));
}

function buildFilter(options, nowMs) {
  const since = parseTime(options.since, nowMs, '--since');
  const until = parseTime(options.until, nowMs, '--until');
  const types = list(options.type);
  return (event) => {
    if (!event || typeof event !== 'object') return false;
    const ts = Date.parse(event.ts);
    if (since !== null && !(ts >= since)) return false;
    if (until !== null && !(ts <= until)) return false;
    if (types) {
      if (!typeMatches(event.type, types)) return false;
    } else if (!options.all && !DECISION_TYPES.includes(event.type) && !CONTROL_TYPES.includes(event.type) && !MERGE_TYPES.includes(event.type)) return false;
    if (options.decision && event.decision !== options.decision) return false;
    if (options.rule && event.rule !== options.rule) return false;
    if (options.decidedBy && event.decided_by !== options.decidedBy) return false;
    if (options.mission && event.mission !== options.mission) return false;
    if (options.session && !String(event.session || '').startsWith(options.session)) return false;
    if (options.tool && event.tool !== options.tool) return false;
    if (options.agent) {
      const isMain = !event.agent_id && (!event.agent || event.agent === 'main');
      if (options.agent === 'main') {
        if (!isMain) return false;
      } else if (!(String(event.agent_id || '').startsWith(options.agent) || event.agent === options.agent)) return false;
    }
    return true;
  };
}

function safeView(event) {
  const view = {};
  for (const key of SHOWN) {
    if (event[key] === undefined) continue;
    view[key] = FREE_TEXT.includes(key) && event[key] !== null ? redact(event[key]) : event[key];
  }
  return view;
}

function row(view) {
  return {
    time: String(view.ts || '').replace(/\.\d+Z$/, 'Z'),
    type: view.type || '',
    decision: view.decision || '',
    rule: view.rule || '',
    tool: view.tool || (view.hook === 'UserPromptSubmit' ? '(prompt)' : ''),
    target: view.target || (view.pr ? `PR #${view.pr}` : ''),
    session: view.session ? String(view.session).slice(0, 8) : '',
    agent: view.agent && view.agent !== 'main' ? view.agent : view.agent_id ? String(view.agent_id).slice(0, 8) : 'main',
    mission: view.mission || '',
  };
}

function formatTable(views) {
  const rows = views.map(row);
  const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
  const cells = rows.map((r) => TABLE.map((key) => cut(String(r[key]), key === 'target' ? 60 : 40)));
  const widths = TABLE.map((key, i) => Math.max(key.length, ...cells.map((c) => c[i].length)));
  const line = (values) => values.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  return [line(TABLE), ...cells.map(line)].join('\n');
}

function csv(views) {
  const quote = (value) => {
    let text = value === null || value === undefined ? '' : String(value);
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [SHOWN.join(','), ...views.map((v) => SHOWN.map((key) => quote(v[key])).join(','))].join('\n');
}

function countBy(items, keyOf) {
  const counts = {};
  for (const item of items) {
    const key = keyOf(item);
    if (key === null || key === undefined || key === '') continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

// One tool call can be decided by several hooks (lsh-rules and lsh-cap); the strongest vote wins.
function toolCalls(decisions) {
  const calls = new Map();
  let withoutId = 0;
  for (const event of decisions) {
    if (event.hook === 'UserPromptSubmit' || !event.tool) continue;
    if (!event.tool_use_id) {
      withoutId += 1;
      continue;
    }
    const key = `${event.session}|${event.tool_use_id}`;
    const call = calls.get(key) || { decision: null, sources: new Set() };
    if (call.decision === null || COMBINED[event.decision] > COMBINED[call.decision]) call.decision = event.decision;
    call.sources.add(event.source);
    calls.set(key, call);
  }
  const sourcesSeen = new Set([...calls.values()].flatMap((c) => [...c.sources]));
  const partial = [...calls.values()].filter((c) => c.sources.size < sourcesSeen.size).length;
  return {
    calls: calls.size,
    final: countBy([...calls.values()], (c) => c.decision),
    hooks_seen: [...sourcesSeen].sort(),
    calls_missing_a_hook: partial,
    events_without_tool_use_id: withoutId,
  };
}

function costInScope(events, options, filterTime) {
  const { requests, duplicates } = attributedRequests(events);
  const scoped = requests.filter((r) => filterTime(r)
    && (!options.mission || r.mission === options.mission)
    && (!options.session || String(r.session || '').startsWith(options.session)));
  let nano = 0;
  let unknown = 0;
  for (const r of scoped) {
    if (r.cost_usd_est === null || r.cost_usd_est === undefined) unknown += 1;
    else nano += toNano(r.cost_usd_est);
  }
  return { requests: scoped.length, duplicates_skipped: duplicates, cost_nano: nano, cost_usd_est: fromNano(nano), requests_without_cost: unknown };
}

function summarize(all, matched, options, nowMs) {
  const decisions = matched.filter((e) => DECISION_TYPES.includes(e.type));
  const since = parseTime(options.since, nowMs, '--since');
  const until = parseTime(options.until, nowMs, '--until');
  const inPeriod = (e) => {
    const ts = Date.parse(e.ts);
    return (since === null || ts >= since) && (until === null || ts <= until);
  };
  const merges = matched.filter((e) => MERGE_TYPES.includes(e.type));
  const refusals = decisions.filter((e) => e.decision === 'deny' || e.decision === 'ask');
  return {
    events: matched.length,
    by_type: countBy(matched, (e) => e.type),
    by_decision: countBy([...decisions, ...merges], (e) => e.decision),
    by_rule: countBy([...decisions, ...merges], (e) => e.rule),
    merge: { decisions: merges.length, executed: merges.filter((e) => e.executed === true).length, observed: merges.filter((e) => e.executed !== true).length },
    by_mission: countBy(decisions, (e) => e.mission || '(none)'),
    by_session: countBy(decisions, (e) => (e.session ? String(e.session).slice(0, 8) : null)),
    by_agent: countBy(decisions, (e) => (e.agent_id ? String(e.agent_id).slice(0, 8) : 'main')),
    by_agent_name: countBy(decisions, (e) => e.agent || (e.agent_id ? '(unnamed sub-agent)' : 'main')),
    refused_or_asked: countBy(refusals, (e) => `${e.decision} ${e.tool || '(prompt)'} ${redact(e.target || '', 80)} [${e.rule}]`),
    tool_calls: toolCalls(decisions),
    kill_switch: matched.filter((e) => e.type === 'cap.kill_on' || e.type === 'cap.kill_off').map((e) => ({ ts: e.ts, type: e.type, reason: e.reason ? redact(e.reason) : null })),
    cost: costInScope(all, options, inPeriod),
  };
}

function formatSummary(summary) {
  const out = [];
  const block = (title, counts) => {
    const entries = Object.entries(counts);
    out.push(`${title}:${entries.length ? '' : ' none'}`);
    for (const [key, count] of entries.slice(0, 15)) out.push(`  ${String(count).padStart(5)}  ${key}`);
    if (entries.length > 15) out.push(`  ... ${entries.length - 15} more`);
  };
  out.push(`Events matched: ${summary.events}`);
  block('By type', summary.by_type);
  block('Decisions', summary.by_decision);
  block('By rule', summary.by_rule);
  block('By mission', summary.by_mission);
  block('By session', summary.by_session);
  block('By agent (main = main session)', summary.by_agent);
  block('By agent name (all runs of a name together)', summary.by_agent_name);
  block('Refused or asked', summary.refused_or_asked);
  const t = summary.tool_calls;
  out.push(`lsh:merge decisions: ${summary.merge.decisions} (executed ${summary.merge.executed}, observed only ${summary.merge.observed}); counted in Decisions and By rule above`);
  out.push(`Tool calls: ${t.calls} (hooks seen: ${t.hooks_seen.join(', ') || 'none'}); final decision (deny > ask > allow, defer = no vote): ${Object.entries(t.final).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  if (t.calls_missing_a_hook) out.push(`  WARNING: ${t.calls_missing_a_hook} call(s) were decided by fewer hooks than the others (hook missing, crashed or added later).`);
  if (t.events_without_tool_use_id) out.push(`  ${t.events_without_tool_use_id} decision(s) carry no tool_use_id (written before lot 2) and are not joined.`);
  for (const k of summary.kill_switch) out.push(`Kill switch: ${k.type === 'cap.kill_on' ? 'ON' : 'off'} at ${k.ts}${k.reason ? ` (${k.reason})` : ''}`);
  const c = summary.cost;
  out.push(`Estimated cost in scope (OpenTelemetry cost.request, deduplicated, same computation as lsh-cost): ${c.requests ? `$${c.cost_usd_est.toFixed(9)} over ${c.requests} request(s)` : 'no cost signal'}${c.requests_without_cost ? `, ${c.requests_without_cost} without cost` : ''}`);
  return out.join('\n');
}

function parseArgs(argv) {
  const options = { dir: null, events: null, since: null, until: null, type: null, decision: null, rule: null, mission: null, session: null, agent: null, tool: null, decidedBy: null, all: false, limit: null, summary: false, format: 'table', now: null };
  const value = (i, flag) => {
    if (argv[i] === undefined) throw new AuditError(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const key = { '--dir': 'dir', '--events': 'events', '--since': 'since', '--until': 'until', '--type': 'type', '--decision': 'decision', '--rule': 'rule', '--mission': 'mission', '--session': 'session', '--agent': 'agent', '--tool': 'tool', '--decided-by': 'decidedBy', '--format': 'format', '--now': 'now', '--limit': 'limit' }[arg];
    if (key) options[key] = value(++i, arg);
    else if (arg === '--all') options.all = true;
    else if (arg === '--summary') options.summary = true;
    // what the autopilot let through without asking anyone
    else if (arg === '--autopilot') Object.assign(options, { decidedBy: 'autopilot', decision: 'allow' });
    else if (arg === '--json') options.format = 'json';
    else throw new AuditError(`Unknown option: ${arg}`);
  }
  if (!['table', 'json', 'jsonl', 'csv'].includes(options.format)) throw new AuditError('--format must be table, json, jsonl or csv');
  if (options.decision && !(options.decision in RANK)) throw new AuditError('--decision must be allow, defer, ask or deny');
  if (options.limit !== null) {
    options.limit = Number(options.limit);
    if (!Number.isInteger(options.limit) || options.limit < 1) throw new AuditError('--limit must be a positive integer');
  }
  if (options.now !== null) {
    options.now = Date.parse(options.now);
    if (!Number.isFinite(options.now)) throw new AuditError('--now must be an ISO date');
  }
  return options;
}

const DAY_MS = 86400000;

// Day files to read for a listing: the period plus one day on each side (a call and its decisions can straddle midnight).
// A summary reads every day: cost attribution needs the session links of earlier days.
function dayRange(options, nowMs) {
  if (options.summary) return {};
  const since = parseTime(options.since, nowMs, '--since');
  const until = parseTime(options.until, nowMs, '--until');
  return { fromDay: since === null ? null : localDay(since - DAY_MS), toDay: until === null ? null : localDay(until + DAY_MS) };
}

function run(options) {
  const nowMs = options.now !== null ? options.now : Date.now();
  const project = path.resolve(options.dir || process.cwd());
  const file = options.events ? path.resolve(options.events) : eventsDir(project);
  const { events, unparsable } = options.events ? readEvents(file) : readProjectEvents(project, dayRange(options, nowMs));
  const filter = buildFilter(options, nowMs);
  let matched = events.filter(filter);
  const summary = options.summary ? summarize(events, matched, options, nowMs) : null;
  if (options.limit) matched = matched.slice(-options.limit);
  return { file, unparsable, total: events.length, views: matched.map(safeView), summary };
}

function render(result, options) {
  if (options.format === 'json') {
    return `${JSON.stringify({ file: result.file, total_events: result.total, unparsable_lines: result.unparsable, events: result.views, summary: result.summary }, null, 2)}\n`;
  }
  if (options.format === 'jsonl') return result.views.map((v) => JSON.stringify(v)).join('\n') + (result.views.length ? '\n' : '');
  if (options.format === 'csv') return `${csv(result.views)}\n`;
  const out = [`Journal: ${result.file.replace(/\\/g, '/')} (${result.total} events${result.unparsable ? `, ${result.unparsable} unparsable lines` : ''})`];
  if (options.summary) out.push(formatSummary(result.summary));
  else out.push(result.views.length ? formatTable(result.views) : 'No event matches these filters.');
  return `${out.join('\n')}\n`;
}

function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    process.stdout.write(render(run(options), options));
  } catch (error) {
    if (!(error instanceof AuditError)) throw error;
    process.stderr.write(`${error.message}\nUsage: audit.js [--dir <project>|--events <file>] [--since <iso|today|24h>] [--until <iso>] [--type guard,cap.reached] [--decision deny] [--rule <id>] [--mission <slug>] [--session <id>] [--agent main|<name>|<id>] [--tool <name>] [--decided-by autopilot|rule|default] [--autopilot] [--all] [--limit N] [--summary] [--format table|json|jsonl|csv]\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { DECISION_TYPES, CONTROL_TYPES, MERGE_TYPES, SHOWN, parseArgs, run, render, summarize, toolCalls, buildFilter, safeView, parseTime, AuditError };
