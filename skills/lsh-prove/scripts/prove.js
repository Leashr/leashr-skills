#!/usr/bin/env node
'use strict';
// Replays the Verify: command of each acceptance criterion of a PRD and reports CA -> pass / fail / unproved / denied.
//   node prove.js run <prd> [--phase P1] [--only CA-01,CA-02] [--cwd <project>] [--timeout-ms 300000] [--allow-draft]
//                     [--out <results.json>] [--json]
//   node prove.js table <results.json>
// Never edits code. When the project has Leashr's rules installed (.leashr/bin/evaluate.js), every command goes through
// them first, exactly like an agent's Bash call: a denied command is not run, a command the rules ask about is left unproved.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const events = require('./events.js');

const PRD_SCRIPT = path.join(__dirname, '..', '..', 'lsh-prd', 'scripts', 'prd.js');
const DEFAULT_TIMEOUT_MS = 300000;
const TAIL_LINES = 6;
const TAIL_CHARS = 500;
// A test runner that exits 0 after running no test (a name filter that matches nothing) proves nothing:
// node --test ("ℹ tests 0", TAP "# tests 0"), Vitest/Jest ("Tests: 0 total", "No test files found").
const NO_TESTS = /^\s*(?:ℹ|#)\s*tests 0\s*$|^\s*Tests:\s+0 total|No test files found|no tests ran/im;

function loadPrdModule() {
  if (!fs.existsSync(PRD_SCRIPT)) throw new Error('lsh-prove needs the lsh-prd skill next to it (same plugin): lsh-prd/scripts/prd.js not found');
  return require(PRD_SCRIPT);
}

function tail(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd()).filter(Boolean);
  return events.redact(lines.slice(-TAIL_LINES).join('\n'), TAIL_CHARS);
}

// Asks the project's Leashr rules about a command. null when no rules are installed.
function governance(cwd, command) {
  const hook = path.join(cwd, '.leashr', 'bin', 'evaluate.js');
  if (!fs.existsSync(hook)) return null;
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
  const r = spawnSync(process.execPath, [hook], { cwd, input, encoding: 'utf8', timeout: 10000, env: { ...process.env, CLAUDE_PROJECT_DIR: cwd } });
  if (r.status === 2) return { decision: 'deny', reason: (r.stderr || '').trim() || 'denied by the project rules' };
  if (r.status !== 0 || r.error) return { decision: 'deny', reason: `rules hook failed (exit ${r.status}), failing closed` };
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { out = null; }
  const decision = out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision;
  if (decision === 'ask') return { decision: 'ask', reason: out.hookSpecificOutput.permissionDecisionReason || 'the project rules ask for approval' };
  return { decision: 'allow', reason: null };
}

function runCommand(command, cwd, timeoutMs) {
  const started = Date.now();
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const ms = Date.now() - started;
  const all = `${r.stdout}\n${r.stderr}`;
  if (r.error && r.error.code === 'ETIMEDOUT') return { exit: null, ms, timedOut: true, noTests: false, output: tail(all) };
  return { exit: r.status, ms, timedOut: false, noTests: NO_TESTS.test(all), output: tail(all) };
}

function prove(prdFile, { phase = null, only = null, cwd = process.cwd(), timeoutMs = DEFAULT_TIMEOUT_MS, allowDraft = false } = {}) {
  const prdModule = loadPrdModule();
  const text = fs.readFileSync(prdFile, 'utf8');
  const linted = prdModule.lint(text);
  if (linted.errors.length) throw Object.assign(new Error(`the PRD does not lint (${linted.errors[0]}); run lsh-prd first`), { code: 2 });
  if (linted.status !== 'approved' && !allowDraft) throw Object.assign(new Error('the PRD is not approved: its commands have not been read by the user (pass --allow-draft to run them anyway)'), { code: 2 });
  let criteria = linted.prd.criteria.filter((c) => !c.retired);
  if (phase) criteria = criteria.filter((c) => c.phase === phase);
  if (only) criteria = criteria.filter((c) => only.includes(c.id));
  if (!criteria.length) throw Object.assign(new Error('no criterion matches'), { code: 2 });
  const cache = new Map();
  const results = [];
  for (const ca of criteria) {
    const base = { id: ca.id, phase: ca.phase, command: ca.manual ? null : ca.verify };
    if (ca.manual) {
      results.push({ ...base, status: 'unproved', reason: `manual check: ${ca.verify.replace(/^manual\W*/i, '')}`, exit: null, ms: 0, output: '' });
      continue;
    }
    let run = cache.get(ca.verify);
    if (!run) {
      const gate = governance(cwd, ca.verify);
      if (gate && gate.decision === 'deny') run = { status: 'denied', reason: events.redact(gate.reason), exit: null, ms: 0, output: '' };
      else if (gate && gate.decision === 'ask') run = { status: 'unproved', reason: `not run, the project rules ask for approval: ${events.redact(gate.reason)}`, exit: null, ms: 0, output: '' };
      else {
        const r = runCommand(ca.verify, cwd, timeoutMs);
        const empty = r.exit === 0 && r.noTests;
        run = { status: r.exit === 0 && !empty ? 'pass' : 'fail', reason: r.timedOut ? `timed out after ${timeoutMs} ms` : empty ? 'exit 0 but no test ran: the filter matches nothing' : null, exit: r.exit, ms: r.ms, output: r.output };
      }
      cache.set(ca.verify, run);
    } else run = { ...run, shared: true };
    results.push({ ...base, ...run });
  }
  const summary = { pass: 0, fail: 0, unproved: 0, denied: 0 };
  for (const r of results) summary[r.status]++;
  return {
    version: 1,
    prd: path.relative(cwd, path.resolve(prdFile)).replace(/\\/g, '/'),
    prd_status: linted.status,
    prd_sha256: prdModule.sha256(text),
    title: linted.prd.title,
    ran_at: new Date().toISOString(),
    scope: phase || (only ? only.join(',') : 'all'),
    results,
    summary,
  };
}

const LABEL = { pass: 'pass', fail: 'FAIL', unproved: 'unproved', denied: 'denied' };
const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' / ');

function table(report) {
  const rows = report.results.map((r) => {
    const evidence = r.status === 'pass' || r.status === 'fail'
      ? `exit ${r.exit === null ? 'none' : r.exit}, ${(r.ms / 1000).toFixed(1)} s${r.shared ? ' (same run as above)' : ''}${r.reason ? `, ${r.reason}` : ''}${r.status === 'fail' && r.output ? `: ${r.output.split('\n').slice(-2).join(' / ')}` : ''}`
      : r.reason;
    return `| ${r.id} | ${r.phase || '-'} | ${LABEL[r.status]} | ${r.command ? `\`${cell(r.command)}\`` : '-'} | ${cell(evidence)} |`;
  });
  const s = report.summary;
  return [
    `Proof of ${report.prd} (sha256 ${report.prd_sha256.slice(0, 12)}, ${report.prd_status}), ${report.ran_at.slice(0, 16).replace('T', ' ')} UTC: ${s.pass} pass, ${s.fail} fail, ${s.unproved} unproved, ${s.denied} denied.`,
    '',
    '| CA | Phase | Status | Command | Evidence |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

function exitCode(summary) {
  if (summary.fail || summary.denied) return 1;
  return summary.unproved ? 3 : 0;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--allow-draft') out[a.slice(2)] = true;
    else if (a.startsWith('--')) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

const USAGE = 'Usage: prove.js run <prd> [--phase P1] [--only CA-01,CA-02] [--cwd dir] [--timeout-ms n] [--allow-draft] [--out file] [--json] | table <results.json>';

function main(argv, out = process.stdout) {
  const args = parseArgs(argv);
  const [command, target] = args._;
  if (command === 'table' && target) {
    out.write(table(JSON.parse(fs.readFileSync(target, 'utf8'))));
    return 0;
  }
  if (command !== 'run' || !target) throw Object.assign(new Error(USAGE), { code: 2 });
  const cwd = path.resolve(args.cwd || process.cwd());
  const timeoutMs = args['timeout-ms'] ? Number(args['timeout-ms']) : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw Object.assign(new Error('--timeout-ms must be a positive integer'), { code: 2 });
  const only = args.only ? args.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const report = prove(path.resolve(cwd, target), { phase: args.phase || null, only, cwd, timeoutMs, allowDraft: Boolean(args['allow-draft']) });
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(cwd, args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(cwd, args.out), `${JSON.stringify(report, null, 2)}\n`);
  }
  try {
    events.appendEvent(events.eventsFile(cwd), { mission: events.resolveMission(cwd, process.env).mission, type: 'prove.result', source: 'lsh-prove', prd: report.prd, prd_sha256: report.prd_sha256, scope: report.scope, ...report.summary });
  } catch { /* the journal is optional: the report is the proof */ }
  out.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : table(report));
  return exitCode(report.summary);
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { prove, table, exitCode, governance, main };
