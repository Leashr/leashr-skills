#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { appendEvent, eventsFile, eventsDir, listDayFiles, legacyEventsFile, migrateLegacy, readEvents, resolveMission, resolveSessionMission, dedupeRequests, toNano, fromNano, localDay, redact } = require('./events.js');

const CONFIG_KEYS = ['version', 'mission_usd', 'day_usd', 'agent_usd', 'warn_ratio', 'stale_seconds', 'otel_wait_ms'];
const DEFAULTS = { mission_usd: null, day_usd: null, agent_usd: {}, warn_ratio: 0.8, stale_seconds: 15, otel_wait_ms: 6000 };
// An agent as Claude Code names it in the hook input (agent_type) and in OpenTelemetry (agent.name): lsh:expert,
// general-purpose. "main" is the main session (no agent_type) and "custom" the masked name of OpenTelemetry.
const AGENT_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}(?::[a-z0-9][a-z0-9_.-]{0,63})?$/i;
const MASKED_AGENT = 'custom';
const STALE_SECONDS_MAX = 300;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_STDIN_TIMEOUT_MS = 3000;
const POLL_MS = 250;
const NO_MISSION = '(none)';
const CHAIN_TIMEOUT_MS = 1500;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 5000;
const QUOTA_MAX_BYTES = 1024 * 1024;
const QUOTA_KEEP_LINES = 500;

class CapError extends Error {}

function capPaths(project) {
  return {
    config: path.join(project, '.leashr', 'cap.json'),
    kill: path.join(project, '.leashr', 'kill.json'),
    sessions: path.join(project, '.leashr', 'state', 'sessions'),
    heartbeat: path.join(project, '.leashr', 'state', 'collector.json'),
    quota: path.join(project, '.leashr', 'state', 'quota.jsonl'),
    chain: path.join(project, '.leashr', 'statusline-chain.json'),
  };
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      // Windows refuses a rename onto a file another process has open (EPERM): retry briefly.
      if (attempt >= 4) {
        fs.rmSync(tmp, { force: true });
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

const positiveOrNull = (value) => value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0);

function validateConfig(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1) throw new CapError('cap file must be a JSON object with "version": 1');
  for (const key of Object.keys(data)) {
    if (!CONFIG_KEYS.includes(key)) throw new CapError(`unknown key "${key}" in cap file`);
  }
  const config = { ...DEFAULTS, ...data };
  for (const key of ['mission_usd', 'day_usd']) {
    if (!positiveOrNull(config[key])) throw new CapError(`"${key}" must be a positive number of USD or null`);
  }
  if (!config.agent_usd || typeof config.agent_usd !== 'object' || Array.isArray(config.agent_usd)) throw new CapError('"agent_usd" must be an object of agent name to USD, like {"lsh:expert": 2}');
  for (const [name, amount] of Object.entries(config.agent_usd)) {
    if (!AGENT_NAME.test(name) || name === 'main' || name === MASKED_AGENT) throw new CapError(`"agent_usd": "${name}" is not an agent name (lsh:<name> or an agent type such as general-purpose; not main or custom)`);
    if (!(typeof amount === 'number' && Number.isFinite(amount) && amount > 0)) throw new CapError(`"agent_usd": the cap of ${name} must be a positive number of USD (remove the key to lift it)`);
  }
  if (!(typeof config.warn_ratio === 'number' && config.warn_ratio > 0 && config.warn_ratio <= 1)) throw new CapError('"warn_ratio" must be a number in ]0, 1]');
  if (!(typeof config.stale_seconds === 'number' && config.stale_seconds > 0 && config.stale_seconds <= STALE_SECONDS_MAX)) {
    throw new CapError(`"stale_seconds" must be greater than 0 and at most ${STALE_SECONDS_MAX} (got ${JSON.stringify(config.stale_seconds)}): a longer limit would let a dead cost signal pass as live for more than ${STALE_SECONDS_MAX / 60} minutes.`);
  }
  if (!(Number.isInteger(config.otel_wait_ms) && config.otel_wait_ms >= 0 && config.otel_wait_ms <= 8000)) throw new CapError('"otel_wait_ms" must be an integer in [0, 8000] (the hook timeout is 10 s)');
  return config;
}

function readJsonFile(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new CapError(`${label} not readable: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new CapError(`${label} is not valid JSON: ${error.message}`);
  }
}

function loadConfig(project) {
  const data = readJsonFile(capPaths(project).config, 'cap file');
  return data === undefined ? null : validateConfig(data);
}

function loadKill(project) {
  const data = readJsonFile(capPaths(project).kill, 'kill switch file');
  if (data === undefined) return { on: false };
  if (!data || typeof data !== 'object' || typeof data.on !== 'boolean') throw new CapError('kill switch file must contain "on": true or false');
  return data;
}

function loadHeartbeat(project) {
  try {
    const data = readJsonFile(capPaths(project).heartbeat, 'collector heartbeat');
    return data && Number.isFinite(data.updated_at) ? data : null;
  } catch {
    return null;
  }
}

function readStates(project) {
  const dir = capPaths(project).sessions;
  const states = new Map();
  const unreadable = [];
  if (!fs.existsSync(dir)) return { states, unreadable };
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!state || typeof state.session !== 'string' || !Number.isFinite(state.total_nano)) throw new Error('bad shape');
      // statusline.sh rewrites <session>.line instead of starting Node when the cost has not changed: its time is the
      // statusline's heartbeat too.
      let beat = 0;
      try {
        beat = fs.statSync(path.join(dir, name.replace(/\.json$/, '.line'))).mtimeMs;
      } catch {
        beat = 0;
      }
      if (beat > state.updated_at) state.updated_at = Math.floor(beat);
      states.set(state.session, state);
    } catch {
      unreadable.push(name);
    }
  }
  return { states, unreadable };
}

// Spend per session = the larger of the two Claude Code signals (they report the same estimate;
// the fresher one is larger). Mission and day totals add sessions up, so /clear does not reset them.
// events: raw events of the current day (and anything newer). closed: rollup of earlier days (see loadLedgerInput).
// agents: names whose spend is wanted (agent_usd). An agent's spend is in the mission when there is one, else today;
// the spend of masked names ("custom") is reported apart and counted against every agent cap.
// The link of a session decides its whole spend; without one, the leashr.mission attribute of each request does.
function spendInMission(rolled, mission, link) {
  if (!link) return rolled.by_mission[mission] || 0;
  return link === mission ? rolled.unattributed + Object.values(rolled.by_mission).reduce((a, b) => a + b, 0) : 0;
}

// session: the session that asks; its requests reported today are listed in `seen` (request_id -> nano USD), so the
// requests of its transcript that the collector has not received yet can be told apart (see projectSession).
function computeLedger(project, { mission, day, events, closed = null, agents = [], session = null }) {
  const seen = new Map();
  const links = new Map(closed ? Object.entries(closed.links) : []);
  for (const event of events) {
    if (event.type === 'mission.session' && event.session && event.mission && !links.has(event.session)) links.set(event.session, event.mission);
  }
  const otel = new Map();
  const entryOf = (key) => {
    if (!otel.has(key)) otel.set(key, { mission: 0, day: 0, requests: 0 });
    return otel.get(key);
  };
  const wanted = new Set([...agents, MASKED_AGENT]);
  const agentNano = Object.fromEntries([...wanted].map((name) => [name, 0]));
  const agentIds = new Set();
  if (closed) {
    for (const [session, rolled] of Object.entries(closed.sessions)) {
      const entry = entryOf(session);
      entry.requests += rolled.requests;
      if (mission) entry.mission += spendInMission(rolled, mission, links.get(session));
      if (!mission) continue;
      for (const name of wanted) {
        const byAgent = (rolled.agents || {})[name];
        if (byAgent) agentNano[name] += spendInMission(byAgent, mission, links.get(session));
      }
    }
  }
  for (const request of dedupeRequests(events).requests) {
    const entry = entryOf(request.session || '(no session)');
    const cost = request.cost_usd_est === null || request.cost_usd_est === undefined ? 0 : toNano(request.cost_usd_est);
    entry.requests += 1;
    const requestMission = links.get(request.session) || request.mission || null;
    const inMission = Boolean(mission && requestMission === mission);
    const today = Boolean(request.ts && localDay(request.ts) === day);
    if (inMission) entry.mission += cost;
    if (today) entry.day += cost;
    if (session && request.session === session && request.request_id) seen.set(request.request_id, cost);
    if (request.agent_id && today) agentIds.add(request.agent_id);
    if (wanted.has(request.agent) && (mission ? inMission : today)) agentNano[request.agent] += cost;
  }
  const { states, unreadable } = readStates(project);
  const rows = [];
  let missionNano = 0;
  let dayNano = 0;
  for (const session of new Set([...otel.keys(), ...states.keys()])) {
    const fromOtel = otel.get(session) || { mission: 0, day: 0, requests: 0 };
    const state = states.get(session);
    const fromState = {
      mission: state && mission ? (state.by_mission_nano || {})[mission] || 0 : 0,
      day: state ? (state.by_day_nano || {})[day] || 0 : 0,
    };
    const row = {
      session,
      otel_requests: fromOtel.requests,
      statusline: Boolean(state),
      updated_at: state ? state.updated_at : null,
      mission_nano: Math.max(fromOtel.mission, fromState.mission),
      day_nano: Math.max(fromOtel.day, fromState.day),
      otel_mission_nano: fromOtel.mission,
      otel_day_nano: fromOtel.day,
    };
    missionNano += row.mission_nano;
    dayNano += row.day_nano;
    rows.push(row);
  }
  const maskedNano = agentNano[MASKED_AGENT];
  const agentSpend = Object.fromEntries(agents.map((name) => [name, { nano: agentNano[name] + (name === MASKED_AGENT ? 0 : maskedNano), maskedNano }]));
  return { mission, day, missionNano, dayNano, rows, otelSessions: new Set(otel.keys()), states, unreadable, agentSpend, agentIds, seen };
}

// 2: the per-day rollups also hold spend per agent name (agent_usd).
const INDEX_VERSION = 2;

function indexFile(project) {
  return path.join(eventsDir(project), 'index.json');
}

function daysFile(project) {
  return path.join(eventsDir(project), 'index-days.json');
}

// Per closed day: spend per session by mission (nano USD), spend with no mission attribute, request count,
// and the session -> mission links. Attribution through a link is applied when the ledger is computed,
// so a link written on a later day still reaches earlier requests, as with a full read.
function rollupDay(events) {
  const sessions = {};
  const links = {};
  for (const event of events) {
    if (event.type === 'mission.session' && event.session && event.mission && !(event.session in links)) links[event.session] = event.mission;
  }
  const addCost = (into, request, cost) => {
    if (request.mission) into.by_mission[request.mission] = (into.by_mission[request.mission] || 0) + cost;
    else into.unattributed += cost;
  };
  for (const request of dedupeRequests(events).requests) {
    const key = request.session || '(no session)';
    const entry = sessions[key] || (sessions[key] = { requests: 0, by_mission: {}, unattributed: 0, agents: {} });
    const cost = request.cost_usd_est === null || request.cost_usd_est === undefined ? 0 : toNano(request.cost_usd_est);
    entry.requests += 1;
    addCost(entry, request, cost);
    if (request.agent && request.agent !== 'main') addCost(entry.agents[request.agent] || (entry.agents[request.agent] = { by_mission: {}, unattributed: 0 }), request, cost);
  }
  return { sessions, links };
}

function mergeSpend(into, entry) {
  into.unattributed += entry.unattributed;
  for (const [m, nano] of Object.entries(entry.by_mission)) into.by_mission[m] = (into.by_mission[m] || 0) + nano;
}

function mergeRollups(rollups) {
  const merged = { sessions: {}, links: {} };
  for (const rolled of rollups) {
    for (const [session, mission] of Object.entries(rolled.links)) if (!(session in merged.links)) merged.links[session] = mission;
    for (const [session, entry] of Object.entries(rolled.sessions)) {
      const into = merged.sessions[session] || (merged.sessions[session] = { requests: 0, by_mission: {}, unattributed: 0, agents: {} });
      into.requests += entry.requests;
      mergeSpend(into, entry);
      for (const [name, spend] of Object.entries(entry.agents || {})) mergeSpend(into.agents[name] || (into.agents[name] = { by_mission: {}, unattributed: 0 }), spend);
    }
  }
  return merged;
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && data.version === INDEX_VERSION ? data : null;
  } catch {
    return null;
  }
}

// What a cap check reads: the raw events of the current day (and anything newer), plus the closed days as one
// merged rollup. .mission/events/index.json holds that merge and a fingerprint (day:size of every closed day
// file); when the fingerprint still matches, no closed day is read. Otherwise only the days whose size changed
// are read again, from the per-day rollups in index-days.json, and both files are rewritten.
function loadLedgerInput(project, day) {
  try {
    migrateLegacy(project);
  } catch {
    // the legacy file is still read below
  }
  const events = readEvents(legacyEventsFile(project)).events;
  const closedFiles = [];
  for (const { day: fileDay, file } of listDayFiles(project)) {
    if (fileDay >= day) {
      for (const event of readEvents(file).events) events.push(event);
      continue;
    }
    try {
      closedFiles.push({ day: fileDay, file, size: fs.statSync(file).size });
    } catch {
      // vanished since the listing
    }
  }
  const fingerprint = closedFiles.map((f) => `${f.day}:${f.size}`).join(',');
  const merged = readJson(indexFile(project));
  if (merged && merged.fingerprint === fingerprint) return { events, closed: merged.closed };
  const known = (readJson(daysFile(project)) || { days: {} }).days;
  const days = {};
  for (const f of closedFiles) {
    days[f.day] = known[f.day] && known[f.day].size === f.size ? known[f.day] : { size: f.size, ...rollupDay(readEvents(f.file).events) };
  }
  const closed = mergeRollups(closedFiles.map((f) => days[f.day]));
  try {
    writeAtomic(daysFile(project), JSON.stringify({ version: INDEX_VERSION, days }));
    writeAtomic(indexFile(project), JSON.stringify({ version: INDEX_VERSION, fingerprint, closed }));
  } catch {
    // the index is only a cache
  }
  return { events, closed };
}

function ledgerFor(project, { mission, day, eventsPath, agents = [], session = null }) {
  if (eventsPath) return computeLedger(project, { mission, day, agents, session, events: readEvents(eventsPath).events });
  return computeLedger(project, { mission, day, agents, session, ...loadLedgerInput(project, day) });
}

// B6. The cost signal lags: OpenTelemetry is exported in batches (OTEL_LOGS_EXPORT_INTERVAL, 5 s in the recommended
// setup) and the statusline refreshes after an answer, so when a tool call is checked the request that emitted it, and
// often the one before, are not counted yet. The transcript has them already (Claude Code writes each answer with its
// requestId, the request_id of OpenTelemetry, and its token usage). Their cost is estimated from their tokens at the
// rate this session actually paid for its reported requests (cost / weighted tokens, per model); the next request is
// estimated the same way, from the context the last one left. Weights are the ratios of Anthropic's list prices (output
// 5x input, cache read 0.1x, cache write 1.25x for 5 minutes and 2x for 1 hour): only their ratios matter, the absolute
// rate comes from the session's own costs, so Leashr still has no price grid. Without a readable transcript or a
// reported request to calibrate on, there is no estimate and the cap decides on the reported spend as before.
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

// The requests of the transcript tail, in order, once each: { id, model, usage, ts }; hasToolUse: whether the answer
// that holds the tool call `toolUseId` is written yet.
function transcriptRequests(file, toolUseId = null) {
  const byId = new Map();
  let hasToolUse = false;
  const needle = toolUseId ? JSON.stringify(toolUseId) : null;
  for (const line of readTail(file, TRANSCRIPT_TAIL_BYTES).split('\n')) {
    if (!line.includes('"assistant"') || !line.includes('"requestId"')) continue;
    if (needle && line.includes(needle)) hasToolUse = true;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = entry && entry.type === 'assistant' && entry.message && entry.message.usage;
    if (typeof entry.requestId !== 'string' || !usage || typeof usage !== 'object') continue;
    byId.delete(entry.requestId);
    byId.set(entry.requestId, { id: entry.requestId, model: entry.message.model || null, usage, ts: typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : null });
  }
  return { requests: [...byId.values()], hasToolUse };
}

const tokens = (value) => (Number.isFinite(value) && value > 0 ? value : 0);

function cacheWriteWeight(usage) {
  const split = usage.cache_creation && typeof usage.cache_creation === 'object' ? usage.cache_creation : null;
  if (split && (tokens(split.ephemeral_5m_input_tokens) || tokens(split.ephemeral_1h_input_tokens))) {
    return 1.25 * tokens(split.ephemeral_5m_input_tokens) + 2 * tokens(split.ephemeral_1h_input_tokens);
  }
  return 1.25 * tokens(usage.cache_creation_input_tokens);
}

const requestWeight = (u) => tokens(u.input_tokens) + 5 * tokens(u.output_tokens) + 0.1 * tokens(u.cache_read_input_tokens) + cacheWriteWeight(u);
// The next request reads back as cache what the last one read and wrote, and answers about as long.
const nextWeight = (u) => tokens(u.input_tokens) + 5 * tokens(u.output_tokens) + 0.1 * (tokens(u.cache_read_input_tokens) + tokens(u.cache_creation_input_tokens));

// day: requests of earlier days are left out (the ledger lists the reported requests of the current day only).
// toolUseId: the checked call. Claude Code writes the transcript with a short delay, so the answer that holds this call
// may not be on disk yet (measured on the cap bench, 2026-11-26): it is then counted as one more request, estimated
// like the next one.
function projectSession(transcriptPath, seen, day, toolUseId = null) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  let requests;
  let hasToolUse;
  try {
    ({ requests, hasToolUse } = transcriptRequests(transcriptPath, toolUseId));
    requests = requests.filter((r) => !r.ts || localDay(r.ts) >= day);
  } catch {
    return null;
  }
  if (!requests.length) return null;
  const paid = new Map();
  for (const r of requests) {
    if (!seen.has(r.id) || !seen.get(r.id)) continue;
    for (const key of [r.model, '*']) {
      const into = paid.get(key) || { nano: 0, weight: 0 };
      into.nano += seen.get(r.id);
      into.weight += requestWeight(r.usage);
      paid.set(key, into);
    }
  }
  const rateOf = (model) => {
    const p = paid.get(model) || paid.get('*');
    return p && p.weight > 0 ? p.nano / p.weight : null;
  };
  if (rateOf(null) === null) return null;
  let unseenNano = 0;
  let unseen = 0;
  for (const r of requests) {
    if (seen.has(r.id)) continue;
    unseen += 1;
    unseenNano += Math.round(rateOf(r.model) * requestWeight(r.usage));
  }
  const last = requests[requests.length - 1];
  const nextNano = Math.round(rateOf(last.model) * nextWeight(last.usage));
  if (toolUseId && !hasToolUse) {
    unseen += 1;
    unseenNano += nextNano;
  }
  return { unseen, unseenNano, nextNano };
}

const hasSharedCap = (config) => Boolean(config) && (config.mission_usd !== null || config.day_usd !== null);
const agentCapOf = (config, agent) => (config && agent && Object.prototype.hasOwnProperty.call(config.agent_usd, agent) ? config.agent_usd[agent] : null);

function scopes(config, ledger, agent = null) {
  const list = [];
  const agentCap = agentCapOf(config, agent);
  if (agentCap !== null && ledger.agentSpend[agent]) {
    const spend = ledger.agentSpend[agent];
    const masked = spend.maskedNano ? ` (includes ${usd(spend.maskedNano)} of requests whose agent name is masked as "custom": set OTEL_LOG_TOOL_DETAILS=1)` : '';
    list.push({ scope: `agent:${agent}`, rule: 'cap-agent', label: `agent ${agent} ${ledger.mission ? `in mission ${ledger.mission}` : 'today'}${masked}`, capNano: toNano(agentCap), spentNano: spend.nano, maskedNano: spend.maskedNano });
  }
  if (config.mission_usd !== null && ledger.mission) {
    list.push({ scope: 'mission', rule: 'cap-mission', label: `mission ${ledger.mission}`, capNano: toNano(config.mission_usd), spentNano: ledger.missionNano });
  }
  if (config.day_usd !== null) {
    list.push({ scope: 'day', rule: 'cap-day', label: `day ${ledger.day}`, capNano: toNano(config.day_usd), spentNano: ledger.dayNano });
  }
  return list;
}

const usd = (nano) => `$${fromNano(nano).toFixed(4)}`;

function liveness({ ledger, session, nowMs, config, heartbeat }) {
  const staleMs = config.stale_seconds * 1000;
  const state = ledger.states.get(session);
  if (state && nowMs - state.updated_at <= staleMs) return { live: true, via: 'statusline' };
  const collectorUp = heartbeat && nowMs - heartbeat.updated_at <= staleMs;
  if (collectorUp && ledger.otelSessions.has(session)) return { live: true, via: 'otel' };
  if (state) {
    return { live: false, rule: 'state_stale', reason: `the statusline cost state of this session is ${Math.round((nowMs - state.updated_at) / 1000)} s old (limit ${config.stale_seconds} s): the Leashr statusline is not refreshing.` };
  }
  if (heartbeat && !collectorUp) {
    return { live: false, rule: 'state_stale', reason: `the cost collector heartbeat is ${Math.round((nowMs - heartbeat.updated_at) / 1000)} s old (limit ${config.stale_seconds} s): the lsh-cost collector is not running.` };
  }
  if (collectorUp) {
    return { live: false, waitable: true, rule: 'signal_missing', reason: 'the collector is running but no OpenTelemetry cost arrived for this session: is telemetry enabled for this agent (CLAUDE_CODE_ENABLE_TELEMETRY=1, OTLP http/json to the collector)?' };
  }
  return { live: false, rule: 'signal_missing', reason: 'no cost signal for this session: no Leashr statusline state (interactive sessions) and no running lsh-cost collector (OpenTelemetry).' };
}

// A per-agent cap reads OpenTelemetry only (the statusline has no detail per agent): the collector must be up and
// this sub-agent's own requests must have reached it.
function agentLiveness({ ledger, agentId, nowMs, config, heartbeat }) {
  const staleMs = config.stale_seconds * 1000;
  if (!heartbeat) return { live: false, rule: 'signal_missing', reason: 'a per-agent cap reads OpenTelemetry cost only, and no lsh-cost collector is running (the statusline has no detail per agent).' };
  if (nowMs - heartbeat.updated_at > staleMs) return { live: false, rule: 'state_stale', reason: `a per-agent cap reads OpenTelemetry cost only, and the collector heartbeat is ${Math.round((nowMs - heartbeat.updated_at) / 1000)} s old (limit ${config.stale_seconds} s).` };
  if (agentId && !ledger.agentIds.has(agentId)) return { live: false, waitable: true, rule: 'signal_missing', reason: 'the collector is running but no OpenTelemetry cost arrived for this agent: is telemetry enabled for this session?' };
  return { live: true };
}

// Pure decision. Order: kill switch, configuration, cap reached, signal liveness (tool calls only), warning.
// agent/agentId: agent_type and agent_id of the hook input (absent in the main session).
// The mission and day scopes with this session's unreported requests and its next request added (see projectSession).
// A statusline state fresher than OpenTelemetry already holds some of them: only what OpenTelemetry plus the estimate
// adds above the counted spend of the session is added.
function projectedScopes(list, ledger, session, projection) {
  if (!projection) return [];
  const row = ledger.rows.find((r) => r.session === session);
  return list.filter((s) => s.scope === 'mission' || s.scope === 'day').map((s) => {
    const otel = row ? (s.scope === 'mission' ? row.otel_mission_nano : row.otel_day_nano) : 0;
    const counted = row ? (s.scope === 'mission' ? row.mission_nano : row.day_nano) : 0;
    const unreportedNano = Math.max(0, otel + projection.unseenNano - counted);
    return { ...s, unreportedNano, projectedNano: s.spentNano + unreportedNano + projection.nextNano };
  });
}

function decide({ config, kill, ledger, session, nowMs, heartbeat, hook, agent = null, agentId = null, projection = null }) {
  if (kill && kill.on) {
    return { decision: 'deny', type: 'cap.denied', rule: 'kill_switch', decided_by: 'kill_switch', reason: `Leashr kill switch is on${kill.reason ? ` (${kill.reason})` : ''}. Every tool call and prompt is blocked until a human runs "cap.js resume".` };
  }
  const agentCapped = agentCapOf(config, agent) !== null;
  if (!hasSharedCap(config) && !agentCapped) {
    return { decision: 'defer', type: 'cap.deferred', rule: 'no_cap', decided_by: 'cap', reason: 'No spending cap configured.' };
  }
  const list = scopes(config, ledger, agent);
  const reached = list.filter((s) => s.spentNano >= s.capNano);
  if (reached.length) {
    const first = reached[0];
    return {
      decision: 'deny', type: 'cap.reached', rule: first.rule, decided_by: 'cap', scope: first.scope,
      reason: `Leashr spending cap reached: ${reached.map((s) => `${s.label} has spent ${usd(s.spentNano)} of its ${usd(s.capNano)} cap`).join('; ')}. ${hook === 'UserPromptSubmit' ? 'Prompt blocked before any spend.' : 'Tool call blocked before it ran.'} Do not retry; ask the user to raise the cap or end the mission.`,
    };
  }
  if (ledger.unreadable.length) {
    return { decision: 'deny', type: 'cap.denied', rule: 'state_unreadable', decided_by: 'state_unreadable', reason: `Leashr cannot read cost state ${ledger.unreadable.join(', ')} in .leashr/state/sessions; spend is unknown, failing closed.` };
  }
  if (hook === 'PreToolUse' && hasSharedCap(config)) {
    const live = liveness({ ledger, session, nowMs, config, heartbeat });
    if (!live.live) return { decision: 'deny', type: 'cap.denied', rule: live.rule, decided_by: live.rule, waitable: Boolean(live.waitable), reason: `Leashr spending cap cannot see this session's spend, failing closed: ${live.reason}` };
  }
  if (hook === 'PreToolUse' && agentCapped) {
    const live = agentLiveness({ ledger, agentId, nowMs, config, heartbeat });
    if (!live.live) return { decision: 'deny', type: 'cap.denied', rule: live.rule, decided_by: live.rule, scope: `agent:${agent}`, waitable: Boolean(live.waitable), reason: `Leashr spending cap of ${agent} cannot see its spend, failing closed: ${live.reason}` };
  }
  const crossing = projectedScopes(list, ledger, session, projection).filter((s) => s.projectedNano >= s.capNano);
  if (crossing.length) {
    const first = crossing[0];
    const pending = projection.unseen === 1 ? '1 request' : `${projection.unseen} requests`;
    return {
      decision: 'deny', type: 'cap.reached', rule: first.rule, decided_by: 'cap', scope: first.scope, projected_usd: fromNano(first.projectedNano),
      reason: `Leashr spending cap reached: ${crossing.map((s) => `${s.label} has spent ${usd(s.spentNano)}${s.unreportedNano ? ` (${usd(s.spentNano + s.unreportedNano)} with ${pending} not yet reported by the collector, estimated)` : ''} and the next request is estimated at ${usd(projection.nextNano)}: ${usd(s.projectedNano)} against its ${usd(s.capNano)} cap`).join('; ')}. ${hook === 'UserPromptSubmit' ? 'Prompt blocked before any spend.' : 'Tool call blocked before it ran.'} Do not retry; ask the user to raise the cap or end the mission.`,
    };
  }
  const warned = list.filter((s) => s.spentNano >= Math.round(s.capNano * config.warn_ratio));
  if (warned.length) {
    const first = warned[0];
    return { decision: 'defer', type: 'cap.warned', rule: `warn-${first.scope}`, decided_by: 'cap', scope: first.scope, reason: `Leashr: ${warned.map((s) => `${s.label} has spent ${usd(s.spentNano)} of its ${usd(s.capNano)} cap (${Math.floor((s.spentNano / s.capNano) * 100)}%)`).join('; ')}.` };
  }
  return { decision: 'defer', type: 'cap.deferred', rule: 'under_cap', decided_by: 'cap', reason: 'Under every cap.' };
}

function readStdin(stream, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve({ timedOut: true, text: '' }), timeoutMs);
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, text: Buffer.concat(chunks).toString('utf8') });
    });
    stream.on('error', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, text: '' });
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseNow(value) {
  if (value === null || value === undefined) return null;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) throw new CapError(`--now must be epoch milliseconds or an ISO date, got "${value}"`);
  return ms;
}

// Same target as lsh-rules: the command, or the path with "\" turned into "/".
function targetOf(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  if (typeof toolInput.command === 'string') return toolInput.command;
  const file = [toolInput.file_path, toolInput.path, toolInput.notebook_path].find((v) => typeof v === 'string');
  if (file) return file.replace(/\\/g, '/');
  return typeof toolInput.url === 'string' ? toolInput.url : '';
}

// Which agent sent the hook input, by the criteria of adaptPayload in lsh-rules/scripts/evaluate.js (test/agents.test.js
// checks both on every captured payload): Antigravity sends camelCase fields (toolCall, conversationId, hookEventName),
// Cursor a cursor_version, Codex a turn_id. Antigravity's input is renamed to the fields read here.
function adaptInput(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { payload, format: 'claude' };
  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : null;
  if ((payload.tool_name === undefined && toolCall && typeof toolCall.name === 'string') || typeof payload.hookEventName === 'string') {
    const args = toolCall && toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
    return {
      format: 'agy',
      payload: { session_id: payload.conversationId, cwd: payload.cwd, tool_name: toolCall ? toolCall.name : undefined, tool_use_id: toolCall ? toolCall.id : undefined, tool_input: { command: args.CommandLine, file_path: args.Path } },
    };
  }
  if (typeof payload.cursor_version === 'string') return { payload, format: 'cursor' };
  return { payload, format: typeof payload.turn_id === 'string' ? 'codex' : 'claude' };
}

// input: the stdin read ({ timedOut, text }); payload: its adapted JSON, or null when it is not a JSON object.
async function hookDecision({ hook, options, input, payload, env, cwd, started = process.hrtime.bigint() }) {
  const clock = () => (options.now !== null ? options.now : Date.now());
  let result = null;
  if (input.timedOut) {
    result = { decision: 'deny', type: 'cap.denied', rule: 'timeout', decided_by: 'timeout', reason: `No hook input received within ${options.stdinTimeoutMs} ms.` };
  } else {
    const valid = payload && typeof payload === 'object' && typeof payload.session_id === 'string' && SESSION_ID.test(payload.session_id)
      && (hook !== 'PreToolUse' || (typeof payload.tool_name === 'string' && payload.tool_name));
    if (!valid) {
      result = { decision: 'deny', type: 'cap.denied', rule: 'invalid_input', decided_by: 'invalid_input', reason: `Hook input is not a JSON object with a valid "session_id"${hook === 'PreToolUse' ? ' and "tool_name"' : ''}.` };
      payload = payload && typeof payload === 'object' ? payload : null;
    }
  }
  const project = path.resolve(options.dir || env.CLAUDE_PROJECT_DIR || (payload && payload.cwd) || cwd);
  const eventsPath = path.resolve(options.events || eventsFile(project));
  const mission = resolveSessionMission(project, env, payload && payload.session_id, { eventsPath, by: 'cap-hook' }).mission;
  let ledger = null;
  const agent = payload && typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : null;
  const agentId = payload && typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : null;
  let agentCapped = false;
  if (!result) {
    try {
      const config = loadConfig(project);
      const kill = loadKill(project);
      const session = payload.session_id;
      agentCapped = agentCapOf(config, agent) !== null;
      const needsLedger = !kill.on && (hasSharedCap(config) || agentCapped);
      const evaluate = () => {
        const nowMs = clock();
        const day = localDay(new Date(nowMs));
        ledger = needsLedger ? ledgerFor(project, { mission, day, eventsPath: options.events ? eventsPath : null, agents: agentCapped ? [agent] : [], session }) : null;
        const projection = ledger && hasSharedCap(config) ? projectSession(payload.transcript_path, ledger.seen, day, hook === 'PreToolUse' && !agentId && typeof payload.tool_use_id === 'string' ? payload.tool_use_id : null) : null;
        return decide({ config, kill, ledger, session, nowMs, heartbeat: loadHeartbeat(project), hook, agent, agentId, projection });
      };
      result = evaluate();
      const deadline = Date.now() + (config ? config.otel_wait_ms : 0);
      while (result.waitable && Date.now() < deadline) {
        await sleep(POLL_MS);
        result = evaluate();
      }
    } catch (error) {
      if (!(error instanceof CapError)) throw error;
      result = { decision: 'deny', type: 'cap.denied', rule: 'config_error', decided_by: 'config_error', reason: `Leashr cap unavailable, failing closed: ${error.message}` };
    }
  }
  // A prompt is refused only by a reached cap or the kill switch (#243): a broken cap file, a crash or an unreadable state
  // lets the prompt through with a warning, and the tool calls that follow stay guarded (they fail closed).
  if (hook === 'UserPromptSubmit' && result.decision === 'deny' && result.type !== 'cap.reached' && result.rule !== 'kill_switch') {
    result = { decision: 'defer', type: 'cap.warned', rule: result.rule, decided_by: 'prompt_fail_open', reason: `Leashr cap check failed on this prompt (${result.reason}); the prompt goes through, tool calls stay guarded.` };
  }
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  const spend = ledger ? {
    mission_spent_usd: ledger.mission ? fromNano(ledger.missionNano) : null,
    day_spent_usd: fromNano(ledger.dayNano),
    ...(agentCapped && ledger.agentSpend[agent] ? { agent_spent_usd: fromNano(ledger.agentSpend[agent].nano), agent_masked_usd: fromNano(ledger.agentSpend[agent].maskedNano) } : {}),
  } : {};
  let auditError = null;
  try {
    appendEvent(eventsPath, {
      mission,
      type: result.type,
      source: 'lsh-cap',
      session: (payload && payload.session_id) || null,
      agent: agent || (agentId ? null : 'main'),
      agent_id: (payload && payload.agent_id) || null,
      tool_use_id: (payload && payload.tool_use_id) || null,
      tool: (payload && typeof payload.tool_name === 'string' && payload.tool_name) || null,
      hook,
      target: hook === 'PreToolUse' ? redact(targetOf(payload && payload.tool_input)) : null,
      rule: result.rule,
      decision: result.decision,
      decided_by: result.decided_by,
      reason: result.reason,
      scope: result.scope || null,
      ...spend,
      projected_usd: result.projected_usd,
      stopped: stopsSession(result, hook, agentId) || undefined,
      duration_ms: Math.round(durationMs * 100) / 100,
    });
  } catch (error) {
    auditError = error.message;
  }
  if (auditError && result.decision !== 'deny' && hook !== 'UserPromptSubmit') {
    result = { decision: 'deny', type: 'cap.denied', rule: 'audit_error', decided_by: 'audit_error', reason: `Audit log not writable, failing closed: ${auditError}` };
  }
  if (stopsSession(result, hook, agentId)) result.stop = true;
  return result;
}

// B6: once the mission or day cap is reached, the main session is stopped, not only refused this call: after a plain
// refusal the model answers it, and that answer is spend past the cap. A sub-agent is only refused (its caller goes on,
// and is stopped at its own next call).
const stopsSession = (result, hook, agentId) => result.type === 'cap.reached' && hook === 'PreToolUse' && !agentId && (result.scope === 'mission' || result.scope === 'day');

// A refusal in the form each agent enforces (measured on the real agents, 21/11/2026, see SKILL.md): exit 2 for Claude
// Code, Cursor preToolUse and Antigravity PreToolUse. Codex 0.171.0 reports an exit 2 as a failed hook and runs the call
// or the prompt; it enforces a JSON refusal with exit 0, the one evaluate.js gives on PreToolUse and {"decision":"block"}
// on UserPromptSubmit. Antigravity 1.5.14 runs the model despite an exit 2 on PreInvocation (where "cap.js prompt" goes);
// it stops the turn on terminationBehavior "terminate".
function denyOutput(hook, format, reason) {
  if (format === 'codex' && hook === 'PreToolUse') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  if (format === 'codex') return { decision: 'block', reason };
  if (format === 'agy' && hook === 'UserPromptSubmit') return { injectSteps: [{ errorMessage: { userMessage: reason } }], terminationBehavior: 'terminate' };
  return null;
}

// The warning is a Claude Code systemMessage; the other agents get no output (their success answer).
// A stop is Claude Code's continue:false, read only with exit 0 (measured on 2.1.310: the run ends with terminal_reason
// "hook_stopped" and the refused call does not run); the other agents get their refusal.
function renderHook(result, hook, format = 'claude') {
  if (result.decision === 'deny') {
    const what = hook === 'UserPromptSubmit' ? 'this prompt' : 'this tool call';
    const stderr = `Leashr blocked ${what} (cap rule ${result.rule}): ${result.reason}\n`;
    if (result.stop && format === 'claude') {
      const reason = `${stderr.trim()} Leashr stopped the session.`;
      return { code: 0, stdout: `${JSON.stringify({ continue: false, stopReason: reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`, stderr };
    }
    const output = denyOutput(hook, format, stderr.trim());
    return output ? { code: 0, stdout: `${JSON.stringify(output)}\n`, stderr } : { code: 2, stdout: '', stderr };
  }
  if (result.type === 'cap.warned' && format === 'claude') return { code: 0, stdout: `${JSON.stringify({ systemMessage: result.reason })}\n`, stderr: '' };
  return { code: 0, stdout: '', stderr: '' };
}

function sessionStateFile(project, session) {
  return path.join(capPaths(project).sessions, `${session}.json`);
}

function rateLimitWindows(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  const windows = {};
  for (const [key, value] of Object.entries(rateLimits)) {
    if (!value || typeof value !== 'object' || typeof value.used_percentage !== 'number') continue;
    windows[key] = { used_percentage: value.used_percentage, resets_at: typeof value.resets_at === 'number' ? value.resets_at : null };
  }
  return Object.keys(windows).length ? windows : null;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Exclusive-create lock around a read-modify-write. A lock older than LOCK_STALE_MS belongs to a dead
// process and is taken over; a live lock that does not clear within LOCK_WAIT_MS throws (the caller fails closed).
function withStateLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const claimed = `${lock}.stale.${process.pid}`;
          fs.renameSync(lock, claimed);
          fs.rmSync(claimed, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new CapError(`cost state ${path.basename(file)} is locked by another process`);
      sleepMs(10);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function appendQuotaSample(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (fs.statSync(file).size > QUOTA_MAX_BYTES) {
      const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-QUOTA_KEEP_LINES);
      writeAtomic(file, `${kept.join('\n')}\n`);
    }
  } catch {
    // no file yet
  }
  fs.appendFileSync(file, line);
}

function updateState(project, input, nowMs, env) {
  if (typeof input.session_id !== 'string' || !SESSION_ID.test(input.session_id)) throw new CapError('statusline input has no valid session_id');
  const cost = input.cost && Number(input.cost.total_cost_usd);
  if (!Number.isFinite(cost) || cost < 0) throw new CapError('statusline input has no cost.total_cost_usd');
  const file = sessionStateFile(project, input.session_id);
  return withStateLock(file, () => {
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      previous = null;
    }
    const total = toNano(cost);
    const before = previous && Number.isFinite(previous.total_nano) ? previous.total_nano : null;
    const delta = before === null ? total : total >= before ? total - before : total;
    const day = localDay(new Date(nowMs));
    const mission = resolveSessionMission(project, env, input.session_id, { by: 'statusline' }).mission;
    const byDay = { ...((previous && previous.by_day_nano) || {}) };
    const byMission = { ...((previous && previous.by_mission_nano) || {}) };
    byDay[day] = (byDay[day] || 0) + delta;
    byMission[mission || NO_MISSION] = (byMission[mission || NO_MISSION] || 0) + delta;
    const windows = rateLimitWindows(input.rate_limits);
    const state = {
      session: input.session_id,
      mission,
      model: (input.model && input.model.id) || null,
      total_nano: total,
      by_day_nano: byDay,
      by_mission_nano: byMission,
      rate_limits: windows,
      updated_at: nowMs,
    };
    writeAtomic(file, JSON.stringify(state));
    if (windows && JSON.stringify(windows) !== JSON.stringify(previous && previous.rate_limits)) {
      appendQuotaSample(capPaths(project).quota, `${JSON.stringify({ ts: new Date(nowMs).toISOString(), session: input.session_id, windows })}\n`);
    }
    return state;
  });
}

function summaryLine(project, env, nowMs, sessionTotal) {
  let config;
  let kill;
  try {
    config = loadConfig(project);
    kill = loadKill(project);
  } catch (error) {
    return `leashr cap ERROR: ${error.message}`;
  }
  if (kill.on) return 'leashr KILL SWITCH ON: tools and prompts blocked ("cap.js resume" to lift)';
  const session = sessionTotal === null ? '' : ` | session ${usd(sessionTotal)}`;
  if (!config || (config.mission_usd === null && config.day_usd === null)) return `leashr no cap${session}`;
  const mission = resolveMission(project, env).mission;
  const ledger = ledgerFor(project, { mission, day: localDay(new Date(nowMs)), eventsPath: null });
  const parts = scopes(config, ledger).map((s) => `${s.scope === 'mission' ? ledger.mission : 'today'} ${usd(s.spentNano)}/${usd(s.capNano)}${s.spentNano >= s.capNano ? ' REACHED' : ''}`);
  if (config.mission_usd !== null && !ledger.mission) parts.unshift('no mission');
  return `leashr ${parts.join(' | ')}${session}`;
}

function runChain(project, raw, env) {
  let chain;
  try {
    chain = readJsonFile(capPaths(project).chain, 'statusline chain file');
  } catch (error) {
    return `(chained statusline: ${error.message})`;
  }
  if (!chain || typeof chain.command !== 'string' || !chain.command) return null;
  const result = spawnSync(chain.command, { input: raw, shell: env.SHELL || true, encoding: 'utf8', timeout: CHAIN_TIMEOUT_MS, env, windowsHide: true });
  // A statusline that never reads its input (`echo …`) exits before the input is written: EPIPE, but its output is complete.
  const error = result.error && !(result.error.code === 'EPIPE' && result.status === 0) ? result.error : null;
  if (error || result.status !== 0) return `(chained statusline failed${error ? `: ${error.code || error.message}` : `: exit ${result.status}`})`;
  return result.stdout.replace(/\s+$/, '');
}

// The key statusline.sh compares, cut from the raw input with the same string operations it uses (no JSON parser in
// sh): the session id and the cost as written by Claude Code. Null when either is missing.
function statuslineKey(text) {
  const after = (marker) => {
    const at = text.indexOf(marker);
    return at === -1 ? null : text.slice(at + marker.length);
  };
  let session = after('"session_id":');
  let cost = after('"total_cost_usd":');
  if (session === null || cost === null || !session.includes('"')) return null;
  session = session.slice(session.indexOf('"') + 1);
  session = session.slice(0, session.includes('"') ? session.indexOf('"') : session.length);
  cost = cost.replace(/^ */, '').split(/[ ,}]/)[0];
  return SESSION_ID.test(session) && cost ? `${session} ${cost}` : null;
}

function writeStatuslineCache(project, text, line) {
  const key = statuslineKey(text);
  if (!key || line.includes('\n')) return;
  try {
    writeAtomic(path.join(capPaths(project).sessions, `${key.split(' ')[0]}.line`), `${key}\n${line}\n`);
  } catch {
    // The cache only saves a Node start; without it statusline.sh starts Node again.
  }
}

async function statusline({ options, stdin, env, cwd }) {
  const nowMs = options.now !== null ? options.now : Date.now();
  const input = await readStdin(stdin, 2000);
  let data = null;
  try {
    data = JSON.parse(input.text);
  } catch {
    data = null;
  }
  const workspace = data && data.workspace && typeof data.workspace === 'object' ? data.workspace : {};
  const project = path.resolve(options.dir || workspace.project_dir || env.CLAUDE_PROJECT_DIR || (data && data.cwd) || cwd);
  let line;
  try {
    if (!data) throw new CapError('statusline input is not JSON');
    const state = updateState(project, data, nowMs, env);
    line = summaryLine(project, env, nowMs, state.total_nano);
    if (!fs.existsSync(capPaths(project).chain)) writeStatuslineCache(project, input.text, line);
  } catch (error) {
    line = `leashr cap state NOT written (${error.message}): tool calls will be blocked`;
  }
  const chained = runChain(project, input.text, env);
  return chained ? `${chained}\n${line}` : line;
}

function status(project, options, env) {
  const nowMs = options.now !== null ? options.now : Date.now();
  const config = loadConfig(project);
  const kill = loadKill(project);
  const mission = resolveMission(project, env).mission;
  const capped = config ? Object.keys(config.agent_usd) : [];
  const ledger = ledgerFor(project, { mission, day: localDay(new Date(nowMs)), eventsPath: options.events ? path.resolve(options.events) : null, agents: capped });
  const heartbeat = loadHeartbeat(project);
  const agents = capped.map((agent) => {
    const spend = ledger.agentSpend[agent];
    return { agent, cap_usd: config.agent_usd[agent], spent_usd: fromNano(spend.nano), masked_usd: fromNano(spend.maskedNano), reached: spend.nano >= toNano(config.agent_usd[agent]) };
  });
  const report = {
    project,
    kill_switch: kill,
    config,
    mission,
    day: ledger.day,
    scopes: config ? scopes(config, ledger).map((s) => ({ scope: s.scope, rule: s.rule, label: s.label, cap_usd: fromNano(s.capNano), spent_usd: fromNano(s.spentNano), reached: s.spentNano >= s.capNano })) : [],
    mission_spent_usd: mission ? fromNano(ledger.missionNano) : null,
    day_spent_usd: fromNano(ledger.dayNano),
    agents,
    signals: {
      collector: heartbeat ? { age_seconds: Math.round((nowMs - heartbeat.updated_at) / 1000) } : null,
      statusline_sessions: ledger.states.size,
      otel_sessions: ledger.otelSessions.size,
      unreadable_states: ledger.unreadable,
    },
    sessions: ledger.rows.map((r) => ({ ...r, mission_usd: fromNano(r.mission_nano), day_usd: fromNano(r.day_nano) })),
  };
  return report;
}

function formatStatus(report) {
  const out = [`Leashr cap - ${report.project.replace(/\\/g, '/')}`];
  out.push(`Kill switch: ${report.kill_switch.on ? `ON${report.kill_switch.reason ? ` (${report.kill_switch.reason})` : ''}` : 'off'}`);
  if (!report.config) out.push('Caps: none (.leashr/cap.json absent). Set one with: cap.js set --mission <usd> --day <usd>');
  else out.push(`Caps: mission ${report.config.mission_usd === null ? 'none' : `$${report.config.mission_usd}`}, day ${report.config.day_usd === null ? 'none' : `$${report.config.day_usd}`}, warning at ${Math.round(report.config.warn_ratio * 100)}%, state stale after ${report.config.stale_seconds} s`);
  out.push(`Current mission: ${report.mission || '(none: the mission cap does not apply)'}`);
  for (const s of report.scopes) out.push(`  ${s.label}: $${s.spent_usd.toFixed(6)} of $${s.cap_usd.toFixed(6)}${s.reached ? '  REACHED' : ''}`);
  if (report.mission) out.push(`Spent on mission ${report.mission}: $${report.mission_spent_usd.toFixed(6)} (estimated by Claude Code)`);
  out.push(`Spent today (${report.day}, local time, this project): $${report.day_spent_usd.toFixed(6)}`);
  for (const a of report.agents) {
    out.push(`  agent ${a.agent} (${report.mission ? `mission ${report.mission}` : 'today'}, OpenTelemetry only): $${a.spent_usd.toFixed(6)} of $${a.cap_usd.toFixed(6)}${a.masked_usd ? `, of which $${a.masked_usd.toFixed(6)} masked as "custom" (set OTEL_LOG_TOOL_DETAILS=1)` : ''}${a.reached ? '  REACHED' : ''}`);
  }
  const c = report.signals.collector;
  out.push(`Signals: collector ${c ? `heartbeat ${c.age_seconds} s ago` : 'never seen'}, OpenTelemetry sessions ${report.signals.otel_sessions}, statusline sessions ${report.signals.statusline_sessions}${report.signals.unreadable_states.length ? `, UNREADABLE states ${report.signals.unreadable_states.join(', ')}` : ''}`);
  for (const r of report.sessions) {
    out.push(`  ${String(r.session).slice(0, 8)}  otel requests ${String(r.otel_requests).padStart(3)}  statusline ${r.statusline ? 'yes' : 'no '}  mission $${r.mission_usd.toFixed(6)}  today $${r.day_usd.toFixed(6)}`);
  }
  return `${out.join('\n')}\n`;
}

function parseUsdOption(value, label) {
  if (value === 'off' || value === 'none') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new CapError(`${label} must be a positive number of USD or "off"`);
  return number;
}

function setCaps(project, options, env, out) {
  const current = readJsonFile(capPaths(project).config, 'cap file');
  const next = current === undefined ? { version: 1 } : { ...current };
  if (options.mission !== undefined) next.mission_usd = parseUsdOption(options.mission, '--mission');
  if (options.day !== undefined) next.day_usd = parseUsdOption(options.day, '--day');
  if (options.warn !== undefined) next.warn_ratio = Number(options.warn);
  for (const pair of options.agents) {
    const index = pair.lastIndexOf('=');
    if (index <= 0) throw new CapError(`--agent expects <name>=<usd|off>, got "${pair}"`);
    const name = pair.slice(0, index);
    const amount = parseUsdOption(pair.slice(index + 1), `--agent ${name}`);
    next.agent_usd = { ...(next.agent_usd || {}) };
    if (amount === null) delete next.agent_usd[name];
    else next.agent_usd[name] = amount;
    if (!Object.keys(next.agent_usd).length) delete next.agent_usd;
  }
  const config = validateConfig(next);
  writeAtomic(capPaths(project).config, `${JSON.stringify(next, null, 2)}\n`);
  appendEvent(eventsFile(project), {
    mission: resolveMission(project, env).mission,
    type: 'cap.set',
    source: 'lsh-cap',
    mission_cap_usd: config.mission_usd,
    day_cap_usd: config.day_usd,
    warn_ratio: config.warn_ratio,
    agent_cap_usd: Object.keys(config.agent_usd).length ? config.agent_usd : null,
  });
  const agentCaps = Object.entries(config.agent_usd).map(([name, amount]) => `${name} $${amount}`).join(', ');
  out(`Caps written to .leashr/cap.json: mission ${config.mission_usd === null ? 'none' : `$${config.mission_usd}`}, day ${config.day_usd === null ? 'none' : `$${config.day_usd}`}${agentCaps ? `, agents ${agentCaps}` : ''}, warning at ${Math.round(config.warn_ratio * 100)}%.`);
}

function setKill(project, on, options, env, out) {
  const at = new Date(options.now !== null ? options.now : Date.now()).toISOString();
  const reason = options.reason ? redact(options.reason) : null;
  const data = on ? { on: true, reason, at } : { on: false, at };
  writeAtomic(capPaths(project).kill, `${JSON.stringify(data, null, 2)}\n`);
  appendEvent(eventsFile(project), {
    mission: resolveMission(project, env).mission,
    type: on ? 'cap.kill_on' : 'cap.kill_off',
    source: 'lsh-cap',
    reason: on ? reason : null,
  });
  out(on ? `Kill switch ON${reason ? ` (${reason})` : ''}: every tool call and prompt is now blocked in this project.` : 'Kill switch off.');
}

function parseArgs(argv) {
  const options = { verb: argv[0], dir: null, events: null, now: null, json: false, reason: null, stdinTimeoutMs: DEFAULT_STDIN_TIMEOUT_MS, mission: undefined, day: undefined, warn: undefined, agents: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--events') options.events = argv[++i];
    else if (arg === '--now') options.now = parseNow(argv[++i]);
    else if (arg === '--json') options.json = true;
    else if (arg === '--reason') options.reason = argv[++i];
    else if (arg === '--mission') options.mission = argv[++i];
    else if (arg === '--day') options.day = argv[++i];
    else if (arg === '--warn') options.warn = argv[++i];
    else if (arg === '--agent') options.agents.push(String(argv[++i]));
    else if (arg === '--stdin-timeout-ms') options.stdinTimeoutMs = Number(argv[++i]);
    else throw new CapError(`Unknown option: ${arg}`);
  }
  return options;
}

const USAGE = `Usage: cap.js <command> [--dir <project>]
  status [--json]                         spend against the caps, signals, sessions
  set [--mission <usd|off>] [--day <usd|off>] [--agent <name>=<usd|off>]... [--warn <ratio>]
  kill [--reason <text>] | resume         kill switch: block every tool call and prompt
  guard                                   PreToolUse hook (JSON on stdin)
  prompt                                  UserPromptSubmit hook (JSON on stdin)
  statusline                              statusline command (JSON on stdin)`;

async function main() {
  const isHook = ['guard', 'prompt'].includes(process.argv[2]);
  // Reader closed early (| head): finish quietly, keep the exit code. Any other stdout error is fatal. A hook refusal
  // carried on stdout (Claude Code stop, Codex and Antigravity JSON) is lost with it, so it falls back to code 2: Claude
  // Code then refuses the call (without stopping the session); Codex and Antigravity PreInvocation have no other channel.
  let refusing = false;
  process.stdout.on('error', (error) => {
    if (refusing) process.exitCode = 2;
    if (error.code === 'EPIPE') return;
    if (!isHook) throw error;
    process.stderr.write(`Leashr cap hook: stdout error: ${error.message}\n`);
    if (!refusing) process.exitCode = 1;
  });
  const out = (line) => process.stdout.write(`${line}\n`);
  const hooks = { guard: 'PreToolUse', prompt: 'UserPromptSubmit' };
  let options;
  let optionsError = null;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (!isHook) {
      process.stderr.write(`${error.message}\n${USAGE}\n`);
      process.exit(1);
    }
    optionsError = error.message;
    options = parseArgs([process.argv[2]]);
  }
  if (hooks[options.verb]) {
    // The input is read and its agent found before anything is judged, so a bad option or a crash is still refused in
    // the form that agent enforces.
    const hook = hooks[options.verb];
    const started = process.hrtime.bigint();
    const input = await readStdin(process.stdin, options.stdinTimeoutMs);
    let payload = null;
    let format = 'claude';
    if (!input.timedOut) {
      try {
        ({ payload, format } = adaptInput(JSON.parse(input.text)));
      } catch {
        payload = null;
      }
    }
    let rendered;
    // On a prompt, a broken hook warns and lets the prompt through (hookDecision does the same for its own failures).
    const failed = (rule, what, detail) => (hook === 'UserPromptSubmit'
      ? { decision: 'defer', type: 'cap.warned', rule, reason: `Leashr cap check failed on this prompt (${what}: ${detail}); the prompt goes through, tool calls stay guarded.` }
      : { decision: 'deny', rule, reason: `${what}, failing closed: ${detail}` });
    try {
      const result = optionsError
        ? failed('invalid_options', 'Leashr cap hook misconfigured', optionsError)
        : await hookDecision({ hook, options, input, payload, env: process.env, cwd: process.cwd(), started });
      rendered = renderHook(result, hook, format);
      refusing = result.decision === 'deny';
    } catch (error) {
      const result = failed('crash', 'Leashr cap hook crashed', error.message);
      rendered = renderHook(result, hook, format);
      refusing = result.decision === 'deny';
    }
    if (rendered.stdout) process.stdout.write(rendered.stdout);
    if (rendered.stderr) process.stderr.write(rendered.stderr);
    process.exitCode = rendered.code;
    process.stdin.destroy();
    return;
  }
  if (options.verb === 'statusline') {
    let line;
    try {
      line = await statusline({ options, stdin: process.stdin, env: process.env, cwd: process.cwd() });
    } catch (error) {
      line = `leashr cap statusline error: ${error.message}`;
    }
    process.stdout.write(line);
    process.stdin.destroy();
    return;
  }
  const project = path.resolve(options.dir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  try {
    if (options.verb === 'status') {
      const report = status(project, options, process.env);
      process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatStatus(report));
      process.exit(report.scopes.some((s) => s.reached) || report.agents.some((a) => a.reached) || report.kill_switch.on ? 3 : 0);
    } else if (options.verb === 'set') setCaps(project, options, process.env, out);
    else if (options.verb === 'kill') setKill(project, true, options, process.env, out);
    else if (options.verb === 'resume') setKill(project, false, options, process.env, out);
    else throw new CapError(USAGE);
  } catch (error) {
    if (!(error instanceof CapError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = {
  CapError, DEFAULTS, validateConfig, loadConfig, loadKill, computeLedger, decide, liveness, adaptInput, hookDecision, renderHook,
  updateState, withStateLock, rateLimitWindows, statusline, statuslineKey, readStates, status, formatStatus, parseArgs, capPaths, sessionStateFile, loadLedgerInput,
};
