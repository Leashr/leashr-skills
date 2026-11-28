#!/usr/bin/env node
'use strict';
// lsh-sync: sends the metrics of the local journal to the hosted dashboard (wire format v1, level 1), only after an explicit `link`.
// No dashboard logic here: read the journal, filter it through wire-format.json, send.
//   sync.js link --endpoint <url> [--dir <project>]   token read from stdin, never from an argument
//   sync.js unlink [--dir <project>]
//   sync.js status [--dir <project>]
//   sync.js push [--background] [--dir <project>]   --background: detached, always exits 0, output in <project>/.leashr/state/sync.log
//   sync.js auto on|off [--dir <project>]            adds or removes a SessionEnd hook that runs `push --background`
// Exit codes: 0 ok, 1 usage or not linked, 2 host unreachable or unavailable, 3 token refused, 4 batch rejected.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dedupeRequests, attributedRequests, toNano, legacyEventsFile, listDayFiles } = require('./events.js');
const { scrub } = require('./privacy.js');
const WIRE = require('./wire-format.json');

const EXIT = { ok: 0, usage: 1, unavailable: 2, token: 3, rejected: 4 };
const TOKEN_RE = /^lsh_[A-Za-z0-9_-]{43}$/;
const PREFIX_LENGTH = 12;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
// Column bounds of the events table: an event over them stays local instead of getting the whole batch rejected.
const MAX_CHARS = { mission: 64, session: 128, agent: 128, agent_id: 128, source: 64, model: 128, effort: 32, request_id: 128 };
// The database caps pg_column_size(attrs) at 2048 bytes; the JSON text is kept under half of that.
const MAX_ATTRS_JSON = 1024;
const STRING_FIELDS = new Set(['mission', 'session', 'agent', 'agent_id', 'source', 'model', 'effort', 'request_id', 'title', 'started_at', 'tool', 'tool_kind', 'rule', 'decision', 'decided_by', 'hook', 'scope']);
const INTEGER_FIELDS = new Set(['tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write']);
const NUMBER_FIELDS = new Set(['mission_spent_usd', 'day_spent_usd', 'duration_ms']);
const COLUMNS = new Set([...WIRE.common, ...WIRE.types['cost.request']]);
const USAGE = 'usage: sync.js link --endpoint <https url> [--dir <project>] | unlink | status | push [--background] [--dir <project>] | auto on|off [--dir <project>]';

class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, dir: process.cwd(), endpoint: null, background: false, extra: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--dir') options.dir = rest[++i];
    else if (arg === '--endpoint') options.endpoint = rest[++i];
    else if (arg === '--background') options.background = true;
    else options.extra.push(arg);
  }
  options.dir = path.resolve(options.dir || '.');
  return options;
}

function normalizeEndpoint(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new SyncError(EXIT.usage, `invalid address: --endpoint takes an https URL (${USAGE})`);
  }
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new SyncError(EXIT.usage, '--endpoint must use https (http is accepted for localhost only)');
  if (url.username || url.password || url.search || url.hash) throw new SyncError(EXIT.usage, '--endpoint: no credentials, query or fragment in the address');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

// Credentials: ~/.leashr/credentials, one link per repository (absolute path). Mode 0600 outside Windows.
const credentialsFile = () => path.join(os.homedir(), '.leashr', 'credentials');

function readCredentials() {
  const file = credentialsFile();
  if (!fs.existsSync(file)) return { version: 1, repos: {} };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { version: 1, repos: {}, ...data };
}

function writeJsonAtomic(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') fs.chmodSync(file, mode);
}

const stateFile = (project) => path.join(project, '.leashr', 'state', 'sync.json');

function readState(project) {
  const file = stateFile(project);
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { version: 1, files: {}, ...data };
}

// Journal: legacy single file, then day files; complete lines only, each with its end offset in bytes.
function journalLines(project) {
  const sources = [{ key: 'events.jsonl', file: legacyEventsFile(project) }, ...listDayFiles(project).map(({ day, file }) => ({ key: `${day}.jsonl`, file }))];
  const lines = [];
  for (const { key, file } of sources) {
    if (!fs.existsSync(file)) continue;
    const buffer = fs.readFileSync(file);
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] !== 0x0a) continue;
      const raw = buffer.subarray(start, i).toString('utf8').replace(/\r$/, '');
      start = i + 1;
      if (!raw.trim()) {
        lines.push({ key, end: start, raw, event: null });
        continue;
      }
      let event = null;
      try {
        event = JSON.parse(raw);
      } catch {}
      lines.push({ key, end: start, raw, event: event && typeof event === 'object' && !Array.isArray(event) ? event : null });
    }
  }
  return lines;
}

const isText = (v) => typeof v === 'string' && v.length > 0;
const truncate = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text);

// A local event to wire format v1: allowlist per type, typed values, nothing else. null = stays local.
function toWire(raw, event) {
  const fields = WIRE.types[event.type];
  if (!fields || !isText(event.ts) || Number.isNaN(Date.parse(event.ts))) return null;
  const out = { event_id: crypto.createHash('sha256').update(raw).digest('hex'), ts: new Date(event.ts).toISOString(), type: event.type };
  for (const key of [...WIRE.common.filter((k) => !['event_id', 'ts', 'type'].includes(k)), ...fields]) {
    let value = event[key];
    if (key === 'cost_nusd') {
      const usd = event.cost_usd_est;
      value = usd === null || usd === undefined || !Number.isFinite(Number(usd)) || Number(usd) < 0 ? null : toNano(usd);
    }
    if (value === null || value === undefined) continue;
    // Masked before the cut: a cut in the middle of an email or a token would hide it from the filter.
    if (key === 'title') value = isText(value) ? truncate(scrub(value), WIRE.max_title_chars - 3) : null;
    else if (key === 'started_at') value = isText(value) && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
    else if (STRING_FIELDS.has(key)) value = isText(value) ? value : null;
    else if (INTEGER_FIELDS.has(key) || key === 'cost_nusd') value = Number.isSafeInteger(value) && value >= 0 ? value : null;
    else if (NUMBER_FIELDS.has(key)) value = typeof value === 'number' && Number.isFinite(value) ? value : null;
    else value = null;
    if (value === null) continue;
    if (typeof value === 'string' && key !== 'title') value = scrub(value);
    if (MAX_CHARS[key] && value.length > MAX_CHARS[key]) return null;
    out[key] = value;
  }
  const attrs = Object.fromEntries(Object.entries(out).filter(([k]) => !COLUMNS.has(k)));
  if (Buffer.byteLength(JSON.stringify(attrs)) > MAX_ATTRS_JSON) return null;
  return out;
}

// Lines after the cursor with their wire event, using the attribution and deduplication of report.js.
function pendingEntries(project, cursor) {
  const lines = journalLines(project);
  const events = lines.map((l) => l.event).filter(Boolean);
  const { requests: kept } = dedupeRequests(events);
  const { requests: attributed } = attributedRequests(events);
  const requestOf = new Map(kept.map((event, i) => [event, attributed[i]]));
  return lines
    .filter((l) => l.end > (cursor[l.key] || 0))
    .map((l) => {
      if (!l.event) return { ...l, wire: null };
      if (l.event.type === 'cost.request' && !requestOf.has(l.event)) return { ...l, wire: null };
      return { ...l, wire: toWire(l.raw, requestOf.get(l.event) || l.event) };
    });
}

async function post(link, events, env) {
  const timeout = Number(env.LSH_SYNC_TIMEOUT_MS) > 0 ? Number(env.LSH_SYNC_TIMEOUT_MS) : 10_000;
  let res;
  try {
    res = await fetch(`${link.endpoint}/api/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${link.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ format: WIRE.format, events }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const reason = error && error.name === 'TimeoutError' ? `no answer within ${timeout} ms` : 'connection failed or closed';
    throw new SyncError(EXIT.unavailable, `host unreachable (${reason}): nothing is lost, run push again later`);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (res.ok) return { accepted: Number(body && body.accepted) || 0, duplicates: Number(body && body.duplicates) || 0 };
  if (res.status === 401) throw new SyncError(EXIT.token, 'token revoked or invalid: run link again');
  if (res.status === 429 || res.status >= 500) throw new SyncError(EXIT.unavailable, `host unavailable (HTTP ${res.status}): nothing is lost, run push again later`);
  const where = body && body.index !== null && body.index !== undefined ? `, event ${body.index} of the batch` : '';
  throw new SyncError(EXIT.rejected, `batch rejected by the host (HTTP ${res.status}${where}): ${(body && body.error) || 'no detail'}`);
}

function linkOf(project) {
  const link = readCredentials().repos[project];
  if (!link) throw new SyncError(EXIT.usage, `no link for ${project}: run sync.js link --endpoint <url> first`);
  return link;
}

async function push(options, io) {
  const link = linkOf(options.dir);
  const state = readState(options.dir);
  const pending = pendingEntries(options.dir, state.files);
  const totals = { sent: 0, accepted: 0, duplicates: 0, skipped: 0, batches: 0 };
  const advance = (upTo) => {
    for (const entry of pending.slice(0, upTo + 1)) state.files[entry.key] = Math.max(state.files[entry.key] || 0, entry.end);
    writeJsonAtomic(stateFile(options.dir), state, 0o644);
  };
  let batch = [];
  let bytes = 0;
  const overhead = Buffer.byteLength(JSON.stringify({ format: WIRE.format, events: [] }));
  const flush = async (upTo) => {
    const result = await post(link, batch, io.env);
    totals.sent += batch.length;
    totals.accepted += result.accepted;
    totals.duplicates += result.duplicates;
    totals.batches += 1;
    batch = [];
    bytes = 0;
    advance(upTo);
  };
  for (let i = 0; i < pending.length; i += 1) {
    const { wire } = pending[i];
    if (!wire) {
      if (pending[i].event) totals.skipped += 1;
      continue;
    }
    const size = Buffer.byteLength(JSON.stringify(wire)) + 1;
    if (batch.length && (batch.length >= WIRE.max_events || overhead + bytes + size > WIRE.max_bytes)) await flush(i - 1);
    batch.push(wire);
    bytes += size;
  }
  if (batch.length) await flush(pending.length - 1);
  else if (pending.length) advance(pending.length - 1);
  io.stdout(`push: ${totals.sent} event(s) sent in ${totals.batches} batch(es), ${totals.accepted} accepted, ${totals.duplicates} duplicate(s), ${totals.skipped} kept local\n`);
  return EXIT.ok;
}

async function readToken(io) {
  if (io.stdinIsTTY) io.stderr('Token (lsh_…), then Enter: ');
  const text = await io.readStdin();
  const token = String(text || '').split(/\r?\n/)[0].trim();
  if (!TOKEN_RE.test(token)) throw new SyncError(EXIT.usage, 'malformed token: copy the lsh_… token shown on the dashboard settings page');
  return token;
}

async function link(options, io) {
  if (options.extra.length) throw new SyncError(EXIT.usage, `the token is read from stdin, never from an argument (${USAGE})`);
  if (!options.endpoint) throw new SyncError(EXIT.usage, `--endpoint is required, there is no default (${USAGE})`);
  const endpoint = normalizeEndpoint(options.endpoint);
  const token = await readToken(io);
  await post({ endpoint, token }, [], io.env);
  const credentials = readCredentials();
  credentials.repos[options.dir] = { endpoint, token, linked_at: new Date().toISOString() };
  writeJsonAtomic(credentialsFile(), credentials, 0o600);
  io.stdout(`linked: ${options.dir} -> ${endpoint} (token ${token.slice(0, PREFIX_LENGTH)}…)\n`);
  return EXIT.ok;
}

function unlink(options, io) {
  const credentials = readCredentials();
  if (!credentials.repos[options.dir]) {
    io.stdout(`no link for ${options.dir}\n`);
    return EXIT.ok;
  }
  delete credentials.repos[options.dir];
  writeJsonAtomic(credentialsFile(), credentials, 0o600);
  io.stdout(`link removed: ${options.dir}\n`);
  return EXIT.ok;
}

function status(options, io) {
  const link = readCredentials().repos[options.dir];
  if (!link) {
    io.stdout(`not linked: ${options.dir} (push sends nothing)\n`);
    return EXIT.ok;
  }
  const waiting = pendingEntries(options.dir, readState(options.dir).files).filter((e) => e.wire).length;
  io.stdout(`linked: ${options.dir}\nhost: ${link.endpoint}\ntoken: ${link.token.slice(0, PREFIX_LENGTH)}…\npending: ${waiting} event(s)\n`);
  return EXIT.ok;
}

const LOG_MAX_BYTES = 64 * 1024;
const slash = (p) => p.replace(/\\/g, '/');
const settingsFile = (dir) => path.join(dir, '.claude', 'settings.json');
const logFile = (dir) => path.join(dir, '.leashr', 'state', 'sync.log');

function readSettings(file) {
  if (!fs.existsSync(file)) return { data: {}, existed: false };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
    return { data, existed: true };
  } catch {
    throw new SyncError(EXIT.usage, `${file} is not a valid JSON object: fix it, then run auto again`);
  }
}

const isSyncHookCommand = (command) => /sync\.js"? push --background/.test(slash(String(command || '')));
const isSyncHook = (group) => (group.hooks || []).some((h) => isSyncHookCommand(h.command));

function auto(options, io) {
  const mode = options.extra[0];
  if ((mode !== 'on' && mode !== 'off') || options.extra.length > 1) throw new SyncError(EXIT.usage, USAGE);
  const file = settingsFile(options.dir);
  const { data: settings } = readSettings(file);
  if (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) {
    throw new SyncError(EXIT.usage, `"hooks" in ${file} is not an object`);
  }
  const groups = settings.hooks && settings.hooks.SessionEnd;
  if (groups !== undefined && !Array.isArray(groups)) throw new SyncError(EXIT.usage, `"hooks.SessionEnd" in ${file} is not an array`);
  const present = (groups || []).some(isSyncHook);
  if (mode === 'on') {
    if (present) {
      io.stdout('auto: already on\n');
      return EXIT.ok;
    }
    const command = `node "${slash(__filename)}" push --background --dir "${slash(options.dir)}"`;
    if (!settings.hooks) settings.hooks = {};
    if (!settings.hooks.SessionEnd) settings.hooks.SessionEnd = [];
    settings.hooks.SessionEnd.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
    writeJsonAtomic(file, settings, 0o644);
    io.stdout(`auto: on (SessionEnd hook added to ${file})\n`);
    if (!readCredentials().repos[options.dir]) io.stdout('auto: this project is not linked yet, the hook sends nothing until `link` is run\n');
    return EXIT.ok;
  }
  if (!present) {
    io.stdout('auto: already off\n');
    return EXIT.ok;
  }
  settings.hooks.SessionEnd = groups.filter((g) => !isSyncHook(g));
  if (!settings.hooks.SessionEnd.length) delete settings.hooks.SessionEnd;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  writeJsonAtomic(file, settings, 0o644);
  io.stdout(`auto: off (SessionEnd hook removed from ${file})\n`);
  return EXIT.ok;
}

// Runs `push` in a detached child and returns at once: the session that ends is never slowed down or failed by the sync.
function background(options, io) {
  try {
    const log = logFile(options.dir);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    if (fs.existsSync(log) && fs.statSync(log).size > LOG_MAX_BYTES) fs.truncateSync(log, 0);
    fs.appendFileSync(log, `[${new Date().toISOString()}] push --background\n`);
    const fd = fs.openSync(log, 'a');
    const child = spawn(process.execPath, [__filename, 'push', '--dir', options.dir], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env: io.env });
    child.on('error', () => {});
    child.unref();
    fs.closeSync(fd);
  } catch {}
  return EXIT.ok;
}

async function run(argv, io) {
  const options = parseArgs(argv);
  try {
    if (options.command === 'link') return await link(options, io);
    if (options.command === 'unlink') return unlink(options, io);
    if (options.command === 'status') return status(options, io);
    if (options.command === 'auto') return auto(options, io);
    if (options.command === 'push') {
      if (options.extra.length) throw new SyncError(EXIT.usage, USAGE);
      if (options.background) return background(options, io);
      return await push(options, io);
    }
    throw new SyncError(EXIT.usage, USAGE);
  } catch (error) {
    if (!(error instanceof SyncError)) throw error;
    io.stderr(`lsh-sync: ${error.message}\n`);
    return error.code;
  }
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
      if (stream.isTTY && data.includes('\n')) {
        stream.pause();
        resolve(data);
      }
    });
    stream.on('end', () => resolve(data));
    stream.on('error', reject);
  });
}

if (require.main === module) {
  const io = {
    env: process.env,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    readStdin: () => readAll(process.stdin),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  run(process.argv.slice(2), io).then((code) => {
    process.exitCode = code;
    if (io.stdinIsTTY) process.stdin.destroy();
  });
}

module.exports = { run, toWire, pendingEntries, journalLines, normalizeEndpoint, credentialsFile, stateFile, EXIT, TOKEN_RE };
