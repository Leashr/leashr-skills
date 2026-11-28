'use strict';
// Shared event helpers. The same file ships in every lsh-* skill that reads or writes
// the journal (.mission/events/), so that each skill folder works on its own; tests check the copies match.
const fs = require('node:fs');
const path = require('node:path');

const FIELDS = ['ts', 'mission', 'slug', 'type', 'model', 'effort', 'tier', 'tokens_in', 'tokens_out', 'cost_usd_est', 'source'];
const MISSION_ATTRIBUTE = 'leashr.mission';
const NANO = 1e9;
const TARGET_MAX_LENGTH = 300;

// Journal layout: one file per local day, .mission/events/YYYY-MM-DD.jsonl. The legacy single file
// .mission/events.jsonl is still read; migrateLegacy() splits it into day files.
function eventsDir(projectDir) {
  return path.join(projectDir, '.mission', 'events');
}

function legacyEventsFile(projectDir) {
  return path.join(projectDir, '.mission', 'events.jsonl');
}

function dayFile(projectDir, day) {
  return path.join(eventsDir(projectDir), `${day}.jsonl`);
}

// The file a writer appends to now. Long-lived writers must call it at each append.
function eventsFile(projectDir, date = new Date()) {
  return dayFile(projectDir, localDay(date));
}

function currentFile(projectDir) {
  return path.join(projectDir, '.mission', 'current.json');
}

function buildEvent(fields) {
  const event = {};
  for (const key of FIELDS) event[key] = fields[key] === undefined ? null : fields[key];
  if (!event.ts) event.ts = new Date().toISOString();
  for (const [key, value] of Object.entries(fields)) {
    if (!(key in event) && value !== undefined) event[key] = value;
  }
  return event;
}

function appendEvent(file, fields) {
  const event = buildEvent(fields);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(event) + '\n');
  return event;
}

function readEvents(file) {
  const result = { events: [], unparsable: 0 };
  if (!fs.existsSync(file)) return result;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      result.events.push(JSON.parse(line));
    } catch {
      result.unparsable += 1;
    }
  }
  return result;
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

function listDayFiles(projectDir) {
  const dir = eventsDir(projectDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map((name) => DAY_FILE.exec(name))
    .filter(Boolean)
    .map((match) => ({ day: match[1], file: path.join(dir, match[0]) }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
}

// Legacy file, then day files in order. fromDay/toDay (YYYY-MM-DD, inclusive) limit the day files read.
function readProjectEvents(projectDir, { fromDay = null, toDay = null } = {}) {
  const result = readEvents(legacyEventsFile(projectDir));
  for (const { day, file } of listDayFiles(projectDir)) {
    if ((fromDay && day < fromDay) || (toDay && day > toDay)) continue;
    const part = readEvents(file);
    for (const event of part.events) result.events.push(event);
    result.unparsable += part.unparsable;
  }
  return result;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Splits the legacy file into day files (by the local day of each event's ts), then renames it
// events.jsonl.migrated. The rename to events.jsonl.migrating is the claim: a concurrent caller waits for it.
// A claim older than 30 s is a crashed migration and is redone (events already moved may then be duplicated).
function migrateLegacy(projectDir, { waitMs = 2000 } = {}) {
  const legacy = legacyEventsFile(projectDir);
  const claim = `${legacy}.migrating`;
  const deadline = Date.now() + waitMs;
  while (fs.existsSync(claim) && Date.now() < deadline) sleepMs(20);
  if (fs.existsSync(claim)) {
    if (Date.now() - fs.statSync(claim).mtimeMs < 30000) return 0;
  } else {
    if (!fs.existsSync(legacy)) return 0;
    try {
      fs.renameSync(legacy, claim);
    } catch {
      return 0;
    }
  }
  const byDay = new Map();
  let day = localDay(new Date());
  let count = 0;
  for (const line of fs.readFileSync(claim, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const ts = JSON.parse(line).ts;
      if (ts && Number.isFinite(Date.parse(ts))) day = localDay(ts);
    } catch {
      // an unparsable line stays with the previous event's day
    }
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(line);
    count += 1;
  }
  fs.mkdirSync(eventsDir(projectDir), { recursive: true });
  for (const [d, lines] of byDay) fs.appendFileSync(dayFile(projectDir, d), `${lines.join('\n')}\n`);
  let done = `${legacy}.migrated`;
  if (fs.existsSync(done)) done = `${legacy}.${Date.now()}.migrated`;
  fs.renameSync(claim, done);
  return count;
}

function parseResourceAttributes(value) {
  const attributes = {};
  for (const pair of String(value || '').split(',')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const key = pair.slice(0, index).trim();
    let raw = pair.slice(index + 1).trim();
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep the raw value when it is not percent-encoded
    }
    attributes[key] = raw;
  }
  return attributes;
}

function missionFromEnv(env) {
  const value = parseResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES)[MISSION_ATTRIBUTE];
  return value || null;
}

function readCurrentMission(projectDir) {
  const file = currentFile(projectDir);
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return data && data.mission ? data : null;
}

function resolveMission(projectDir, env) {
  const fromEnv = missionFromEnv(env);
  if (fromEnv) return { mission: fromEnv, from: 'env' };
  try {
    const current = readCurrentMission(projectDir);
    if (current) return { mission: current.mission, from: 'file' };
  } catch {
    return { mission: null, from: 'unreadable' };
  }
  return { mission: null, from: null };
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

function sessionsDir(projectDir) {
  return path.join(projectDir, '.mission', 'sessions');
}

function sessionFile(projectDir, session) {
  return path.join(sessionsDir(projectDir), `${session}.json`);
}

// A session is bound to one mission, for good, the first time any Leashr component (SessionStart hook, rules hook,
// cap hook, collector) sees it with a mission. Hooks and the collector then read the same binding, so a mission
// change after that never splits one session between two missions. The binding file is created atomically
// (hard link): when two components race, one creates it and the other reads the winner.
function readSessionBinding(projectDir, session) {
  if (typeof session !== 'string' || !SESSION_ID.test(session)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(sessionFile(projectDir, session), 'utf8'));
    return data && data.mission ? data : null;
  } catch {
    return null;
  }
}

function listSessionBindings(projectDir) {
  const dir = sessionsDir(projectDir);
  if (!fs.existsSync(dir)) return [];
  const bindings = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const binding = readSessionBinding(projectDir, name.slice(0, -5));
    if (binding) bindings.push(binding);
  }
  return bindings;
}

// candidate: { mission, from } as resolveMission returns it. Returns { mission, created, binding }.
function bindSession(projectDir, session, candidate, { eventsPath = null, by = null, sessionSource = null } = {}) {
  const existing = readSessionBinding(projectDir, session);
  if (existing) return { mission: existing.mission, created: false, binding: existing };
  if (!candidate || !candidate.mission || typeof session !== 'string' || !SESSION_ID.test(session)) {
    return { mission: candidate ? candidate.mission || null : null, created: false, binding: null };
  }
  const binding = { session, mission: candidate.mission, bound_at: new Date().toISOString(), attribution: candidate.from, by };
  const file = sessionFile(projectDir, session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(binding, null, 2)}\n`);
  try {
    fs.linkSync(tmp, file);
  } catch (error) {
    const winner = readSessionBinding(projectDir, session);
    if (winner) return { mission: winner.mission, created: false, binding: winner };
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  appendEvent(eventsPath || eventsFile(projectDir), {
    ts: binding.bound_at,
    mission: binding.mission,
    type: 'mission.session',
    source: 'lsh-mission',
    session,
    session_source: sessionSource,
    attribution: candidate.from,
    bound_by: by,
  });
  return { mission: binding.mission, created: true, binding };
}

// The mission of a session: its binding, made now from the launch environment or current.json when there is none yet.
function resolveSessionMission(projectDir, env, session, options = {}) {
  const resolved = resolveMission(projectDir, env);
  if (typeof session !== 'string' || !SESSION_ID.test(session)) return resolved;
  const bound = bindSession(projectDir, session, resolved, options);
  return bound.binding ? { mission: bound.mission, from: 'session' } : resolved;
}

const toNano = (usd) => Math.round(Number(usd) * NANO);
const fromNano = (nano) => nano / NANO;

// One cost.request per Claude Code API request, keyed by session + request_id.
function dedupeRequests(events) {
  const seen = new Set();
  const requests = [];
  let duplicates = 0;
  for (const event of events) {
    if (event.type !== 'cost.request') continue;
    const id = event.request_id ? `${event.session}|${event.request_id}` : null;
    if (id && seen.has(id)) {
      duplicates += 1;
      continue;
    }
    if (id) seen.add(id);
    requests.push(event);
  }
  return { requests, duplicates };
}

// The first link of a session wins: a session never changes mission.
function sessionMissionMap(events) {
  const map = new Map();
  for (const event of events) {
    if (event.type === 'mission.session' && event.session && event.mission && !map.has(event.session)) map.set(event.session, event.mission);
  }
  return map;
}

// A request takes the mission its session is linked to, even when its leashr.mission attribute says otherwise
// (the attribute is fixed when the agent starts, the link is what the hooks decided on). Without a link, the attribute stands.
function attributedRequests(events) {
  const { requests, duplicates } = dedupeRequests(events);
  const links = sessionMissionMap(events);
  const attributed = requests.map((r) => {
    if (!links.has(r.session) || links.get(r.session) === r.mission) return r;
    return { ...r, mission: links.get(r.session), mission_from: 'session-link', mission_attr: r.mission || null };
  });
  return { requests: attributed, duplicates };
}

function localDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]{0,20}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,20}PRIVATE KEY(?: BLOCK)?-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\b(aws_secret_access_key|SecretAccessKey)(["']?\s*[=:]\s*["']?)[A-Za-z0-9/+=]{16,}/gi, '$1$2[REDACTED]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]'],
  [/\b(authorization|proxy-authorization|cookie|set-cookie|x-[a-z0-9-]*(?:token|key|auth|secret|password)[a-z0-9-]*)(\s*:\s*)[^"'\n]+/gi, '$1$2[REDACTED]'],
  [/\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=[REDACTED]'],
  [/\b((?:[A-Za-z0-9]+_)*KEY)=("[^"]*"|'[^']*'|\S+)/gi, '$1=[REDACTED]'],
  [/(--?(?:password|passwd|token|secret|api-?key|access-?key|secret-access-key|secret-key|private-key|client-secret|auth-token|access-token)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]'],
  [/(\s(?:-u|--user|--proxy-user)(?:=|\s+))(?!\d+:\d+\b)("[^"]*:[^"]*"|'[^']*:[^']*'|[^\s:]+:\S+)/g, '$1[REDACTED]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, '[REDACTED]'],
  [/\blsh_[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, '[REDACTED]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/(:\/\/[^:/\s@]+:)[^@\s]+@/g, '$1[REDACTED]@'],
];

function redact(text, max = TARGET_MAX_LENGTH) {
  let result = String(text === null || text === undefined ? '' : text);
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement);
  return result.length > max ? `${result.slice(0, max)}...` : result;
}

module.exports = {
  FIELDS,
  MISSION_ATTRIBUTE,
  NANO,
  TARGET_MAX_LENGTH,
  eventsDir,
  legacyEventsFile,
  dayFile,
  eventsFile,
  listDayFiles,
  readProjectEvents,
  migrateLegacy,
  currentFile,
  buildEvent,
  appendEvent,
  readEvents,
  parseResourceAttributes,
  missionFromEnv,
  readCurrentMission,
  resolveMission,
  SESSION_ID,
  sessionsDir,
  sessionFile,
  readSessionBinding,
  listSessionBindings,
  bindSession,
  resolveSessionMission,
  toNano,
  fromNano,
  dedupeRequests,
  sessionMissionMap,
  attributedRequests,
  localDay,
  redact,
};
