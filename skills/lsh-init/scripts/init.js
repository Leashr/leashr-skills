#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SKILLS = path.resolve(__dirname, '..', '..');
const RUNTIME = [
  { from: path.join(SKILLS, 'lsh-rules', 'scripts', 'evaluate.js'), to: '.leashr/bin/evaluate.js' },
  { from: path.join(SKILLS, 'lsh-mission', 'scripts', 'mission.js'), to: '.leashr/bin/mission.js' },
  { from: path.join(SKILLS, 'lsh-mission', 'scripts', 'events.js'), to: '.leashr/bin/events.js' },
  { from: path.join(SKILLS, 'lsh-cap', 'scripts', 'cap.js'), to: '.leashr/bin/cap.js' },
  { from: path.join(SKILLS, 'lsh-learn', 'scripts', 'learn.js'), to: '.leashr/bin/learn.js' },
  { from: path.join(SKILLS, 'lsh-audit', 'scripts', 'audit.js'), to: '.leashr/bin/audit.js' },
];
// Optional runtime, copied only with its flag (--context, --advisor); --update-runtime and check.js see it only once installed.
const OPTIONAL_RUNTIME = [
  { from: path.join(SKILLS, 'lsh-context', 'scripts', 'context.js'), to: '.leashr/bin/context.js', flag: 'context' },
  { from: path.join(SKILLS, 'lsh-advisor', 'scripts', 'advisor.js'), to: '.leashr/bin/advisor.js', flag: 'advisor' },
];
const installedRuntime = (target) => [...RUNTIME, ...OPTIONAL_RUNTIME.filter((item) => fs.existsSync(path.join(target, item.to)))];
const BIN = (script) => `node "$CLAUDE_PROJECT_DIR/.leashr/bin/${script}"`;
// lsh-context: guided /compact (PreCompact), compaction event (PostCompact), reminder after compact and, with
// autoResume, the last handoff of the mission after /clear or at startup (SessionStart).
function contextHooks({ autoResume = false } = {}) {
  return [
    ['PreCompact', { hooks: [{ type: 'command', command: `${BIN('context.js')} hook pre-compact`, timeout: 10 }] }, '.leashr/bin/context.js', 'PreCompact (context)'],
    ['PostCompact', { hooks: [{ type: 'command', command: `${BIN('context.js')} hook post-compact`, timeout: 10 }] }, '.leashr/bin/context.js', 'PostCompact (context)'],
    ['SessionStart', { matcher: autoResume ? 'compact|clear|startup' : 'compact', hooks: [{ type: 'command', command: `${BIN('context.js')} hook session-start${autoResume ? ' --auto-resume' : ''}`, timeout: 10 }] }, '.leashr/bin/context.js', `SessionStart (context${autoResume ? ', auto-resume' : ''})`],
  ];
}
// lsh-advisor: asks for a stronger model's opinion before a risky call, within a cap per mission.
function advisorHooks() {
  return [['PreToolUse', { matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `${BIN('advisor.js')} hook`, timeout: 10 }] }, '.leashr/bin/advisor.js', 'PreToolUse (advisor)']];
}
const STATUS_LINE = { type: 'command', command: `${BIN('cap.js')} statusline`, refreshInterval: 2 };
const GITIGNORE = 'state/\n';
const DEFAULT_RULES = path.join(SKILLS, 'lsh-rules', 'scripts', 'default-rules.json');
const RULES_SCRIPT = path.join(SKILLS, 'lsh-rules', 'scripts', 'rules.js');
const DEFAULT_ENDPOINT = 'http://127.0.0.1:4318';
const RUNTIME_HASHES = path.join(__dirname, 'runtime-hashes.json');
const BACKUP_SUFFIX = '.user-backup';

function otelEnv(endpoint) {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_METRIC_EXPORT_INTERVAL: '10000',
    OTEL_LOGS_EXPORT_INTERVAL: '5000',
  };
}

class InitError extends Error {}

const slash = (p) => p.replace(/\\/g, '/');
const json = (data) => `${JSON.stringify(data, null, 2)}\n`;

function realInside(target, file) {
  let probe = file;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  const rel = path.relative(fs.realpathSync(target), real);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertInside(target, file) {
  const rel = path.relative(target, file);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !realInside(target, file)) {
    throw new InitError(`Refusing to write outside the target: ${file}`);
  }
}

function readJson(file) {
  if (!fs.existsSync(file)) return { exists: false, data: {}, text: '' };
  const text = fs.readFileSync(file, 'utf8');
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
    return { exists: true, data, text };
  } catch (error) {
    throw new InitError(`${file} is not a valid JSON object (${error.message}); fix it first, nothing was written.`);
  }
}

function hookMarker(group, marker) {
  return (group.hooks || []).some((hook) => [hook.command, ...(hook.args || [])].join(' ').replace(/\\/g, '/').includes(marker));
}

function ensureHook(settings, event, group, marker) {
  if (settings.hooks === undefined) settings.hooks = {};
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) throw new InitError('"hooks" in settings is not an object.');
  if (settings.hooks[event] === undefined) settings.hooks[event] = [];
  if (!Array.isArray(settings.hooks[event])) throw new InitError(`"hooks.${event}" in settings is not an array.`);
  if (settings.hooks[event].some((existing) => hookMarker(existing, marker))) return false;
  settings.hooks[event].push(group);
  return true;
}

const isOurStatusLine = (statusLine) => Boolean(statusLine && typeof statusLine.command === 'string' && statusLine.command.replace(/\\/g, '/').includes('.leashr/bin/cap.js'));

function defaultUserSettings(env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

// The cap needs its statusline to see the cost of interactive sessions. An existing statusline is
// never replaced silently: it is a CONFLICT, or with --chain-statusline it is kept and run first.
function statusLinePlan(target, settings, { chainStatusline, userSettings }) {
  const chainFile = path.join(target, '.leashr', 'statusline-chain.json');
  const local = readJson(path.join(target, '.claude', 'settings.local.json')).data;
  if (local.statusLine && !isOurStatusLine(local.statusLine)) {
    return { conflict: { kind: 'conflict', file: path.join(target, '.claude', 'settings.local.json'), note: 'statusLine here overrides the project one, so the cap statusline cannot run; remove it or add it to the chain by hand' } };
  }
  if (isOurStatusLine(settings.statusLine)) return {};
  let existing = null;
  let from = null;
  if (settings.statusLine) {
    existing = settings.statusLine;
    from = '.claude/settings.json';
  } else {
    let user = {};
    try {
      user = userSettings ? readJson(userSettings).data : {};
    } catch {
      return { conflict: { kind: 'conflict', file: path.join(target, '.claude', 'settings.json'), note: `user settings ${slash(userSettings)} are not valid JSON, so an existing statusline cannot be ruled out; statusLine not added (fix the file or pass --user-settings)` } };
    }
    if (user.statusLine && !isOurStatusLine(user.statusLine)) {
      existing = user.statusLine;
      from = slash(userSettings);
    }
  }
  if (!existing) {
    settings.statusLine = { ...STATUS_LINE };
    return { added: 'statusLine' };
  }
  if (!chainStatusline) {
    return { conflict: { kind: 'conflict', chainable: true, file: path.join(target, '.claude', 'settings.json'), note: `a statusLine is already set in ${from}; not replaced. Re-run with --chain-statusline to keep it and add the cap state after it` } };
  }
  if (typeof existing.command !== 'string' || !existing.command) {
    return { conflict: { kind: 'conflict', file: path.join(target, '.claude', 'settings.json'), note: `the statusLine in ${from} has no command to chain; not replaced` } };
  }
  const chain = json(from === '.claude/settings.json' ? { command: existing.command, from, statusLine: existing } : { command: existing.command, from });
  if (fs.existsSync(chainFile) && fs.readFileSync(chainFile, 'utf8') !== chain) {
    return { conflict: { kind: 'conflict', file: chainFile, note: 'a different chained statusline is already recorded; not overwritten' } };
  }
  settings.statusLine = { ...STATUS_LINE };
  return { added: `statusLine (chains the one from ${from})`, chainStep: fs.existsSync(chainFile) ? { kind: 'same', file: chainFile } : { kind: 'write', file: chainFile, content: chain, diff: true, note: `statusline from ${from}, run first` } };
}

// sha256 of a runtime file with line endings normalised, so a checkout with CRLF is still recognised.
const runtimeHash = (text) => crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

function loadKnownRuntime() {
  return JSON.parse(fs.readFileSync(RUNTIME_HASHES, 'utf8'));
}

// --update-runtime: only the files of .leashr/bin. A file is replaced when it is a version Leashr shipped
// (listed in runtime-hashes.json); anything else was changed by the user and needs --force (backed up first).
function runtimePlan(target, { force, knownRuntime }) {
  const plan = [];
  for (const item of installedRuntime(target)) {
    const file = path.join(target, item.to);
    const content = fs.readFileSync(item.from, 'utf8');
    if (!fs.existsSync(file)) {
      plan.push({ kind: 'write', file, content, diff: true, note: 'new runtime file' });
      continue;
    }
    const previous = fs.readFileSync(file, 'utf8');
    if (previous === content) plan.push({ kind: 'same', file });
    else if (((knownRuntime || {})[path.basename(item.to)] || []).includes(runtimeHash(previous))) {
      plan.push({ kind: 'update', file, content, previous, diff: true, note: 'known older Leashr version' });
    } else if (force) {
      plan.push({ kind: 'update', file, content, previous, diff: true, backup: `${file}${BACKUP_SUFFIX}`, note: `modified or unknown version, replaced because of --force; copy kept as ${path.basename(file)}${BACKUP_SUFFIX}` });
    } else {
      plan.push({ kind: 'conflict', file, note: 'not a version Leashr shipped (modified?); not replaced, use --force to replace it (a backup is kept)' });
    }
  }
  return plan;
}

// One line per bundled default rule that the project's rules.json lacks or holds in another version. The file is
// the user's: it is only read here; rules.js merge-defaults merges it on request.
function defaultRulesReport(target) {
  const file = path.join(target, '.leashr', 'rules.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return [`.leashr/rules.json not readable (${error.code || error.message}): default rules not compared.`];
  }
  if (!data || !Array.isArray(data.rules)) return ['.leashr/rules.json has no "rules" array: default rules not compared.'];
  const notes = {
    missing: 'default rule absent from your file',
    outdated: 'an older Leashr version of this default; merge-defaults replaces it',
    modified: 'differs from every Leashr version (yours); merge-defaults keeps it',
  };
  const rows = require(RULES_SCRIPT).compareWithDefaults(data).filter((row) => row.status !== 'current');
  if (!rows.length) return ['.leashr/rules.json has every default rule in its current version.'];
  const merge = `node "${slash(RULES_SCRIPT)}" merge-defaults --rules "${slash(file)}"`;
  return [
    '.leashr/rules.json is yours and was not touched. Default rules that differ:',
    ...rows.map((row) => `  ${row.status.padEnd(9)} ${row.id}  (${notes[row.status]})`),
    `Preview the merge: ${merge} --dry-run`,
    `Apply it: ${merge} --write (your own and modified rules are kept, a backup is written), then rules.js test --rules "${slash(file)}"`,
  ];
}

function projectPlan(target, options = {}) {
  const plan = [];
  const rulesFile = path.join(target, '.leashr', 'rules.json');
  plan.push(fs.existsSync(rulesFile)
    ? { kind: 'keep', file: rulesFile, note: 'existing rules kept as they are' }
    : { kind: 'write', file: rulesFile, content: fs.readFileSync(DEFAULT_RULES, 'utf8'), diff: true, note: 'default rules' });

  for (const item of [...RUNTIME, ...OPTIONAL_RUNTIME.filter((o) => options[o.flag])]) {
    const file = path.join(target, item.to);
    const content = fs.readFileSync(item.from, 'utf8');
    if (!fs.existsSync(file)) plan.push({ kind: 'write', file, content, note: `runtime copy of ${slash(path.relative(SKILLS, item.from))}` });
    else if (fs.readFileSync(file, 'utf8') === content) plan.push({ kind: 'same', file });
    else plan.push({ kind: 'conflict', file, note: 'differs from this skill version; not overwritten' });
  }

  const settingsFile = path.join(target, '.claude', 'settings.json');
  const current = readJson(settingsFile);
  const settings = JSON.parse(JSON.stringify(current.data));
  const added = [];
  const hooks = [
    ['PreToolUse', { matcher: '*', hooks: [{ type: 'command', command: BIN('evaluate.js'), timeout: 5, onFailure: 'block' }] }, '.leashr/bin/evaluate.js', 'PreToolUse (rules)'],
    ['PreToolUse', { matcher: '*', hooks: [{ type: 'command', command: `${BIN('cap.js')} guard`, timeout: 10, onFailure: 'block' }] }, '.leashr/bin/cap.js', 'PreToolUse (cap)'],
    ['UserPromptSubmit', { hooks: [{ type: 'command', command: `${BIN('cap.js')} prompt`, timeout: 10, onFailure: 'block' }] }, '.leashr/bin/cap.js', 'UserPromptSubmit (cap)'],
    ['PostToolUseFailure', { matcher: '*', hooks: [{ type: 'command', command: `${BIN('learn.js')} record`, timeout: 5 }] }, '.leashr/bin/learn.js', 'PostToolUseFailure (learn)'],
    ['SessionStart', { hooks: [{ type: 'command', command: `${BIN('mission.js')} session-start`, timeout: 5 }] }, '.leashr/bin/mission.js', 'SessionStart'],
    ...(options.context ? contextHooks({ autoResume: options.autoResume }) : []),
    ...(options.advisor ? advisorHooks() : []),
  ];
  for (const [event, group, marker, label] of hooks) {
    if (ensureHook(settings, event, group, marker)) added.push(label);
  }
  const statusLine = statusLinePlan(target, settings, options);
  if (statusLine.added) added.push(statusLine.added);
  if (statusLine.chainStep) plan.push(statusLine.chainStep);
  plan.push(added.length
    ? { kind: 'write', file: settingsFile, content: json(settings), previous: current.text, diff: true, note: `added: ${added.join(', ')}` }
    : { kind: 'same', file: settingsFile });
  if (statusLine.conflict) plan.push(statusLine.conflict);

  const gitignore = path.join(target, '.leashr', '.gitignore');
  plan.push(fs.existsSync(gitignore) ? { kind: 'keep', file: gitignore, note: 'existing file kept; it should ignore state/' } : { kind: 'write', file: gitignore, content: GITIGNORE, note: 'runtime state (statusline cost, collector heartbeat) stays out of git' });

  const missionDir = path.join(target, '.mission');
  plan.push(fs.existsSync(missionDir) ? { kind: 'same', file: missionDir } : { kind: 'mkdir', file: missionDir });
  return plan;
}

function userPlan(target, endpoint) {
  const settingsFile = path.join(target, 'settings.json');
  const current = readJson(settingsFile);
  const settings = JSON.parse(JSON.stringify(current.data));
  if (settings.env === undefined) settings.env = {};
  if (!settings.env || typeof settings.env !== 'object' || Array.isArray(settings.env)) throw new InitError('"env" in settings is not an object.');
  const plan = [];
  const added = [];
  for (const [key, value] of Object.entries(otelEnv(endpoint))) {
    if (settings.env[key] === undefined) {
      settings.env[key] = value;
      added.push(key);
    } else if (String(settings.env[key]) !== value) {
      plan.push({ kind: 'conflict', file: settingsFile, note: `env ${key} is already "${settings.env[key]}", wanted "${value}"; not overwritten` });
    }
  }
  plan.unshift(added.length
    ? { kind: 'write', file: settingsFile, content: json(settings), previous: current.text, diff: true, note: `env added: ${added.join(', ')}` }
    : { kind: 'same', file: settingsFile });
  return plan;
}

function lineDiff(before, after) {
  const a = before ? before.replace(/\n$/, '').split('\n') : [];
  const b = after.replace(/\n$/, '').split('\n');
  const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i += 1;
      j += 1;
    } else if (i < a.length && (j >= b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
      out.push(`- ${a[i]}`);
      i += 1;
    } else {
      out.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  return out;
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function init({ target, scope = 'project', dryRun = false, endpoint = DEFAULT_ENDPOINT, chainStatusline = false, userSettings = defaultUserSettings(process.env), updateRuntime = false, force = false, knownRuntime = null, context = false, autoResume = false, advisor = false }) {
  if (!target) throw new InitError('--target <dir> is required.');
  if (autoResume && !context) throw new InitError('--auto-resume needs --context.');
  if ((context || advisor) && (updateRuntime || scope !== 'project')) throw new InitError('--context and --advisor work in project scope, without --update-runtime.');
  const root = path.resolve(target);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new InitError(`Target is not an existing directory: ${root}`);
  if (!['project', 'user'].includes(scope)) throw new InitError('--scope must be project or user.');
  if (updateRuntime && scope !== 'project') throw new InitError('--update-runtime works in project scope only.');
  if (force && !updateRuntime) throw new InitError('--force only applies to --update-runtime.');
  const plan = updateRuntime
    ? runtimePlan(root, { force, knownRuntime: knownRuntime || loadKnownRuntime() })
    : scope === 'user' ? userPlan(root, endpoint) : projectPlan(root, { chainStatusline, userSettings, context, autoResume, advisor });
  const binDir = path.join(root, '.leashr', 'bin');
  for (const step of plan) {
    assertInside(root, step.file);
    if (updateRuntime) {
      assertInside(binDir, step.file);
      if (step.backup) assertInside(binDir, step.backup);
    }
  }
  const lines = [`Leashr ${updateRuntime ? 'update-runtime' : `init (${scope} scope)`} -> ${slash(root)}${dryRun ? ' [dry run]' : ''}`];
  const labels = { update: 'update', write: 'write', mkdir: 'mkdir', same: 'unchanged', keep: 'kept', conflict: 'CONFLICT' };
  for (const step of plan) {
    const rel = slash(path.relative(root, step.file)) + (step.kind === 'mkdir' ? '/' : '');
    lines.push(`  ${labels[step.kind].padEnd(9)} ${rel}${step.note ? `  (${step.note})` : ''}`);
  }
  if (dryRun) {
    for (const step of plan.filter((s) => (s.kind === 'write' || s.kind === 'update') && s.diff)) {
      const rel = slash(path.relative(root, step.file));
      lines.push('', `--- ${rel} (${step.previous ? 'current' : 'absent'})`, `+++ ${rel} (planned)`, ...lineDiff(step.previous || '', step.content));
    }
    lines.push('', 'Dry run: nothing was written.');
  } else {
    for (const step of plan) {
      if (step.backup) fs.copyFileSync(step.file, step.backup);
      if (step.kind === 'write' || step.kind === 'update') writeAtomic(step.file, step.content);
      if (step.kind === 'mkdir') fs.mkdirSync(step.file, { recursive: true });
    }
  }
  if (updateRuntime) {
    if (fs.existsSync(path.join(root, '.leashr', 'rules.json'))) lines.push('', ...defaultRulesReport(root));
  } else if (scope === 'project') {
    if (!fs.existsSync(path.join(root, '.leashr', 'cap.json'))) {
      lines.push('', 'Spending cap: none set (Leashr does not pick an amount). Set one with:', '  node .leashr/bin/cap.js set --mission <usd> --day <usd>');
    }
    lines.push('', 'OpenTelemetry: Claude Code ignores telemetry switches in project settings (observed on 2.1.310).');
    lines.push('Enable it in user settings (lsh-init --scope user --target <claude config dir>) or in the shell:');
    for (const [key, value] of Object.entries(otelEnv(endpoint))) lines.push(`  export ${key}=${value}`);
  }
  const conflicts = plan.filter((s) => s.kind === 'conflict').length;
  if (conflicts && !dryRun) {
    const onlyStatusLine = plan.filter((s) => s.kind === 'conflict').every((s) => s.chainable);
    lines.push('', onlyStatusLine
      ? 'Exit code 3: everything else was written and works (rules, guard hook, spending-cap hooks, audit). Only your existing statusLine was left as it is. To show the cap state in it, re-run with --chain-statusline: your statusline is kept and runs first.'
      : `Exit code 3: everything else was written and works, but ${conflicts} item${conflicts > 1 ? 's were' : ' was'} left untouched (see CONFLICT above). Resolve ${conflicts > 1 ? 'them' : 'it'} and re-run, or accept it as is.`);
  }
  return { plan, conflicts, text: `${lines.join('\n')}\n` };
}

function parseArgs(argv) {
  const options = { target: null, scope: 'project', dryRun: false, endpoint: DEFAULT_ENDPOINT, chainStatusline: false, userSettings: defaultUserSettings(process.env), updateRuntime: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') options.target = argv[++i];
    else if (arg === '--scope') options.scope = argv[++i];
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--endpoint') options.endpoint = argv[++i];
    else if (arg === '--chain-statusline') options.chainStatusline = true;
    else if (arg === '--update-runtime') options.updateRuntime = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--user-settings') options.userSettings = path.resolve(argv[++i]);
    else if (arg === '--context') options.context = true;
    else if (arg === '--auto-resume') options.autoResume = true;
    else if (arg === '--advisor') options.advisor = true;
    else throw new InitError(`Unknown option: ${arg}`);
  }
  if (options.force && !options.updateRuntime) throw new InitError('--force only applies to --update-runtime.');
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(options.endpoint)) {
    throw new InitError('--endpoint must be a local http://127.0.0.1:<port> collector.');
  }
  return options;
}

function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  try {
    const result = init(parseArgs(process.argv.slice(2)));
    process.stdout.write(result.text);
    const { checkClaudeCode, findClaudeCode } = require('./compat.js');
    const claude = checkClaudeCode(findClaudeCode());
    process.stdout.write(`\n${claude.line}\n${claude.warning ? `WARNING: ${claude.warning}\n` : ''}`);
    process.exit(result.conflicts ? 3 : 0);
  } catch (error) {
    if (!(error instanceof InitError)) throw error;
    process.stderr.write(`${error.message}\nUsage: init.js --target <dir> [--scope project|user] [--dry-run] [--chain-statusline] [--update-runtime [--force]] [--user-settings <file>] [--endpoint http://127.0.0.1:4318] [--context [--auto-resume]] [--advisor]\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { init, parseArgs, lineDiff, otelEnv, InitError, RUNTIME, OPTIONAL_RUNTIME, installedRuntime, contextHooks, advisorHooks, STATUS_LINE, BIN, DEFAULT_RULES, readJson, json, slash, assertInside, writeAtomic, runtimeHash, loadKnownRuntime, isOurStatusLine };
