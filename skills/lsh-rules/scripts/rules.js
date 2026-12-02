#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { loadRules, compileRules, resolveRulesData, mergeOverlay, EXTENDS, RulesError } = require('./evaluate.js');

const EVALUATE = path.join(__dirname, 'evaluate.js');
const BUNDLED_RULES = path.join(__dirname, 'default-rules.json');
const BUNDLED_HISTORY = path.join(__dirname, 'default-rules-history.json');
const BUNDLED_CASES = path.join(__dirname, 'cases.json');
const TIMEOUT_CASE_MS = 500;

function defaultRulesFile(cwd) {
  const project = path.join(cwd, '.leashr', 'rules.json');
  return fs.existsSync(project) ? project : BUNDLED_RULES;
}

function caseInput(testCase, cwd = null) {
  if (testCase.raw !== undefined) return testCase.raw;
  const toolInput = testCase.input !== undefined ? testCase.input : testCase.command !== undefined ? { command: testCase.command } : { file_path: testCase.path };
  // agent: run the case as a sub-agent, the way Claude Code reports one (agent_id and agent_type in the input).
  const agent = testCase.agent ? { agent_id: 'lsh-rules-test-agent', agent_type: testCase.agent } : {};
  // permission_mode: the Claude Code mode the case runs in (auto, default); cwd: the case's own project.
  const mode = testCase.permission_mode ? { permission_mode: testCase.permission_mode } : {};
  return JSON.stringify({
    session_id: 'lsh-rules-test',
    hook_event_name: 'PreToolUse',
    tool_name: testCase.tool,
    tool_input: toolInput,
    ...agent,
    ...mode,
    ...(cwd ? { cwd } : {}),
  });
}

// A case with "mode": "autopilot" runs against the same rules with "mode": "autopilot" set (written once per run).
function autopilotRules(rulesFile, tmp) {
  const file = path.join(tmp, 'rules-autopilot.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ ...resolveRulesData(JSON.parse(fs.readFileSync(rulesFile, 'utf8')), rulesFile), mode: 'autopilot' }));
  return file;
}

// Each case runs in its own throwaway project with no mission in the environment: in a real project the first case would bind the
// session 'lsh-rules-test' to the active mission, adding a mission.session event to the journal (321 events for 320 decisions)
// and a session file to the project.
function runCase(testCase, rulesFile, eventsFile) {
  // setup: files written in the case's project first ({ "x.js": "code" }), for a case that reads a script
  for (const [name, text] of Object.entries(testCase.setup || {})) fs.writeFileSync(path.join(path.dirname(eventsFile), name), text);
  return new Promise((resolve) => {
    const args = [EVALUATE, '--rules', rulesFile, '--events', eventsFile, '--project', path.dirname(eventsFile)];
    const env = { ...process.env };
    delete env.OTEL_RESOURCE_ATTRIBUTES;
    delete env.CLAUDE_PROJECT_DIR;
    if (testCase.keep_open) args.push('--stdin-timeout-ms', String(TIMEOUT_CASE_MS));
    const started = Date.now();
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      let decision = 'defer';
      if (code === 2) decision = 'deny';
      else if (code !== 0) decision = `exit ${code}`;
      else if (stdout.trim()) {
        try {
          decision = JSON.parse(stdout).hookSpecificOutput.permissionDecision;
        } catch {
          decision = 'unparsable output';
        }
      }
      resolve({ decision, code, stderr: stderr.trim(), ms: Date.now() - started });
    });
    if (testCase.keep_open) return;
    child.stdin.end(caseInput(testCase, testCase.mode === 'autopilot' ? path.dirname(eventsFile) : null));
  });
}

async function runTests({ rulesFile, casesFile, write = (text) => process.stdout.write(text) }) {
  const cases = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-rules-test-'));
  // One hook process per case, several at a time; each case has its own project and journal, read back in case order.
  const eventsFiles = cases.map((_, i) => path.join(tmp, String(i), 'events.jsonl'));
  for (const file of eventsFiles) fs.mkdirSync(path.dirname(file));
  const rows = new Array(cases.length);
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const i = next++;
      const outcome = await runCase(cases[i], cases[i].mode === 'autopilot' ? autopilotRules(rulesFile, tmp) : rulesFile, eventsFiles[i]);
      rows[i] = { testCase: cases[i], outcome, pass: cases[i].expect.includes(outcome.decision) };
    }
  };
  // LEASHR_TEST_JOBS caps the hook processes run at once (a machine that must stay usable during the run).
  const jobs = Number.parseInt(process.env.LEASHR_TEST_JOBS, 10) > 0 ? Number.parseInt(process.env.LEASHR_TEST_JOBS, 10) : os.availableParallelism();
  await Promise.all(Array.from({ length: Math.min(jobs, cases.length) }, worker));
  const audit = eventsFiles.flatMap((file) => (fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []));
  fs.rmSync(tmp, { recursive: true, force: true });
  write(`Rules: ${rulesFile}\nCases: ${casesFile}\n\n`);
  write(`${'RESULT'.padEnd(7)}${'FAMILY'.padEnd(12)}${'CASE'.padEnd(34)}${'EXPECTED'.padEnd(14)}${'GOT'.padEnd(8)}MS\n`);
  for (const { testCase, outcome, pass } of rows) {
    const name = testCase.agent ? `[${testCase.agent}] ${testCase.name}` : testCase.name;
    write(`${(pass ? 'PASS' : 'FAIL').padEnd(7)}${testCase.family.padEnd(12)}${name.slice(0, 33).padEnd(34)}${testCase.expect.join('|').padEnd(14)}${outcome.decision.padEnd(8)}${outcome.ms}\n`);
  }
  const failed = rows.filter((row) => !row.pass).length;
  const auditOk = audit.length === rows.length && audit.every((event, i) => event.decision === rows[i].outcome.decision
    && (rows[i].testCase.raw !== undefined || rows[i].testCase.keep_open || event.agent === (rows[i].testCase.agent || 'main')));
  write(`\n${rows.length - failed}/${rows.length} cases passed.\n`);
  write(`Audit: ${audit.length} event(s) for ${rows.length} decision(s), ${auditOk ? 'one per decision, decisions match' : 'MISMATCH'}.\n`);
  return { rows, audit, failed, auditOk, ok: failed === 0 && auditOk };
}

// A rule's identity for the merge: its JSON with keys sorted, so formatting and key order do not matter.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

const ruleHash = (rule) => crypto.createHash('sha256').update(canonical(rule)).digest('hex');

// Each bundled default rule against the project's rules: current (same as now), outdated (a version Leashr shipped
// earlier, listed in default-rules-history.json), modified (differs from every shipped version: the user's) or missing.
function compareWithDefaults(projectData, { defaults = JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')), history = JSON.parse(fs.readFileSync(BUNDLED_HISTORY, 'utf8')) } = {}) {
  const have = new Map((projectData.rules || []).map((rule) => [rule && rule.id, rule]));
  return defaults.rules.map((rule) => {
    const mine = have.get(rule.id);
    if (!mine) return { id: rule.id, status: 'missing', rule };
    const hash = ruleHash(mine);
    if (hash === ruleHash(rule)) return { id: rule.id, status: 'current', rule };
    return { id: rule.id, status: (history.rules[rule.id] || []).includes(hash) ? 'outdated' : 'modified', rule, mine };
  });
}

function mergeDefaults(projectData, options) {
  const rows = compareWithDefaults(projectData, options);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const rules = projectData.rules.map((rule) => {
    const row = rule && byId.get(rule.id);
    return row && row.status === 'outdated' ? row.rule : rule;
  });
  for (const row of rows) if (row.status === 'missing') rules.push(row.rule);
  return { rows, merged: { ...projectData, rules } };
}

const RANK = { allow: 0, ask: 2, deny: 3 };

// A complete rules.json (written by init before 0.1.11) turned into the file that extends the defaults: only the user's
// own rules, the defaults they changed and the defaults they removed are kept, so an update no longer rewrites it.
// - a default in its current or an earlier Leashr version is dropped (read from bin/default-rules.json, as
//   merge-defaults would have updated it), except when the current version is less strict: the old one is kept;
// - a default changed by the user (modified) and the user's own rules are kept as they are;
// - a default absent from the file goes to "disabled" when it allows, so nothing is let through that was not; an absent
//   ask or deny default is enabled (it only adds a check, as merge-defaults would have).
// The result is checked before it is returned: every kept rule is unchanged, no ask or deny rule gets weaker, the default
// decision and the mode stay. Anything else throws: the caller keeps the complete file, which still works.
function toOverlay(projectData, options = {}) {
  if (!projectData || typeof projectData !== 'object' || !Array.isArray(projectData.rules)) throw new RulesError('no "rules" array');
  if (projectData.extends !== undefined) return null;
  const defaults = options.defaults || JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8'));
  compileRules(projectData);
  const rows = compareWithDefaults(projectData, { ...options, defaults });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const kept = [];
  const disabled = [];
  const notes = { dropped: 0, own: 0, modified: [], keptStricter: [], disabled: [], enabled: [] };
  for (const rule of projectData.rules) {
    const row = byId.get(rule.id);
    if (!row) {
      kept.push(rule);
      notes.own += 1;
    } else if (row.status === 'modified') {
      kept.push(rule);
      notes.modified.push(rule.id);
    } else if (row.status === 'outdated' && RANK[row.rule.decision] < RANK[rule.decision]) {
      kept.push(rule);
      notes.keptStricter.push(rule.id);
    } else notes.dropped += 1;
  }
  for (const row of rows.filter((r) => r.status === 'missing')) {
    if (row.rule.decision === 'allow') {
      disabled.push(row.id);
      notes.disabled.push(row.id);
    } else notes.enabled.push(row.id);
  }
  const { version, default: fallback, rules: _, ...settings } = projectData;
  const overlay = { version, extends: EXTENDS };
  if (fallback !== undefined && fallback !== defaults.default) overlay.default = fallback;
  Object.assign(overlay, settings, { disabled, rules: kept });
  const resolved = mergeOverlay(overlay, defaults);
  compileRules(resolved);
  const after = new Map(resolved.rules.map((rule) => [rule.id, rule]));
  for (const rule of kept) {
    if (!after.has(rule.id) || ruleHash(after.get(rule.id)) !== ruleHash(rule)) throw new RulesError(`rule ${rule.id} would change in the migration`);
  }
  for (const rule of projectData.rules) {
    if (rule.decision === 'allow') continue;
    const now = after.get(rule.id);
    if (!now || RANK[now.decision] < RANK[rule.decision]) throw new RulesError(`${rule.decision} rule ${rule.id} would get weaker in the migration`);
  }
  if ((resolved.default || 'defer') !== (projectData.default || 'defer') || (resolved.mode || 'default') !== (projectData.mode || 'default')) {
    throw new RulesError('the default decision or the mode would change in the migration');
  }
  return { overlay, notes };
}

// The merged file must be readable by the hook the project really runs (.leashr/bin/evaluate.js): an older copy
// refuses unknown keys such as "agent" and would then deny every call. One harmless call is replayed through it.
function runtimeAccepts(evaluator, rulesFile) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-rules-merge-'));
  try {
    const result = spawnSync(process.execPath, [evaluator, '--rules', rulesFile, '--events', path.join(tmp, 'events.jsonl')], {
      input: JSON.stringify({ session_id: 'lsh-rules-merge-check', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'README.md' } }),
      encoding: 'utf8',
    });
    return result.status === 0 ? { ok: true } : { ok: false, reason: (result.stderr || result.stdout || `exit ${result.status}`).trim() };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function cmdMergeDefaults(options, write) {
  const file = options.rulesFile;
  if (file === BUNDLED_RULES) throw new RulesError('merge-defaults needs the project rules: --rules <project>/.leashr/rules.json (or run it from the project root)');
  let projectData;
  try {
    projectData = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new RulesError(`${file} is not readable JSON (${error.message}); fix it first, nothing was written`);
  }
  if (!projectData || !Array.isArray(projectData.rules)) throw new RulesError(`${file} has no "rules" array; nothing was written`);
  if (projectData.extends !== undefined) {
    write(`Rules: ${file}\n  This file extends the Leashr defaults (${path.join(path.dirname(file), 'bin', 'default-rules.json')}), which are always current: nothing to merge. Your ${projectData.rules.length} rule(s) and ${(projectData.disabled || []).length} disabled default(s) stay as they are.\n`);
    return 0;
  }
  const { rows, merged } = mergeDefaults(projectData);
  const labels = { missing: 'add', outdated: 'update', modified: 'keep', current: 'current' };
  const notes = {
    missing: 'default rule absent from your file',
    outdated: 'an older Leashr default, replaced by the current one',
    modified: 'yours: differs from every Leashr default, never overwritten',
  };
  write(`Rules: ${file}${options.apply ? '' : ' [dry run]'}\n`);
  for (const row of rows.filter((r) => r.status !== 'current')) write(`  ${labels[row.status].padEnd(8)}${row.id}  (${notes[row.status]})\n`);
  const own = projectData.rules.filter((rule) => !rows.some((row) => row.id === (rule && rule.id))).length;
  const changes = rows.filter((r) => r.status === 'missing' || r.status === 'outdated').length;
  write(`  ${rows.filter((r) => r.status === 'current').length} default rule(s) already current, ${own} rule(s) of your own kept as they are.\n`);
  if (!changes) {
    write('Nothing to merge.\n');
    return 0;
  }
  compileRules(merged);
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  const evaluator = path.join(path.dirname(file), 'bin', 'evaluate.js');
  if (fs.existsSync(evaluator)) {
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-rules-merged-')), 'rules.json');
    fs.writeFileSync(tmp, text);
    const accepted = runtimeAccepts(evaluator, tmp);
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    if (!accepted.ok) {
      throw new RulesError(`the installed hook ${evaluator} cannot read the merged rules, every tool call would be denied (${accepted.reason}). Update it first: lsh-init --update-runtime --target <project>. Nothing was written.`);
    }
  }
  if (!options.apply) {
    write(`Dry run: nothing was written. Apply with: rules.js merge-defaults --rules ${file} --write\n`);
    return 0;
  }
  fs.copyFileSync(file, `${file}.user-backup`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  write(`Written (${changes} rule(s) added or updated); previous file kept as ${file}.user-backup (git ignores it when .leashr/.gitignore has *.user-backup, which init writes or --update-runtime adds). Now run: rules.js test --rules ${file}\n`);
  return 0;
}

function parseArgs(argv, cwd) {
  const [command, ...rest] = argv;
  const options = { command, rulesFile: null, casesFile: BUNDLED_CASES, apply: false };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--rules') options.rulesFile = path.resolve(rest[++i]);
    else if (rest[i] === '--cases') options.casesFile = path.resolve(rest[++i]);
    else if (rest[i] === '--write' && command === 'merge-defaults') options.apply = true;
    else if (rest[i] === '--dry-run' && command === 'merge-defaults') options.dryRun = true;
    else throw new Error(`Unknown option: ${rest[i]}`);
  }
  if (options.apply && options.dryRun) throw new Error('--write and --dry-run exclude each other');
  options.rulesFile = options.rulesFile || defaultRulesFile(cwd);
  return options;
}

async function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  let options;
  try {
    options = parseArgs(process.argv.slice(2), process.cwd());
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  if (options.command === 'check') {
    try {
      const compiled = loadRules(options.rulesFile);
      process.stdout.write(`OK: ${options.rulesFile} (${compiled.rules.length} rules, default ${compiled.default})\n`);
    } catch (error) {
      if (!(error instanceof RulesError)) throw error;
      process.stderr.write(`INVALID: ${error.message}\n`);
      process.exit(1);
    }
    return;
  }
  if (options.command === 'test') {
    const { ok } = await runTests(options);
    process.exitCode = ok ? 0 : 1;
    return;
  }
  if (options.command === 'merge-defaults') {
    try {
      process.exit(cmdMergeDefaults(options, (text) => process.stdout.write(text)));
    } catch (error) {
      if (!(error instanceof RulesError)) throw error;
      process.stderr.write(`merge-defaults: ${error.message}\n`);
      process.exit(1);
    }
  }
  process.stderr.write('Usage: rules.js check|test [--rules <file>] [--cases <file>]\n       rules.js merge-defaults [--rules <project>/.leashr/rules.json] [--dry-run | --write]\n');
  process.exit(1);
}

if (require.main === module) main();

module.exports = { runTests, caseInput, ruleHash, compareWithDefaults, mergeDefaults, toOverlay, cmdMergeDefaults, BUNDLED_RULES, BUNDLED_CASES, BUNDLED_HISTORY };
