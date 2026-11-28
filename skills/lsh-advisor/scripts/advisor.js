#!/usr/bin/env node
'use strict';
// Governed advisor: deterministic rules decide when a risky call needs the opinion of a stronger model, a cap per
// mission bounds the number and the cost of those opinions, and every call is in the journal with its cost.
//   hook       PreToolUse: a risky call not yet advised is denied once, with the command that gets the advice
//   ask        runs the advice (claude -p on the advisor model, a short brief, no tools), records advisor.call
//   check      classifies one call without any side effect (--tool, --command | --path [--content])
//   scan       classifies the tool calls of past transcripts: how often the advisor would have fired, per rule
//   report     advice calls and cost of a mission
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readProjectEvents, appendEvent, eventsFile, readSessionBinding, readCurrentMission, redact, toNano, fromNano } = require('./events.js');

const VERSION = 1;
const DEFAULTS = {
  version: VERSION,
  model: 'claude-opus-5-5',
  effort: 'medium',
  max_calls: 5,
  max_usd: 1,
  per_call_usd: 0.5,
  timeout_seconds: 240,
  min_failures: 3,
  window_minutes: 30,
  rules: { delete: true, migration: true, security: true, failures: true },
};
const RULE_IDS = Object.keys(DEFAULTS.rules);
const BRIEF_MAX = 6000;
const ADVICE_MAX = 4000;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const FULL_MODEL_ID = /^claude-[a-z0-9-]+-\d+(?:-\d+)*$/;
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
// Variables of a parent Claude Code session that would change the nested advisor call (effort, plugins, session ids).
const INHERITED = /^(CLAUDE_EFFORT|CLAUDE_CODE_PLUGIN_DIRS|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_SESSION_ATTENDED|CLAUDE_CODE_MESSAGING_.*|CLAUDE_CODE_ENTRYPOINT|CLAUDECODE|CLAUDE_PID|AI_AGENT)$/;

class AdvisorError extends Error {}

// --- Rules -------------------------------------------------------------------------------------------------------

// Build and cache folders, and anything under a temporary folder: deleting them is routine, not worth an opinion.
const TEMP = /(?:^|\/)(?:tmp|temp)\/|^(?:\/tmp|\$\{?(?:TMPDIR|TEMP|TMP)\}?|%TEMP%|%TMP%|\$env:(?:TEMP|TMP))(?:\/|$)|\/AppData\/Local\/Temp\/|\/scratchpad\//i;
const DISPOSABLE = /^(?:\.\/)?(?:node_modules|dist|build|out|coverage|\.next(?:-[\w-]+)?|\.nuxt|\.turbo|\.cache|\.parcel-cache|tmp|temp|__pycache__|\.pytest_cache|target)(?:\/.*)?$/i;
const disposable = (target) => DISPOSABLE.test(target) || TEMP.test(target) || /(?:^|\/)(?:node_modules|__pycache__|\.next(?:-[\w-]+)?|dist|build|coverage|_?tmp|[\w.-]*\.tmp(?:\.\w+)?)(?:\/|$)/i.test(target);
// SQL is judged only when a database client runs it: the same words in a grep pattern or a message are not a risk.
const SQL_CLIENT = /\b(?:psql|mysql|mariadb|sqlite3|sqlcmd|duckdb|clickhouse(?:-client)?|cockroach\s+sql|supabase\s+db\s+(?:execute|query)|prisma\s+db\s+execute|mongosh|redis-cli)\b/i;
const unquote = (word) => word.trim().replace(/^["']|["']$/g, '');
// Variables assigned earlier in the same command (sh `S=...`, `export S=...`, PowerShell `$S = '...'`), so that
// `rm -rf "$S/x"` is judged on where $S points. `$(mktemp ...)` counts as a temporary folder.
function expandVariables(command) {
  const vars = {};
  const assign = /(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|\$\([^)\n]*\)|[^\s;&|]+)|\$([A-Za-z_]\w*)\s*=\s*("[^"\n]*"|'[^'\n]*')/g;
  for (const m of command.matchAll(assign)) {
    const name = m[1] || m[3];
    const raw = m[2] || m[4];
    vars[name] = /^\$\(\s*mktemp\b|\$\{?(?:TEMP|TMP|TMPDIR)\b|\$env:(?:TEMP|TMP)\b/i.test(raw) ? '/tmp/var' : unquote(raw);
  }
  let out = command;
  for (let pass = 0; pass < 3; pass += 1) {
    out = out.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (whole, a, b) => (vars[a || b] !== undefined ? vars[a || b] : whole));
  }
  return out;
}
const isAbsolute = (p) => /^(?:\/|[A-Za-z]:[\\/]|~|\\\\)/.test(p);
// Test files and docs are not where a security change lands.
const NOT_SECURITY = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.\w+$|\.md$/i;
// A here-document read by cat, tee or an interpreter is file content or code, not shell commands to judge.
const HEREDOC = /\b(cat|tee|python3?|node|ruby|perl)\b([^\n]*?)<<-?\s*(['"]?)([A-Za-z_]\w*)\3[^\n]*\n[\s\S]*?\n[ \t]*\4[ \t]*(?=\n|$)/g;
const withoutHeredocs = (command) => command.replace(HEREDOC, (_, cmd, mid) => `${cmd}${mid}<<heredoc`);
const DELETE = [
  [/\b(?:rd|rmdir)\b[^;&|]*\s\/s\b/i, 'recursive rmdir'],
  [/\bfind\b[^;&|]*\s-delete\b|\bfind\b[^;&|]*-exec\s+(?:\S*\/)?rm\b/, 'find -delete'],
  [/\bgit\s+clean\b(?![^;&|]*\s(?:-[a-zA-Z]*n[a-zA-Z]*|--dry-run)\b)/, 'git clean'],
  [/\bgit\s+branch\b[^;&|\n]*\s-(?:D|d|-delete)(?=\s|$)/, 'git branch delete'],
  [/\bgit\s+push\b[^;&|\n]*(?:\s--delete\b|\s-d\b|\s:[^\s:]+)/, 'remote branch or tag delete'],
  [/\bgit\s+(?:tag\s+-d|stash\s+(?:drop|clear)|rm\s+(?:-\S+\s+)*-r)\b/, 'git delete'],
  [/\b(?:flushall|flushdb)\b|\b(?:prisma\s+migrate\s+reset|supabase\s+db\s+reset|rails\s+db:(?:drop|reset)|rake\s+db:(?:drop|reset))\b/i, 'database reset'],
];
const SQL_DELETE = [
  [/\bdrop\s+(?:table|database|schema|view|index|column|trigger|function|policy)\b|\btruncate\s+(?:table\s+)?["`\w]/i, 'SQL drop or truncate'],
  [/\bdelete\s+from\s+["`\w.]+(?![^;]*\bwhere\b)/i, 'SQL delete without WHERE'],
];
const DRY_RUN = /\s--dry-run\b|\s--check\b|\s--preview\b/;
const MIGRATION_SHELL = /\b(?:prisma\s+(?:migrate\s+(?:deploy|dev)|db\s+push)|supabase\s+(?:db\s+push|migration\s+up)|knex\s+migrate:(?:latest|up|down|rollback)|sequelize(?:-cli)?\s+db:migrate|(?:rails|rake)\s+db:(?:migrate|rollback)|alembic\s+(?:upgrade|downgrade)|manage\.py\s+migrate|flyway\s+(?:migrate|undo|repair)|drizzle-kit\s+(?:push|migrate)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:db:)?migrat\w*)\b/i;
const MIGRATION_PATH = /(?:^|\/)(?:migrations?|db\/migrate|alembic\/versions|prisma\/migrations|supabase\/migrations)\/[^/]+$/i;
const SECURITY_PATH = /(?:^|\/)\.github\/workflows\/|(?:^|\/)\.claude\/settings[\w.-]*\.json$|(?:^|\/)\.leashr\/(?:rules|cap|advisor)\.json$|(?:^|[/_.-])(?:auth|authn|authz|authentication|authorization|security|permissions?|rbac|acl|crypto|passwords?|oauth|jwt|csrf|sso|rls)(?:[/_.-]|$)/i;
const SECURITY_CONTENT = /\bcreate\s+policy\b|\b(?:enable|disable)\s+row\s+level\s+security\b|\bgrant\s+(?:all|select|insert|update|delete|usage|execute)\b[^;]*\bto\b|\brevoke\s+\w/i;

// A recursive rm or Remove-Item whose targets are not all disposable. Each simple command of a compound one is checked,
// the ones inside a command substitution ($(...) or backticks) too.
const PS_VALUE_PARAMS = /^-(?:ErrorAction|EA|Exclude|Include|Filter|ErrorVariable|EV|Credential|Stream)$/i;
function riskyRecursiveDelete(command) {
  let cwdTemp = false;
  for (const segment of command.split(/&&|\|\||\$\(|[;|&\n`)]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^(?:sudo|env|nice|command|\w+=\S*)$/.test(words[0])) words.shift();
    const program = (words[0] || '').toLowerCase();
    if (program === 'cd' || program === 'set-location' || program === 'pushd') {
      const dir = unquote(words[1] || '').replace(/\\/g, '/');
      cwdTemp = isAbsolute(dir) ? TEMP.test(`${dir}/`) : cwdTemp;
      continue;
    }
    let recursive = false;
    const targets = [];
    if (program === 'rm') {
      for (const w of words.slice(1)) {
        if (w === '--recursive' || /^-[a-zA-Z]*[rR]/.test(w)) recursive = true;
        else if (!w.startsWith('-')) targets.push(w);
      }
    } else if (program === 'remove-item' || program === 'ri') {
      for (let i = 1; i < words.length; i += 1) {
        if (/^-Recurse$/i.test(words[i])) recursive = true;
        else if (/^-(?:Path|LiteralPath)$/i.test(words[i])) targets.push(words[(i += 1)] || '');
        else if (PS_VALUE_PARAMS.test(words[i])) i += 1;
        else if (!words[i].startsWith('-')) targets.push(words[i]);
      }
    } else continue;
    if (!recursive) continue;
    const clean = targets.map((t) => t.replace(/,$/, '').replace(/["']/g, '').trim().replace(/\\/g, '/')).filter((t) => t && t !== "'" && t !== '"');
    if (!clean.length || !clean.every((t) => disposable(t) || (cwdTemp && !isAbsolute(t) && !t.startsWith('..')))) return true;
  }
  return false;
}

// The advisor's own call (`node "<path>/advisor.js" ask --key K`), exempt only when it is the whole command: one
// program, plain word arguments, and nothing the shell would run besides it (no ; & | newline, substitution or redirect).
const ADVISOR_CALL = /^[ \t]*node(?:\.exe)?[ \t]+(?:"[^"\n$`]*\badvisor\.js"|'[^'\n]*\badvisor\.js'|[^\s"';&|`$()<>#]*\badvisor\.js)(?:[ \t]+[^\s"';&|`$()<>#\\]+)*[ \t]*$/;

// The call as rules see it: the command of a shell tool, or the path (and new text) of an edit tool.
function callOf(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (SHELL_TOOLS.has(toolName)) return { kind: 'shell', target: typeof input.command === 'string' ? input.command : '' };
  if (EDIT_TOOLS.has(toolName)) {
    const file = [input.file_path, input.notebook_path, input.path].find((v) => typeof v === 'string') || '';
    const edits = Array.isArray(input.edits) ? input.edits.map((e) => (e && e.new_string) || '').join('\n') : '';
    const content = [input.content, input.new_string, input.new_source, edits].filter((v) => typeof v === 'string').join('\n');
    return { kind: 'edit', target: file.replace(/\\/g, '/'), content };
  }
  return { kind: 'other', target: '' };
}

// First matching rule, or null. Pure: no journal, no file.
function classify(toolName, toolInput, rules = DEFAULTS.rules) {
  const call = callOf(toolName, toolInput);
  if (!call.target) return null;
  if (call.kind === 'shell') {
    if (ADVISOR_CALL.test(call.target)) return null;
    const command = expandVariables(withoutHeredocs(call.target));
    const sql = SQL_CLIENT.test(command);
    if (rules.delete) {
      if (riskyRecursiveDelete(command)) return { rule: 'delete', why: 'recursive delete' };
      for (const [pattern, why] of DELETE) if (pattern.test(command)) return { rule: 'delete', why };
      if (sql) for (const [pattern, why] of SQL_DELETE) if (pattern.test(command)) return { rule: 'delete', why };
    }
    if (rules.migration && MIGRATION_SHELL.test(command) && !command.split(/&&|\|\||[;\n]/).filter((s) => MIGRATION_SHELL.test(s)).every((s) => DRY_RUN.test(s))) return { rule: 'migration', why: 'database migration command' };
    if (rules.security && sql && SECURITY_CONTENT.test(command)) return { rule: 'security', why: 'SQL policy, row level security or grant' };
    return null;
  }
  if (call.kind === 'edit') {
    if (TEMP.test(call.target)) return null;
    if (rules.migration && MIGRATION_PATH.test(call.target)) return { rule: 'migration', why: 'migration file' };
    if (NOT_SECURITY.test(call.target)) return null;
    if (rules.security && SECURITY_PATH.test(call.target)) return { rule: 'security', why: 'security-sensitive file' };
    if (rules.security && /\.sql$/i.test(call.target) && SECURITY_CONTENT.test(call.content)) return { rule: 'security', why: 'SQL policy, row level security or grant' };
  }
  return null;
}

const normalize = (text) => String(text || '').trim().replace(/\s+/g, ' ');
const keyOf = (rule, tool, target) => crypto.createHash('sha256').update(`${rule}\u0000${tool}\u0000${normalize(target)}`).digest('hex').slice(0, 16);

// lsh-learn's loop: at least min_failures failures of the same call (tool, target) inside window_minutes, in this session.
function failureLoop(events, session, { min_failures: min, window_minutes: windowMinutes }) {
  const groups = new Map();
  for (const e of events) {
    if (e.type !== 'tool.failed' || e.session !== session || e.interrupted === true) continue;
    const time = Date.parse(e.ts);
    if (!Number.isFinite(time)) continue;
    const k = `${e.tool}\u0000${normalize(e.target)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ time, e });
  }
  let best = null;
  for (const items of groups.values()) {
    items.sort((a, b) => a.time - b.time);
    let start = 0;
    for (let end = 0; end < items.length; end += 1) {
      while (items[end].time - items[start].time > windowMinutes * 60000) start += 1;
      const count = end - start + 1;
      if (count >= min && (!best || count > best.count)) best = { tool: items[end].e.tool, target: normalize(items[end].e.target), count, last_error: items[end].e.error || null, exit_code: items[end].e.exit_code ?? null };
    }
  }
  return best;
}

// --- Config, mission, caps ---------------------------------------------------------------------------------------

function loadConfig(project) {
  const file = path.join(project, '.leashr', 'advisor.json');
  if (!fs.existsSync(file)) return { ...DEFAULTS, rules: { ...DEFAULTS.rules } };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new AdvisorError(`${file}: ${error.message}`);
  }
  const errors = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AdvisorError(`${file}: not a JSON object`);
  if (data.version !== VERSION) errors.push(`version must be ${VERSION}`);
  for (const key of Object.keys(data)) if (!(key in DEFAULTS)) errors.push(`unknown key ${key}`);
  const config = { ...DEFAULTS, ...data, rules: { ...DEFAULTS.rules, ...(data.rules || {}) } };
  if (data.rules !== undefined) for (const key of Object.keys(data.rules || {})) if (!RULE_IDS.includes(key) || typeof data.rules[key] !== 'boolean') errors.push(`rules.${key} must be one of ${RULE_IDS.join(', ')} set to true or false`);
  if (typeof config.model !== 'string' || !FULL_MODEL_ID.test(config.model)) errors.push('model must be a full model id such as claude-opus-5-5');
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(config.effort)) errors.push('effort must be low, medium, high, xhigh or max');
  for (const key of ['max_calls', 'min_failures', 'window_minutes', 'timeout_seconds']) if (!(Number.isInteger(config[key]) && config[key] > 0)) errors.push(`${key} must be a positive integer`);
  for (const key of ['max_usd', 'per_call_usd']) if (!(typeof config[key] === 'number' && config[key] > 0)) errors.push(`${key} must be a positive number`);
  if (errors.length) throw new AdvisorError(`${file}: ${errors.join('; ')}`);
  return config;
}

function missionOf(project, session) {
  if (session) {
    const bound = readSessionBinding(project, session);
    if (bound) return bound.mission;
  }
  try {
    const current = readCurrentMission(project);
    return current ? current.mission : null;
  } catch {
    return null;
  }
}

// Spend so far: advisor.call events of the mission, or of the session when there is no mission.
function usage(events, { mission, session }) {
  const mine = events.filter((e) => e.type === 'advisor.call' && (mission ? e.mission === mission : e.session === session));
  return { calls: mine.length, usd: fromNano(mine.reduce((s, e) => s + (Number.isFinite(Number(e.cost_usd_est)) ? toNano(Number(e.cost_usd_est)) : 0), 0)) };
}

function capReached(spent, config) {
  if (spent.calls >= config.max_calls) return `${spent.calls}/${config.max_calls} advice calls`;
  if (spent.usd + 1e-9 >= config.max_usd) return `${spent.usd.toFixed(4)}/${config.max_usd} USD of advice`;
  return null;
}

const pendingDir = (project) => path.join(project, '.leashr', 'state', 'advisor');

// --- Hook --------------------------------------------------------------------------------------------------------

function decideHook(payload, { project, env = process.env, now = Date.now() }) {
  if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string') return null;
  const session = typeof payload.session_id === 'string' && SESSION.test(payload.session_id) ? payload.session_id : null;
  let config;
  try {
    config = loadConfig(project);
  } catch (error) {
    if (fs.existsSync(path.join(project, '.mission'))) appendEvent(eventsFile(project, new Date(now)), { ts: new Date(now).toISOString(), mission: null, type: 'advisor.error', source: 'lsh-advisor', session, error: redact(error.message, 200) });
    return null;
  }
  const { events } = readProjectEvents(project);
  let hit = classify(payload.tool_name, payload.tool_input, config.rules);
  let call = callOf(payload.tool_name, payload.tool_input);
  if (!hit && config.rules.failures && session) {
    const loop = failureLoop(events, session, config);
    if (loop) {
      hit = { rule: 'failures', why: `${loop.count} failures of the same call in this session`, loop };
      call = { kind: 'loop', target: loop.target };
    }
  }
  if (!hit) return null;
  const key = keyOf(hit.rule, hit.loop ? hit.loop.tool : payload.tool_name, call.target);
  const mission = missionOf(project, session);
  const seen = events.filter((e) => e.key === key && e.session === session);
  if (seen.some((e) => ['advisor.call', 'advisor.error', 'advisor.capped'].includes(e.type))) return null;
  const base = { ts: new Date(now).toISOString(), mission, source: 'lsh-advisor', session, rule: hit.rule, key, tool: payload.tool_name, target: redact(call.target) };
  const spent = usage(events, { mission, session });
  const cap = capReached(spent, config);
  if (cap) {
    appendEvent(eventsFile(project, new Date(now)), { ...base, type: 'advisor.capped', reason: cap });
    return null;
  }
  fs.mkdirSync(pendingDir(project), { recursive: true });
  fs.writeFileSync(path.join(pendingDir(project), `${key}.json`), `${JSON.stringify({
    key, rule: hit.rule, why: hit.why, session, mission, tool: payload.tool_name, cwd: payload.cwd || null,
    transcript_path: typeof payload.transcript_path === 'string' ? payload.transcript_path : null,
    target: redact(call.target, 2000), content: call.content ? redact(call.content, 2500) : null,
    loop: hit.loop ? { count: hit.loop.count, last_error: redact(hit.loop.last_error || '', 600), exit_code: hit.loop.exit_code } : null,
    created: new Date(now).toISOString(),
  }, null, 2)}\n`);
  if (!seen.some((e) => e.type === 'advisor.required')) appendEvent(eventsFile(project, new Date(now)), { ...base, type: 'advisor.required', why: hit.why });
  const reason = [
    `Leashr advisor (${hit.rule}: ${hit.why}). Before this call, get a second opinion from ${config.model}:`,
    `  node "${path.join(project, '.leashr', 'bin', 'advisor.js').replace(/\\/g, '/')}" ask --key ${key}`,
    `It sends a short brief (this call, the user's last requests, recent failures, git status), never the whole transcript, and costs at most ${config.per_call_usd} USD (${spent.calls}/${config.max_calls} calls, ${spent.usd.toFixed(2)}/${config.max_usd} USD used for ${mission ? `mission ${mission}` : 'this session'}).`,
    'Read the advice, then retry this call, change it, or ask the user. This call is held only until the advice is recorded (or fails, or the cap is reached).',
  ].join('\n');
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

// --- Brief and ask -----------------------------------------------------------------------------------------------

function transcriptFor(pending, project, env) {
  if (pending.transcript_path && fs.existsSync(pending.transcript_path)) return pending.transcript_path;
  if (!pending.session) return null;
  const config = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const file = path.join(config, 'projects', path.resolve(project).replace(/[^A-Za-z0-9]/g, '-'), `${pending.session}.jsonl`);
  return fs.existsSync(file) ? file : null;
}

const NOT_A_REQUEST = /^\s*<(?:command-|local-command-|system-reminder|task-notification|bash-)/;
function lastRequests(file, count = 3) {
  if (!file) return [];
  const out = [];
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (line.type !== 'user' || line.isMeta || line.isSidechain) continue;
    const content = line.message && line.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    if (blocks.some((b) => b.type === 'tool_result')) continue;
    const text = blocks.filter((b) => b.type === 'text' && typeof b.text === 'string' && !NOT_A_REQUEST.test(b.text)).map((b) => b.text).join('\n');
    if (text.trim()) out.push(redact(text.trim(), 800));
  }
  return out.slice(-count);
}

function git(project, args) {
  const r = spawnSync('git', args, { cwd: project, encoding: 'utf8', timeout: 5000, windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

function buildBrief(pending, { project, events, env = process.env }) {
  const failures = events.filter((e) => e.type === 'tool.failed' && e.session === pending.session).slice(-5)
    .map((e) => `- ${e.tool} ${JSON.stringify(redact(e.target, 200))}${e.exit_code !== null && e.exit_code !== undefined ? ` (exit ${e.exit_code})` : ''}: ${redact(e.error || '', 200)}`);
  const requests = lastRequests(transcriptFor(pending, project, env));
  const status = git(project, ['status', '--short']);
  const parts = [
    `A coding agent is about to make a call that a deterministic rule flags as risky (${pending.rule}: ${pending.why}).`,
    `Call: ${pending.tool} ${JSON.stringify(pending.target)}`,
    ...(pending.content ? ['New content of the edit (masked, cut):', pending.content] : []),
    ...(pending.loop ? [`This call failed ${pending.loop.count} times in this session${pending.loop.exit_code !== null ? ` (exit ${pending.loop.exit_code})` : ''}. Last error: ${pending.loop.last_error}`] : []),
    ...(requests.length ? ["The user's last requests, verbatim:", ...requests.map((r) => `- ${r}`)] : []),
    ...(failures.length ? ['Recent failed calls in this session:', ...failures] : []),
    ...(status !== null ? [`git status --short:\n${status ? redact(status, 1200) : '(clean)'}`] : []),
  ];
  return parts.join('\n').slice(0, BRIEF_MAX);
}

const SYSTEM = 'You are a senior engineer advising a coding agent before a risky step. You see a short brief, not the whole session, and you have no tools. Answer in at most 12 lines: first line exactly "PROCEED", "PROCEED WITH CHANGES" or "STOP AND ASK THE USER"; then the concrete risks of this exact call, the safer way to do it (exact command or check to run first), and what the agent must verify after. Do not invent facts that are not in the brief; say what you would need to know.';

// On Windows `claude` on the PATH is often an npm .cmd shim, which spawn cannot run without a shell: use the .exe.
function claudeBin(env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  if (process.platform !== 'win32') return 'claude';
  const candidates = [path.join(env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), ...String(env.PATH || env.Path || '').split(';').filter(Boolean).map((d) => path.join(d, 'claude.exe'))];
  return candidates.find((f) => fs.existsSync(f)) || 'claude.exe';
}

function runAdvisor(brief, config, { project, env = process.env }) {
  const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !INHERITED.test(k)));
  const args = ['-p', '--model', config.model, '--effort', config.effort, '--output-format', 'json', '--tools', '', '--max-budget-usd', String(config.per_call_usd),
    '--no-session-persistence', '--setting-sources', 'project,local', '--strict-mcp-config', '--system-prompt', SYSTEM];
  const started = Date.now();
  const r = spawnSync(claudeBin(env), args, { cwd: project, env: childEnv, input: brief, encoding: 'utf8', timeout: config.timeout_seconds * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const wall = Date.now() - started;
  if (r.error) throw new AdvisorError(`could not run ${claudeBin(env)}: ${r.error.code || r.error.message}`);
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    throw new AdvisorError(`advisor call failed (exit ${r.status}): ${redact((r.stderr || r.stdout || '').trim(), 300)}`);
  }
  if (out.is_error) throw new AdvisorError(`advisor call returned an error: ${redact(String(out.result || out.subtype || ''), 300)}`);
  const usageOf = out.usage || {};
  return {
    advice: String(out.result || '').trim(),
    cost_usd: Number(out.total_cost_usd) || 0,
    tokens_in: (usageOf.input_tokens || 0) + (usageOf.cache_creation_input_tokens || 0) + (usageOf.cache_read_input_tokens || 0),
    tokens_out: usageOf.output_tokens || 0,
    duration_ms: Number.isFinite(out.duration_ms) ? out.duration_ms : wall,
    models: Object.keys(out.modelUsage || {}),
  };
}

function ask(key, { project, env = process.env, now = () => Date.now(), run = runAdvisor }) {
  if (!/^[0-9a-f]{16}$/.test(key || '')) throw new AdvisorError('--key must be the 16-character key printed by the hook');
  const file = path.join(pendingDir(project), `${key}.json`);
  if (!fs.existsSync(file)) throw new AdvisorError(`no pending advice for key ${key} (${file})`);
  const pending = JSON.parse(fs.readFileSync(file, 'utf8'));
  const config = loadConfig(project);
  const { events } = readProjectEvents(project);
  const base = { mission: pending.mission, source: 'lsh-advisor', session: pending.session, rule: pending.rule, key, tool: pending.tool, model: config.model, effort: config.effort };
  const spent = usage(events, pending);
  const cap = capReached(spent, config);
  if (cap) {
    appendEvent(eventsFile(project, new Date(now())), { ...base, ts: new Date(now()).toISOString(), type: 'advisor.capped', reason: cap });
    return { code: 3, text: `Advisor cap reached for ${pending.mission ? `mission ${pending.mission}` : 'this session'} (${cap}): no advice. The held call is released; proceed with care or ask the user.\n` };
  }
  const brief = buildBrief(pending, { project, events, env });
  let result;
  try {
    result = run(brief, config, { project, env });
  } catch (error) {
    appendEvent(eventsFile(project, new Date(now())), { ...base, ts: new Date(now()).toISOString(), type: 'advisor.error', error: redact(error.message, 300) });
    return { code: 1, text: `Advisor unavailable: ${redact(error.message, 300)}\nThe held call is released; proceed with care or ask the user.\n` };
  }
  const advice = redact(result.advice, ADVICE_MAX);
  appendEvent(eventsFile(project, new Date(now())), {
    ...base,
    ts: new Date(now()).toISOString(),
    type: 'advisor.call',
    cost_usd_est: result.cost_usd,
    tokens_in: result.tokens_in,
    tokens_out: result.tokens_out,
    duration_ms: result.duration_ms,
    brief_chars: brief.length,
    advice_chars: advice.length,
    advice_sha256: crypto.createHash('sha256').update(advice).digest('hex'),
    verdict: (/^\s*(PROCEED WITH CHANGES|PROCEED|STOP AND ASK THE USER)\b/.exec(advice) || [null, null])[1],
  });
  fs.rmSync(file, { force: true });
  const after = { calls: spent.calls + 1, usd: spent.usd + result.cost_usd };
  return { code: 0, text: `Advice from ${config.model} (${result.cost_usd.toFixed(4)} USD; ${after.calls}/${config.max_calls} calls, ${after.usd.toFixed(4)}/${config.max_usd} USD for ${pending.mission ? `mission ${pending.mission}` : 'this session'}):\n${advice}\n` };
}

// --- Scan, report ------------------------------------------------------------------------------------------------

function transcriptFiles(inputs) {
  const files = [];
  for (const input of inputs) {
    if (!fs.existsSync(input)) throw new AdvisorError(`not found: ${input}`);
    if (fs.statSync(input).isDirectory()) {
      for (const f of fs.readdirSync(input, { recursive: true })) if (String(f).endsWith('.jsonl')) files.push(path.join(input, String(f)));
    } else files.push(input);
  }
  return files;
}

// Replays every tool call of the transcripts through the rules; failures are read from the transcript (is_error results).
function scan(inputs, { config = DEFAULTS, show = false } = {}) {
  const totals = { transcripts: 0, sessions: 0, calls: 0, eligible: 0, matches: 0, triggers: 0, by_rule: Object.fromEntries(RULE_IDS.map((r) => [r, 0])) };
  const samples = [];
  for (const file of transcriptFiles(inputs)) {
    totals.transcripts += 1;
    const uses = new Map();
    const fails = [];
    const sessionKeys = new Set();
    let sessionSeen = false;
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      let line;
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      const content = line.message && Array.isArray(line.message.content) ? line.message.content : [];
      for (const b of content) {
        if (b.type === 'tool_use') {
          sessionSeen = true;
          totals.calls += 1;
          if (!SHELL_TOOLS.has(b.name) && !EDIT_TOOLS.has(b.name)) continue;
          totals.eligible += 1;
          uses.set(b.id, { name: b.name, input: b.input || {} });
          let hit = classify(b.name, b.input, config.rules);
          let target = callOf(b.name, b.input).target;
          if (!hit && config.rules.failures) {
            const loop = failureLoop(fails, 'scan', config);
            if (loop) {
              hit = { rule: 'failures', why: `${loop.count} failures of the same call` };
              target = loop.target;
            }
          }
          if (!hit) continue;
          const key = keyOf(hit.rule, hit.rule === 'failures' ? 'loop' : b.name, target);
          totals.matches += 1;
          if (sessionKeys.has(key)) continue;
          sessionKeys.add(key);
          totals.triggers += 1;
          totals.by_rule[hit.rule] += 1;
          if (show) samples.push({ rule: hit.rule, why: hit.why, tool: b.name, target: redact(target, 300) });
        } else if (b.type === 'tool_result' && b.is_error === true && uses.has(b.tool_use_id)) {
          const use = uses.get(b.tool_use_id);
          const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c) => c.text || '').join('\n') : '';
          const exit = /\bExit code (\d+)\b/.exec(text);
          fails.push({ type: 'tool.failed', session: 'scan', ts: line.timestamp, tool: use.name, target: callOf(use.name, use.input).target, error: text.slice(0, 200), exit_code: exit ? Number(exit[1]) : null });
        }
      }
    }
    if (sessionSeen) totals.sessions += 1;
  }
  return { totals, samples };
}

function report(project, mission) {
  const { events } = readProjectEvents(project);
  const mine = events.filter((e) => e.source === 'lsh-advisor' && (!mission || e.mission === mission));
  const calls = mine.filter((e) => e.type === 'advisor.call');
  const byRule = {};
  for (const e of calls) {
    byRule[e.rule] = byRule[e.rule] || { calls: 0, usd: 0 };
    byRule[e.rule].calls += 1;
    byRule[e.rule].usd = fromNano(toNano(byRule[e.rule].usd) + toNano(Number(e.cost_usd_est) || 0));
  }
  return {
    mission: mission || null,
    required: mine.filter((e) => e.type === 'advisor.required').length,
    calls: calls.length,
    usd: fromNano(calls.reduce((s, e) => s + toNano(Number(e.cost_usd_est) || 0), 0)),
    capped: mine.filter((e) => e.type === 'advisor.capped').length,
    errors: mine.filter((e) => e.type === 'advisor.error').length,
    by_rule: byRule,
    verdicts: calls.reduce((acc, e) => ({ ...acc, [e.verdict || 'unparsed']: (acc[e.verdict || 'unparsed'] || 0) + 1 }), {}),
  };
}

// --- CLI ---------------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const o = { command: argv[0], positional: [], dir: process.cwd(), key: null, tool: null, command_: null, path: null, content: null, mission: null, json: false, show: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new AdvisorError(`${arg} needs a value`);
      i += 1;
      return argv[i];
    };
    if (arg === '--dir') o.dir = value();
    else if (arg === '--key') o.key = value();
    else if (arg === '--tool') o.tool = value();
    else if (arg === '--command') o.command_ = value();
    else if (arg === '--path') o.path = value();
    else if (arg === '--content') o.content = value();
    else if (arg === '--mission') o.mission = value();
    else if (arg === '--json') o.json = true;
    else if (arg === '--show') o.show = true;
    else if (arg.startsWith('--')) throw new AdvisorError(`unknown option ${arg}`);
    else o.positional.push(arg);
  }
  return o;
}

const USAGE = `Usage: advisor.js <command> [--dir <project>]
  hook                                    PreToolUse hook (lsh-init --advisor): reads the call on stdin
  ask --key <key>                         get the advice for a held call, record advisor.call with its cost
  check --tool <name> (--command <c> | --path <p> [--content <t>]) [--json]
                                          which rule fires for one call, without side effect
  scan <transcript.jsonl | folder>... [--show] [--json]
                                          how often the rules would have fired on past sessions
  report [--mission <slug>] [--json]      advice calls, cost and verdicts`;

function main(argv = process.argv.slice(2), { out = (t) => process.stdout.write(t), err = (t) => process.stderr.write(t), env = process.env, readStdin = () => fs.readFileSync(0, 'utf8') } = {}) {
  if (argv[0] === 'hook') {
    try {
      const payload = JSON.parse(readStdin());
      const project = path.resolve(env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd());
      const decision = decideHook(payload, { project, env });
      if (decision) out(`${JSON.stringify(decision)}\n`);
    } catch {
      // advisory only: an unreadable call or a journal error never blocks the agent
    }
    return 0;
  }
  try {
    const o = parseArgs(argv);
    const project = path.resolve(o.dir);
    switch (o.command) {
      case 'ask': {
        const r = ask(o.key, { project, env });
        (r.code === 0 ? out : err)(r.text);
        return r.code;
      }
      case 'check': {
        if (!o.tool) throw new AdvisorError('check needs --tool');
        const input = o.command_ !== null ? { command: o.command_ } : { file_path: o.path || '', content: o.content || '' };
        const hit = classify(o.tool, input, loadConfig(project).rules);
        out(o.json ? `${JSON.stringify(hit)}\n` : hit ? `ADVISE ${hit.rule}: ${hit.why}\n` : 'no rule\n');
        return 0;
      }
      case 'scan': {
        if (!o.positional.length) throw new AdvisorError('scan needs at least one transcript file or folder');
        const r = scan(o.positional, { config: loadConfig(project), show: o.show });
        if (o.json) out(`${JSON.stringify(r, null, 2)}\n`);
        else {
          const t = r.totals;
          out(`${t.transcripts} transcript(s), ${t.sessions} with tool calls, ${t.calls} tool calls, ${t.eligible} shell or edit calls\n`);
          out(`Would hold for advice: ${t.triggers} call(s), once per session and call (${t.eligible ? ((100 * t.triggers) / t.eligible).toFixed(2) : '0.00'} % of shell or edit calls; ${t.matches} calls match a rule)\n`);
          out(`By rule: ${RULE_IDS.map((rule) => `${rule} ${t.by_rule[rule]}`).join(', ')}\n`);
          for (const s of r.samples) out(`  ${s.rule.padEnd(9)} ${s.tool.padEnd(6)} ${JSON.stringify(s.target)}  (${s.why})\n`);
        }
        return 0;
      }
      case 'report': {
        const r = report(project, o.mission);
        if (o.json) out(`${JSON.stringify(r, null, 2)}\n`);
        else out(`Advisor${r.mission ? ` - mission ${r.mission}` : ''}: ${r.required} held call(s), ${r.calls} advice call(s), ${r.usd.toFixed(4)} USD, ${r.capped} capped, ${r.errors} error(s)\n${Object.entries(r.by_rule).map(([rule, x]) => `  ${rule}: ${x.calls} call(s), ${x.usd.toFixed(4)} USD`).join('\n')}${Object.keys(r.by_rule).length ? '\n' : ''}Verdicts: ${JSON.stringify(r.verdicts)}\n`);
        return 0;
      }
      default:
        if (o.command && o.command !== '--help' && o.command !== '-h') throw new AdvisorError(`unknown command ${o.command}`);
        out(`${USAGE}\n`);
        return 0;
    }
  } catch (error) {
    if (!(error instanceof AdvisorError)) throw error;
    err(`error: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { DEFAULTS, classify, callOf, keyOf, failureLoop, loadConfig, usage, capReached, decideHook, buildBrief, ask, scan, report, parseArgs, main, AdvisorError, SYSTEM };
