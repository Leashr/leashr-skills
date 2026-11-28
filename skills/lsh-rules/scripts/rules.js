#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { loadRules, compileRules, RulesError } = require('./evaluate.js');

const EVALUATE = path.join(__dirname, 'evaluate.js');
const BUNDLED_RULES = path.join(__dirname, 'default-rules.json');
const BUNDLED_HISTORY = path.join(__dirname, 'default-rules-history.json');
const BUNDLED_CASES = path.join(__dirname, 'cases.json');
const TIMEOUT_CASE_MS = 500;

function defaultRulesFile(cwd) {
  const project = path.join(cwd, '.leashr', 'rules.json');
  return fs.existsSync(project) ? project : BUNDLED_RULES;
}

function caseInput(testCase) {
  if (testCase.raw !== undefined) return testCase.raw;
  const toolInput = testCase.input !== undefined ? testCase.input : testCase.command !== undefined ? { command: testCase.command } : { file_path: testCase.path };
  // agent: run the case as a sub-agent, the way Claude Code reports one (agent_id and agent_type in the input).
  const agent = testCase.agent ? { agent_id: 'lsh-rules-test-agent', agent_type: testCase.agent } : {};
  return JSON.stringify({
    session_id: 'lsh-rules-test',
    hook_event_name: 'PreToolUse',
    tool_name: testCase.tool,
    tool_input: toolInput,
    ...agent,
  });
}

// The cases run in a throwaway project with no mission in the environment: in a real project the first case would bind the
// session 'lsh-rules-test' to the active mission, adding a mission.session event to the journal (321 events for 320 decisions)
// and a session file to the project.
function runCase(testCase, rulesFile, eventsFile) {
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
    child.stdin.end(caseInput(testCase));
  });
}

async function runTests({ rulesFile, casesFile, write = (text) => process.stdout.write(text) }) {
  const cases = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-rules-test-'));
  const eventsFile = path.join(tmp, 'events.jsonl');
  const rows = [];
  for (const testCase of cases) {
    const outcome = await runCase(testCase, rulesFile, eventsFile);
    rows.push({ testCase, outcome, pass: testCase.expect.includes(outcome.decision) });
  }
  const audit = fs.existsSync(eventsFile)
    ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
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
  write(`Written (${changes} rule(s) added or updated); previous file kept as ${path.basename(file)}.user-backup. Now run: rules.js test --rules ${file}\n`);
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
    process.exit(ok ? 0 : 1);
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

module.exports = { runTests, caseInput, ruleHash, compareWithDefaults, mergeDefaults, cmdMergeDefaults, BUNDLED_RULES, BUNDLED_CASES, BUNDLED_HISTORY };
