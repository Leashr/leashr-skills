#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { appendEvent, eventsFile, readEvents, readProjectEvents, resolveSessionMission, redact } = require('./events.js');

const CONFIG_KEYS = ['version', 'min_failures', 'window_minutes', 'scope', 'decision', 'include_denials'];
const DEFAULTS = { min_failures: 3, window_minutes: 30, scope: 'session', decision: 'ask', include_denials: true };
const ERROR_MAX_LENGTH = 300;
const DEFAULT_STDIN_TIMEOUT_MS = 3000;

class LearnError extends Error {}

function validateConfig(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1) throw new LearnError('learn file must be a JSON object with "version": 1');
  for (const key of Object.keys(data)) {
    if (!CONFIG_KEYS.includes(key)) throw new LearnError(`unknown key "${key}" in learn file`);
  }
  return checkThresholds({ ...DEFAULTS, ...data });
}

function checkThresholds(t) {
  if (!(Number.isInteger(t.min_failures) && t.min_failures >= 2)) throw new LearnError('min_failures must be an integer >= 2');
  if (!(typeof t.window_minutes === 'number' && t.window_minutes > 0)) throw new LearnError('window_minutes must be a positive number');
  if (!['session', 'all'].includes(t.scope)) throw new LearnError('scope must be "session" or "all"');
  if (!['ask', 'deny'].includes(t.decision)) throw new LearnError('decision must be "ask" or "deny"');
  if (typeof t.include_denials !== 'boolean') throw new LearnError('include_denials must be true or false');
  return t;
}

function loadThresholds(project, overrides) {
  const file = path.join(project, '.leashr', 'learn.json');
  let base = { ...DEFAULTS };
  if (fs.existsSync(file)) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new LearnError(`.leashr/learn.json is not valid JSON: ${error.message}`);
    }
    base = validateConfig(data);
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) merged[key] = value;
  return { thresholds: checkThresholds(merged), fromFile: fs.existsSync(file) };
}

function readStdin(stream, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(''), timeoutMs);
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    stream.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
  });
}

// Same target as lsh-rules: the command, or the path with "\" turned into "/", so a proposed path rule matches.
function targetOf(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  if (typeof toolInput.command === 'string') return toolInput.command;
  const file = [toolInput.file_path, toolInput.path, toolInput.notebook_path].find((v) => typeof v === 'string');
  if (file) return file.replace(/\\/g, '/');
  return [toolInput.url, toolInput.pattern].find((v) => typeof v === 'string') || '';
}

// PostToolUseFailure hook. Observation only: it never blocks and never fails the agent.
function recordFailure(payload, { project, env, events }) {
  if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string') return null;
  const error = typeof payload.error === 'string' ? payload.error : '';
  const exit = /\bExit code (\d+)\b/.exec(error);
  const eventsPath = events || eventsFile(project);
  return appendEvent(eventsPath, {
    mission: resolveSessionMission(project, env, payload.session_id, { eventsPath, by: 'learn-hook' }).mission,
    type: 'tool.failed',
    source: 'lsh-learn',
    session: payload.session_id || null,
    agent_id: payload.agent_id || null,
    tool_use_id: payload.tool_use_id || null,
    tool: payload.tool_name,
    target: redact(targetOf(payload.tool_input)),
    error: redact(error, ERROR_MAX_LENGTH),
    exit_code: exit ? Number(exit[1]) : null,
    interrupted: payload.is_interrupt === true,
    tool_duration_ms: Number.isFinite(payload.duration_ms) ? payload.duration_ms : null,
  });
}

const normalize = (text) => String(text || '').trim().replace(/\s+/g, ' ');

function groupKey(event, thresholds) {
  const signature = `${event.tool}\u0000${normalize(event.target)}`;
  return thresholds.scope === 'session' ? `${event.session}\u0000${signature}` : signature;
}

// Largest number of events that fit in any window of window_minutes (events sorted by time).
function densestWindow(items, windowMs) {
  let best = { count: 0, from: 0, to: 0 };
  let start = 0;
  for (let end = 0; end < items.length; end += 1) {
    while (items[end].time - items[start].time > windowMs) start += 1;
    if (end - start + 1 > best.count) best = { count: end - start + 1, from: start, to: end };
  }
  return best;
}

function findLoops(events, typeFilter, thresholds) {
  const groups = new Map();
  for (const event of events) {
    if (!typeFilter(event)) continue;
    const time = Date.parse(event.ts);
    if (!Number.isFinite(time)) continue;
    const key = groupKey(event, thresholds);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ time, event });
  }
  const loops = [];
  for (const items of groups.values()) {
    items.sort((a, b) => a.time - b.time);
    const best = densestWindow(items, thresholds.window_minutes * 60000);
    if (best.count < thresholds.min_failures) continue;
    const window = items.slice(best.from, best.to + 1).map((item) => item.event);
    const last = window[window.length - 1];
    loops.push({
      tool: last.tool,
      target: normalize(last.target),
      count: best.count,
      total: items.length,
      first_ts: window[0].ts,
      last_ts: last.ts,
      sessions: [...new Set(window.map((e) => e.session))],
      missions: [...new Set(window.map((e) => e.mission).filter(Boolean))],
      agents: [...new Set(window.map((e) => e.agent_id || 'main'))],
      last_error: last.error ? redact(last.error, ERROR_MAX_LENGTH) : null,
      exit_codes: [...new Set(window.map((e) => e.exit_code).filter((c) => c !== null && c !== undefined))],
      rule: last.rule || null,
      reason: last.reason ? redact(last.reason) : null,
    });
  }
  return loops.sort((a, b) => b.count - a.count || a.target.localeCompare(b.target));
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function patternFor(target) {
  const truncated = target.endsWith('...') && target.length > 300;
  const body = escapeRegex(truncated ? target.slice(0, -3) : target)
    .replace(/\\\[REDACTED\\\]/g, '\\S+')
    .replace(/(?:\\ |\s)+/g, '\\s+');
  return `^\\s*${body}${truncated ? '' : '\\s*$'}`;
}

function slugOf(text) {
  return normalize(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'call';
}

const FILE_TOOLS = /^(?:Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob)$/;

function proposeRule(loop, thresholds) {
  if (!loop.target) return null;
  const kind = loop.tool === 'Bash' ? 'command' : FILE_TOOLS.test(loop.tool) ? 'path' : null;
  if (!kind) return null;
  const pattern = patternFor(loop.target);
  const rule = {
    id: `${thresholds.decision}-loop-${slugOf(loop.target)}`,
    decision: thresholds.decision,
    tool: escapeRegex(loop.tool),
    [kind]: pattern,
    reason: `Failed ${loop.count} times within ${thresholds.window_minutes} min (lsh-learn, ${loop.last_ts.slice(0, 10)}): ${thresholds.decision === 'ask' ? 'ask a human before retrying' : 'do not retry, fix the cause'}.`,
  };
  const matches = new RegExp(pattern).test(loop.target);
  return { rule, matches_observed_target: matches };
}

function analyze(events, thresholds) {
  const failures = findLoops(events, (e) => e.type === 'tool.failed' && e.interrupted !== true, thresholds)
    .map((loop) => ({ ...loop, proposal: proposeRule(loop, thresholds) }));
  const denials = thresholds.include_denials
    ? findLoops(events, (e) => e.type === 'guard.denied' && e.decided_by === 'rule' && e.tool, thresholds).map((loop) => ({
      ...loop,
      instruction: `Do not run ${loop.tool} ${JSON.stringify(loop.target)}: Leashr rule ${loop.rule} blocks it${loop.reason ? ` (${loop.reason})` : ''}. Ask the user instead of retrying.`,
    }))
    : [];
  return { thresholds, failure_loops: failures, denial_loops: denials, failures_seen: events.filter((e) => e.type === 'tool.failed').length };
}

// --with-fixes: the first successful shell command that follows the last failure of a loop, in the session's
// transcript. A candidate only: nothing says it does the same job; the instruction waits for a human.
const READ_ONLY = /^\s*(?:ls|dir|cat|type|head|tail|grep|rg|find|pwd|echo|printf|which|where|wc|git\s+(?:status|diff|log|show|branch)|Get-ChildItem|Get-Content|Select-String)\b/i;

function transcriptDir(project, env = process.env) {
  const config = env.CLAUDE_CONFIG_DIR || path.join(require('node:os').homedir(), '.claude');
  return path.join(config, 'projects', path.resolve(project).replace(/[^A-Za-z0-9]/g, '-'));
}

function fixAfterLoop(loop, dir) {
  if (loop.tool !== 'Bash' && loop.tool !== 'PowerShell') return null;
  for (const session of loop.sessions) {
    const file = path.join(dir, `${session}.jsonl`);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(session)) || !fs.existsSync(file)) continue;
    const calls = [];
    const byId = new Map();
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      let line;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      if (line.isSidechain) continue;
      const content = line.message && Array.isArray(line.message.content) ? line.message.content : [];
      for (const b of content) {
        if (b.type === 'tool_use' && (b.name === 'Bash' || b.name === 'PowerShell') && b.input && typeof b.input.command === 'string') {
          const call = { command: b.input.command, uuid: line.uuid || null, ts: line.timestamp || null, error: null };
          byId.set(b.id, call);
          calls.push(call);
        } else if (b.type === 'tool_result' && byId.has(b.tool_use_id)) byId.get(b.tool_use_id).error = b.is_error === true;
      }
    }
    let last = -1;
    calls.forEach((c, i) => {
      if (c.error && normalize(redact(c.command)) === loop.target) last = i;
    });
    if (last < 0) continue;
    const fix = calls.slice(last + 1).find((c) => c.error === false && !READ_ONLY.test(c.command) && normalize(redact(c.command)) !== loop.target);
    if (fix) {
      const command = normalize(redact(fix.command));
      return { command, session, source: fix.uuid, ts: fix.ts, instruction: `\`${loop.target}\` fails here${loop.exit_codes.length ? ` (exit ${loop.exit_codes.join(', ')})` : ''}; in session ${String(session).slice(0, 8)}, \`${command}\` succeeded right after: check that it does the same job, then use it instead.` };
    }
  }
  return null;
}

function formatAnalysis(result, { fromFile }) {
  const t = result.thresholds;
  const out = [];
  out.push(`Thresholds: ${t.min_failures} or more failures of the same ${t.scope === 'session' ? 'call in one session' : 'call across sessions'} within ${t.window_minutes} min; proposed decision "${t.decision}"${fromFile ? ' (from .leashr/learn.json)' : ' (defaults)'}.`);
  out.push(`Failures recorded: ${result.failures_seen}. Loops found: ${result.failure_loops.length} failing, ${result.denial_loops.length} retried after a refusal.`);
  out.push('Nothing is applied: every proposal below waits for a human to review it.', '');
  result.failure_loops.forEach((loop, index) => {
    out.push(`LOOP ${index + 1}  ${loop.tool}  ${JSON.stringify(loop.target)}`);
    out.push(`  failed ${loop.count} times between ${loop.first_ts} and ${loop.last_ts} (${loop.total} in total), session ${loop.sessions.map((s) => String(s).slice(0, 8)).join(', ')}${loop.missions.length ? `, mission ${loop.missions.join(', ')}` : ''}${loop.agents.some((a) => a !== 'main') ? `, agents ${loop.agents.join(', ')}` : ''}`);
    if (loop.exit_codes.length) out.push(`  exit codes: ${loop.exit_codes.join(', ')}`);
    if (loop.last_error) out.push(`  last error: ${JSON.stringify(loop.last_error)}`);
    out.push('  Fix first: the call fails the same way each time; find the cause (missing script, dependency, wrong path, config) instead of retrying.');
    if (loop.fix) out.push(`  Candidate fix from the transcript (${loop.fix.source || 'no uuid'}): proposed instruction for AGENTS.md or CLAUDE.md:`, `  ${loop.fix.instruction}`);
    else if (result.with_fixes) out.push('  No successful command after the loop in the transcript.');
    if (loop.proposal) {
      out.push(`  Or add this rule to .leashr/rules.json (lsh-rules), then run "rules.js check" and "rules.js test":`);
      out.push(`  ${JSON.stringify(loop.proposal.rule)}`);
      if (!loop.proposal.matches_observed_target) out.push('  WARNING: this pattern does not match the observed call; edit it before use.');
    } else {
      out.push('  No rule proposed: this tool has no command or path to match.');
    }
    out.push('');
  });
  result.denial_loops.forEach((loop, index) => {
    out.push(`RETRIED REFUSAL ${index + 1}  ${loop.tool}  ${JSON.stringify(loop.target)}`);
    out.push(`  refused ${loop.count} times by rule ${loop.rule} between ${loop.first_ts} and ${loop.last_ts}, session ${loop.sessions.map((s) => String(s).slice(0, 8)).join(', ')}`);
    out.push('  The rule already blocks it. Proposed instruction for AGENTS.md or CLAUDE.md:');
    out.push(`  ${loop.instruction}`, '');
  });
  return `${out.join('\n')}\n`;
}

function parseArgs(argv) {
  const options = { verb: argv[0], dir: null, events: null, json: false, since: null, overrides: {}, stdinTimeoutMs: DEFAULT_STDIN_TIMEOUT_MS, withFixes: false, transcripts: null };
  const number = (value, flag) => {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new LearnError(`${flag} needs a number`);
    return n;
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--events') options.events = argv[++i];
    else if (arg === '--json') options.json = true;
    else if (arg === '--since') options.since = argv[++i];
    else if (arg === '--min-failures') options.overrides.min_failures = number(argv[++i], arg);
    else if (arg === '--window-minutes') options.overrides.window_minutes = number(argv[++i], arg);
    else if (arg === '--scope') options.overrides.scope = argv[++i];
    else if (arg === '--decision') options.overrides.decision = argv[++i];
    else if (arg === '--no-denials') options.overrides.include_denials = false;
    else if (arg === '--with-fixes') options.withFixes = true;
    else if (arg === '--transcripts') options.transcripts = argv[++i];
    else if (arg === '--stdin-timeout-ms') options.stdinTimeoutMs = number(argv[++i], arg);
    else throw new LearnError(`Unknown option: ${arg}`);
  }
  if (options.since !== null && !Number.isFinite(Date.parse(options.since))) throw new LearnError('--since needs an ISO date');
  return options;
}

const USAGE = `Usage: learn.js <command> [--dir <project>] [--events <file>]
  analyze [--min-failures 3] [--window-minutes 30] [--scope session|all] [--decision ask|deny] [--no-denials] [--since <iso>] [--json]
          [--with-fixes [--transcripts <dir>]]   also look in the session transcripts for the command that worked after a loop
  record                     PostToolUseFailure hook (JSON on stdin; never blocks)`;

async function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exit(process.argv[2] === 'record' ? 0 : 1);
  }
  if (options.verb === 'record') {
    try {
      const text = await readStdin(process.stdin, options.stdinTimeoutMs);
      const payload = JSON.parse(text);
      const project = path.resolve(options.dir || process.env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd());
      recordFailure(payload, { project, env: process.env, events: options.events ? path.resolve(options.events) : null });
    } catch (error) {
      process.stderr.write(`Leashr learn: failure not recorded (${error.message})\n`);
    }
    process.stdin.destroy();
    return;
  }
  if (options.verb !== 'analyze') {
    process.stderr.write(`${USAGE}\n`);
    process.exit(1);
  }
  try {
    const project = path.resolve(options.dir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
    const loaded = loadThresholds(project, options.overrides);
    let { events } = options.events ? readEvents(path.resolve(options.events)) : readProjectEvents(project);
    if (options.since) events = events.filter((e) => Date.parse(e.ts) >= Date.parse(options.since));
    const result = analyze(events, loaded.thresholds);
    if (options.withFixes) {
      const dir = options.transcripts ? path.resolve(options.transcripts) : transcriptDir(project);
      result.with_fixes = { transcripts: dir };
      for (const loop of result.failure_loops) loop.fix = fixAfterLoop(loop, dir);
    }
    process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatAnalysis(result, loaded));
  } catch (error) {
    if (!(error instanceof LearnError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { DEFAULTS, LearnError, validateConfig, loadThresholds, recordFailure, findLoops, analyze, proposeRule, patternFor, formatAnalysis, parseArgs, fixAfterLoop, transcriptDir };
