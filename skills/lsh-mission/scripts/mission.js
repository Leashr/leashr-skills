#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {
  MISSION_ATTRIBUTE,
  appendEvent,
  eventsFile,
  currentFile,
  readProjectEvents,
  readCurrentMission,
  parseResourceAttributes,
  missionFromEnv,
  resolveMission,
  bindSession,
  listSessionBindings,
  SESSION_ID,
} = require('./events.js');

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function mergedResourceAttributes(existing, mission) {
  const attributes = parseResourceAttributes(existing);
  if (mission) attributes[MISSION_ATTRIBUTE] = mission;
  else delete attributes[MISSION_ATTRIBUTE];
  return Object.entries(attributes).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join(',');
}

function localSettingsFile(project) {
  return path.join(project, '.claude', 'settings.local.json');
}

function setLocalSettingsMission(project, mission) {
  const file = localSettingsFile(project);
  let settings = {};
  if (fs.existsSync(file)) settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const env = settings.env && typeof settings.env === 'object' ? settings.env : {};
  const value = mergedResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES, mission);
  if (value) env.OTEL_RESOURCE_ATTRIBUTES = value;
  else delete env.OTEL_RESOURCE_ATTRIBUTES;
  if (Object.keys(env).length) settings.env = env;
  else delete settings.env;
  writeJson(file, settings);
}

function localSettingsMission(project) {
  const file = localSettingsFile(project);
  if (!fs.existsSync(file)) return null;
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parseResourceAttributes(settings.env && settings.env.OTEL_RESOURCE_ATTRIBUTES)[MISSION_ATTRIBUTE] || null;
  } catch {
    return null;
  }
}

function envLine(shell, value) {
  if (shell === 'powershell') return `$env:OTEL_RESOURCE_ATTRIBUTES = "${value}"`;
  if (shell === 'cmd') return `set "OTEL_RESOURCE_ATTRIBUTES=${value}"`;
  return `export OTEL_RESOURCE_ATTRIBUTES="${value}"`;
}

function start(project, options, env, out) {
  const slug = options.positional[0];
  if (!slug || !SLUG.test(slug)) {
    throw new Error('Mission slug must match [a-z0-9][a-z0-9._-]{0,63} (no spaces or commas: it goes into OTEL_RESOURCE_ATTRIBUTES).');
  }
  const current = readCurrentMission(project);
  if (current && current.mission === slug) {
    out(`Mission ${slug} is already current (started ${current.started_at}).`);
    return;
  }
  if (current && !options.switch) {
    throw new Error(`Mission ${current.mission} is still current. End it first, or pass --switch to end it and start ${slug}.`);
  }
  if (current) end(project, { positional: [], note: `switched to ${slug}` }, env, out);
  const startedAt = new Date().toISOString();
  writeJson(currentFile(project), { mission: slug, title: options.title || null, started_at: startedAt });
  appendEvent(eventsFile(project), { ts: startedAt, mission: slug, type: 'mission.started', source: 'lsh-mission', title: options.title || null });
  if (options.claudeLocalSettings) setLocalSettingsMission(project, slug);
  out(`Mission ${slug} started.`);
  out(attributionHelp(project, slug, env, options.claudeLocalSettings));
}

function attributionHelp(project, slug, env, wroteLocalSettings) {
  const value = mergedResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES, slug);
  const lines = [];
  if (wroteLocalSettings) {
    lines.push(`Claude Code: ${localSettingsFile(project)} now sets ${MISSION_ATTRIBUTE}=${slug} for every new session in this project (restart running sessions).`);
  } else {
    lines.push('To attribute OpenTelemetry cost to this mission, start the agent from a shell where:');
    lines.push(`  ${envLine('bash', value)}`);
    lines.push(`  ${envLine('powershell', value)}`);
    lines.push(`On Claude Code, "start --claude-local-settings" sets it for every session in this project instead.`);
  }
  return lines.join('\n');
}

function end(project, options, env, out) {
  const current = readCurrentMission(project);
  if (!current) throw new Error('No current mission.');
  const endedAt = new Date().toISOString();
  appendEvent(eventsFile(project), {
    ts: endedAt,
    mission: current.mission,
    type: 'mission.ended',
    source: 'lsh-mission',
    started_at: current.started_at,
    note: options.note || null,
  });
  writeJson(currentFile(project), { mission: null, last_mission: current.mission, ended_at: endedAt });
  if (localSettingsMission(project) === current.mission) setLocalSettingsMission(project, null);
  out(`Mission ${current.mission} ended.`);
  const open = listSessionBindings(project).filter((b) => b.mission === current.mission).length;
  if (open) out(`${open} session(s) are bound to ${current.mission} and keep it for their cost and hook decisions until they end; new sessions follow the next mission.`);
}

function show(project, options, env, out) {
  const current = readCurrentMission(project);
  if (!current) {
    out('No current mission.');
    return;
  }
  const { events } = readProjectEvents(project);
  const sessions = new Set(events.filter((e) => e.type === 'mission.session' && e.mission === current.mission).map((e) => e.session));
  const fromEnv = missionFromEnv(env);
  const fromSettings = localSettingsMission(project);
  out(`Mission: ${current.mission}${current.title ? ` (${current.title})` : ''}`);
  out(`Started: ${current.started_at}`);
  out(`Sessions linked: ${sessions.size}`);
  const others = listSessionBindings(project).filter((b) => b.mission !== current.mission);
  if (others.length) out(`Sessions still bound to another mission: ${others.length} (${[...new Set(others.map((b) => b.mission))].join(', ')}); their cost and hook decisions stay with that mission.`);
  out(`This shell's OTEL_RESOURCE_ATTRIBUTES: ${fromEnv ? `${MISSION_ATTRIBUTE}=${fromEnv}` : 'not set'}`);
  out(`Claude Code local settings: ${fromSettings ? `${MISSION_ATTRIBUTE}=${fromSettings}` : 'not set'}`);
  if (fromSettings && fromSettings !== current.mission) out(`WARNING: local settings attribute cost to ${fromSettings}, not ${current.mission}.`);
  else if (!fromSettings && fromEnv !== current.mission) out('WARNING: OpenTelemetry cost from this shell is not attributed to the current mission; see "env".');
}

function printEnv(project, options, env, out) {
  const current = readCurrentMission(project);
  if (!current) throw new Error('No current mission.');
  out(envLine(options.shell || 'bash', mergedResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES, current.mission)));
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
    stream.on('error', () => resolve(''));
  });
}

async function sessionStart(project, options, env, out, stdin) {
  let input = {};
  try {
    input = JSON.parse(await readStdin(stdin, 2000)) || {};
  } catch {
    input = {};
  }
  const resolved = resolveMission(project, env);
  if (typeof input.session_id !== 'string' || !SESSION_ID.test(input.session_id)) return;
  const bound = bindSession(project, input.session_id, resolved, { by: 'session-start', sessionSource: input.source || null });
  if (!bound.mission) return;
  let fileMission = null;
  try {
    const current = readCurrentMission(project);
    fileMission = current ? current.mission : null;
  } catch {
    fileMission = null;
  }
  if (fileMission && fileMission !== bound.mission) {
    out(`Leashr: this session is bound to mission ${bound.mission} (cost and hook decisions), but the current mission is ${fileMission}. The binding does not change; start a new session (or /clear) to work under ${fileMission}.`);
  }
}

function parseArgs(argv) {
  const options = { verb: argv[0], positional: [], dir: null, title: null, note: null, shell: null, switch: false, claudeLocalSettings: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--title') options.title = argv[++i];
    else if (arg === '--note') options.note = argv[++i];
    else if (arg === '--shell') options.shell = argv[++i];
    else if (arg === '--switch') options.switch = true;
    else if (arg === '--claude-local-settings') options.claudeLocalSettings = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else options.positional.push(arg);
  }
  return options;
}

const USAGE = `Usage: mission.js <command> [--dir <project>]
  start <slug> [--title <text>] [--switch] [--claude-local-settings]
  show
  end [--note <text>]
  env [--shell bash|powershell|cmd]
  session-start            (SessionStart hook: reads the hook JSON on stdin)`;

async function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  const out = (line) => process.stdout.write(`${line}\n`);
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exit(1);
  }
  const project = path.resolve(options.dir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const handlers = { start, show, end, env: printEnv };
  try {
    if (options.verb === 'session-start') {
      await sessionStart(project, options, process.env, out, process.stdin);
      process.stdin.destroy();
      return;
    }
    if (!handlers[options.verb]) throw new Error(USAGE);
    handlers[options.verb](project, options, process.env, out);
  } catch (error) {
    if (options.verb === 'session-start') {
      process.stderr.write(`Leashr session-start skipped: ${error.message}
`);
      return;
    }
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { parseArgs, start, end, show, printEnv, sessionStart, mergedResourceAttributes, setLocalSettingsMission, localSettingsMission, SLUG };
