#!/usr/bin/env node
'use strict';
// Read-only recap of a project governed by Leashr: current mission, what is blocked, what it costs.
// Sources: .mission/current.json, .mission/sessions/, the journal .mission/events/, .leashr/cap.json, .leashr/kill.json,
// .leashr/learn.json. Never writes anything and never estimates: a missing signal is printed as n/a with its reason.
const fs = require('node:fs');
const path = require('node:path');
const { readProjectEvents, listDayFiles, attributedRequests, listSessionBindings, toNano, fromNano, localDay, redact } = require('./events.js');

const BLOCK_TYPES = ['guard.denied', 'cap.reached', 'cap.denied'];
const ASK_TYPE = 'guard.asked';
const FAILURE_TYPE = 'tool.failed';
const DEFAULT_MIN_FAILURES = 3;
const DEFAULT_WINDOW = '24h';
const OTHER_MISSIONS = 5;
const TARGET_MAX = 80;

class StatusError extends Error {}

function parseDuration(value) {
  const match = /^(\d+)([mhd])$/.exec(String(value));
  if (!match || Number(match[1]) === 0) throw new StatusError('--window must be a duration like 30m, 24h or 7d');
  return Number(match[1]) * { m: 60000, h: 3600000, d: 86400000 }[match[2]];
}

// A JSON file that may be absent (undefined), valid (its data) or broken ({ error }).
function readOptionalJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return error.code === 'ENOENT' ? { absent: true } : { error: `not readable: ${error.message}` };
  }
  try {
    return { data: JSON.parse(text) };
  } catch (error) {
    return { error: `not valid JSON: ${error.message}` };
  }
}

function readCurrent(project) {
  const file = readOptionalJson(path.join(project, '.mission', 'current.json'));
  if (file.absent) return { mission: null };
  if (file.error) return { mission: null, error: `.mission/current.json ${file.error}` };
  const data = file.data || {};
  return { mission: data.mission || null, title: data.title || null, started_at: data.started_at || null, last_mission: data.last_mission || null, ended_at: data.ended_at || null };
}

function readCaps(project) {
  const file = readOptionalJson(path.join(project, '.leashr', 'cap.json'));
  if (file.absent) return { configured: false };
  if (file.error) return { configured: false, error: `.leashr/cap.json ${file.error}` };
  const data = file.data;
  const usd = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  if (!data || typeof data !== 'object' || data.version !== 1) return { configured: false, error: '.leashr/cap.json is not a version 1 cap file' };
  return { configured: true, mission_usd: usd(data.mission_usd), day_usd: usd(data.day_usd) };
}

function readKill(project) {
  const file = readOptionalJson(path.join(project, '.leashr', 'kill.json'));
  if (file.absent) return { on: false };
  if (file.error || !file.data || typeof file.data.on !== 'boolean') return { on: null, error: `.leashr/kill.json ${file.error || 'has no boolean "on"'}` };
  return { on: file.data.on, reason: file.data.on && file.data.reason ? redact(file.data.reason, TARGET_MAX) : null };
}

function minFailures(project) {
  const file = readOptionalJson(path.join(project, '.leashr', 'learn.json'));
  const value = file.data && file.data.min_failures;
  return Number.isInteger(value) && value >= 2 ? value : DEFAULT_MIN_FAILURES;
}

const tsMs = (event) => {
  const ms = Date.parse(event.ts);
  return Number.isFinite(ms) ? ms : null;
};

function costOf(requests) {
  let nano = 0;
  let unpriced = 0;
  for (const r of requests) {
    const value = Number(r.cost_usd_est);
    if (r.cost_usd_est === null || r.cost_usd_est === undefined || !Number.isFinite(value)) unpriced += 1;
    else nano += toNano(value);
  }
  return { usd: fromNano(nano), requests: requests.length, unpriced };
}

function capLine(spent, cap) {
  if (cap === null || cap === undefined) return { cap_usd: null, used_ratio: null };
  return { cap_usd: cap, used_ratio: spent / cap };
}

function groupBlocks(events) {
  const groups = new Map();
  for (const event of events) {
    const key = `${event.type}|${event.rule || ''}`;
    if (!groups.has(key)) groups.set(key, { type: event.type, rule: event.rule || null, count: 0, last_ts: null, tool: null, target: null, agent: null });
    const group = groups.get(key);
    group.count += 1;
    if (!group.last_ts || event.ts >= group.last_ts) {
      group.last_ts = event.ts;
      group.tool = event.tool || null;
      group.target = event.target ? redact(event.target, TARGET_MAX) : null;
      group.agent = event.agent || null;
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || String(b.last_ts).localeCompare(String(a.last_ts)));
}

// Same session, same tool and target, as lsh-learn's default scope; interrupted calls are not failures (as in lsh-learn).
function repeatedFailures(events, threshold) {
  const groups = new Map();
  for (const event of events) {
    if (event.interrupted === true) continue;
    const key = `${event.session || ''}|${event.tool}|${String(event.target || '').trim().replace(/\s+/g, ' ')}`;
    if (!groups.has(key)) groups.set(key, { session: event.session || null, tool: event.tool || null, target: event.target ? redact(event.target, TARGET_MAX) : null, count: 0, last_ts: null, last_exit_code: null });
    const group = groups.get(key);
    group.count += 1;
    if (!group.last_ts || event.ts >= group.last_ts) {
      group.last_ts = event.ts;
      group.last_exit_code = Number.isInteger(event.exit_code) ? event.exit_code : null;
    }
  }
  return [...groups.values()].filter((g) => g.count >= threshold).sort((a, b) => b.count - a.count);
}

function missionHistory(events, requests, current) {
  const missions = new Map();
  const touch = (name, ts) => {
    if (!name) return null;
    if (!missions.has(name)) missions.set(name, { mission: name, started_at: null, ended_at: null, last_activity: null });
    const m = missions.get(name);
    if (ts && (!m.last_activity || ts > m.last_activity)) m.last_activity = ts;
    return m;
  };
  for (const event of events) {
    if (event.type === 'cost.request') continue;
    const m = touch(event.mission, event.ts);
    if (!m) continue;
    if (event.type === 'mission.started') m.started_at = event.ts;
    if (event.type === 'mission.ended') m.ended_at = event.ts;
  }
  for (const r of requests) touch(r.mission, r.ts);
  return [...missions.values()].map((m) => {
    const state = m.mission === current ? 'current' : m.ended_at && (!m.started_at || m.ended_at >= m.started_at) ? 'ended' : 'not current';
    return { ...m, state, cost: costOf(requests.filter((r) => r.mission === m.mission)) };
  });
}

function buildStatus(project, { mission = null, window = DEFAULT_WINDOW, now = Date.now() } = {}) {
  const windowMs = parseDuration(window);
  const current = readCurrent(project);
  const scope = mission || current.mission;
  const { events, unparsable } = readProjectEvents(project);
  const { requests } = attributedRequests(events);
  const today = localDay(new Date(now));
  const since = now - windowMs;
  const inWindow = (event) => {
    const ms = tsMs(event);
    return ms !== null && ms >= since && ms <= now;
  };
  const inScope = (event) => !scope || event.mission === scope;
  const caps = readCaps(project);
  const hasCostSignal = requests.length > 0;

  const missionCost = scope ? costOf(requests.filter((r) => r.mission === scope)) : null;
  const dayCost = costOf(requests.filter((r) => tsMs(r) !== null && localDay(r.ts) === today));
  const scoped = events.filter((e) => inScope(e) && inWindow(e));
  const threshold = minFailures(project);
  const sessions = listSessionBindings(project).filter((b) => scope && b.mission === scope);
  const lastActivity = [...events.filter((e) => e.type !== 'cost.request'), ...requests]
    .filter(inScope)
    .reduce((last, e) => (e.ts && (!last || e.ts > last) ? e.ts : last), null);

  const history = missionHistory(events, requests, current.mission)
    .filter((m) => m.mission !== scope)
    .sort((a, b) => String(b.last_activity).localeCompare(String(a.last_activity)))
    .slice(0, OTHER_MISSIONS);

  return {
    project,
    now: new Date(now).toISOString(),
    mission: {
      scope,
      from: mission ? 'option' : current.mission ? 'current' : null,
      current: current.mission,
      title: scope && scope === current.mission ? current.title : null,
      started_at: scope && scope === current.mission ? current.started_at : null,
      last_mission: current.last_mission || null,
      sessions_bound: scope ? sessions.length : null,
      last_activity: lastActivity,
      error: current.error || null,
    },
    kill_switch: readKill(project),
    cost: {
      signal: hasCostSignal,
      mission: missionCost ? { ...missionCost, ...capLine(missionCost.usd, caps.mission_usd) } : null,
      day: { day: today, ...dayCost, ...capLine(dayCost.usd, caps.day_usd) },
      caps,
    },
    blocked: {
      window,
      blocks: groupBlocks(scoped.filter((e) => BLOCK_TYPES.includes(e.type))),
      asks: groupBlocks(scoped.filter((e) => e.type === ASK_TYPE)),
      repeated_failures: repeatedFailures(scoped.filter((e) => e.type === FAILURE_TYPE), threshold),
      min_failures: threshold,
    },
    other_missions: history,
    journal: { day_files: listDayFiles(project).length, events: events.length, unparsable },
  };
}

const money = (usd) => `$${usd.toFixed(4)}`;
const pct = (ratio) => `${Math.round(ratio * 100)}%`;

function costText(label, cost) {
  const parts = [`${label}: ${money(cost.usd)} over ${cost.requests} request(s)`];
  if (cost.unpriced) parts.push(`${cost.unpriced} without a cost`);
  parts.push(cost.cap_usd === null ? 'no cap' : `cap ${money(cost.cap_usd)}, ${pct(cost.used_ratio)} used${cost.used_ratio >= 1 ? ', REACHED' : ''}`);
  return parts.join(', ');
}

function formatStatus(report) {
  const out = [`Leashr status - ${report.project.replace(/\\/g, '/')}`];
  const m = report.mission;
  if (m.error && !m.scope) out.push(`Mission: unknown (${m.error})`);
  else if (!m.scope) out.push(`Mission: none current${m.last_mission ? ` (last: ${m.last_mission})` : ''}. Start one with lsh-mission to attribute cost and decisions.`);
  else {
    const state = m.scope === m.current ? `current, started ${m.started_at || 'n/a'}` : 'not the current mission';
    out.push(`Mission: ${m.scope}${m.title ? ` "${m.title}"` : ''} (${state})`);
    out.push(`  Sessions bound: ${m.sessions_bound}; last journal activity: ${m.last_activity || 'none'}`);
    if (m.error) out.push(`  Current mission unknown (${m.error})`);
  }
  const k = report.kill_switch;
  out.push(`Kill switch: ${k.on === null ? `unknown (${k.error})` : k.on ? `ON${k.reason ? ` (${k.reason})` : ''}: every tool call is refused` : 'off'}`);

  out.push('Cost (estimated by Claude Code, from cost.request events):');
  const c = report.cost;
  if (c.caps.error) out.push(`  caps: unknown (${c.caps.error})`);
  if (!c.signal) out.push('  n/a: no cost.request event in the journal (the lsh-cost collector is not running or telemetry is off).');
  else {
    if (c.mission) out.push(`  ${costText(`mission ${m.scope}`, c.mission)}`);
    out.push(`  ${costText(`today ${c.day.day}`, c.day)}`);
  }
  if (c.caps.configured) out.push('  The cap hook also counts the status line signal: lsh-cap status is the reference for a refusal.');

  const b = report.blocked;
  out.push(`Blocked in the last ${b.window}${m.scope ? ` (mission ${m.scope})` : ' (all missions)'}:`);
  if (!b.blocks.length && !b.asks.length && !b.repeated_failures.length) out.push('  nothing refused, asked or failing in a loop.');
  for (const g of b.blocks) out.push(`  ${g.type} ${g.rule || '-'} x${g.count}, last ${g.last_ts}${g.tool ? `, ${g.tool}` : ''}${g.target ? ` ${g.target}` : ''}${g.agent ? ` (${g.agent})` : ''}`);
  for (const g of b.asks) out.push(`  asked a human: ${g.rule || '-'} x${g.count}, last ${g.last_ts}${g.tool ? `, ${g.tool}` : ''}${g.target ? ` ${g.target}` : ''}`);
  for (const f of b.repeated_failures) out.push(`  failing in a loop (${b.min_failures}+): ${f.tool} ${f.target || ''} x${f.count}, last ${f.last_ts}${f.last_exit_code !== null ? `, exit ${f.last_exit_code}` : ''}`);

  if (report.other_missions.length) {
    out.push('Other missions (latest activity first):');
    for (const o of report.other_missions) out.push(`  ${o.mission} (${o.state}), last activity ${o.last_activity || 'n/a'}, ${c.signal ? money(o.cost.usd) : 'cost n/a'}`);
  }
  const j = report.journal;
  out.push(`Journal: ${j.day_files} day file(s), ${j.events} event(s)${j.unparsable ? `, ${j.unparsable} UNPARSABLE line(s)` : ''}`);
  return `${out.join('\n')}\n`;
}

function parseArgs(argv) {
  const options = { dir: process.cwd(), mission: null, window: DEFAULT_WINDOW, now: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new StatusError(`${arg} needs a value`);
      i += 1;
      return argv[i];
    };
    if (arg === '--dir') options.dir = value();
    else if (arg === '--mission') options.mission = value();
    else if (arg === '--window') options.window = value();
    else if (arg === '--now') options.now = value();
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new StatusError(`unknown argument ${arg}`);
  }
  if (options.now !== null) {
    const ms = Date.parse(options.now);
    if (!Number.isFinite(ms)) throw new StatusError('--now must be an ISO date');
    options.now = ms;
  }
  parseDuration(options.window);
  return options;
}

const USAGE = `Usage: status.js [--dir <project>] [--mission <slug>] [--window 24h] [--now <iso>] [--json]
Read-only recap: current mission, kill switch, estimated cost against the caps, what was refused, asked or failed in a loop.`;

function main(argv = process.argv.slice(2), out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text)) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      out(`${USAGE}\n`);
      return 0;
    }
    const report = buildStatus(path.resolve(options.dir), { mission: options.mission, window: options.window, now: options.now === null ? Date.now() : options.now });
    out(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatStatus(report));
    return 0;
  } catch (error) {
    if (!(error instanceof StatusError)) throw error;
    err(`error: ${error.message}\n${USAGE}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { buildStatus, formatStatus, parseArgs, main, StatusError };
