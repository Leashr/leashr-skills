'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { analyze, DEFAULTS, loadThresholds, LearnError, patternFor } = require('../scripts/learn.js');
const { FIELDS, readProjectEvents } = require('../scripts/events.js');
const { compileRules, decide } = require('../../lsh-rules/scripts/evaluate.js');

const LEARN = path.join(__dirname, '..', 'scripts', 'learn.js');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-learn-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.mission'));
  fs.mkdirSync(path.join(dir, '.leashr'));
  return dir;
}

// Shape observed from Claude Code 2.1.310 (PostToolUseFailure on a Bash command that exits 3).
function failurePayload(command, extra = {}) {
  return {
    session_id: 'sess-1', cwd: 'x', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash',
    tool_input: { command, description: 'run' }, tool_use_id: `toolu_${Math.random().toString(36).slice(2)}`,
    error: 'Exit code 3', is_interrupt: false, duration_ms: 142, ...extra,
  };
}

function record(dir, payload) {
  return spawnSync(process.execPath, [LEARN, 'record', '--dir', dir], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8' });
}

const iso = (minutes) => new Date(Date.parse('2026-11-21T10:00:00Z') + minutes * 60000).toISOString();
const failed = (target, minutes, extra = {}) => ({ ts: iso(minutes), type: 'tool.failed', source: 'lsh-learn', tool: 'Bash', target, session: 's1', error: 'Exit code 1', exit_code: 1, interrupted: false, ...extra });

test('record writes one tool.failed event from the real hook input, masking secrets', () => {
  const dir = project();
  const result = record(dir, failurePayload('API_TOKEN=sk-FAKEFAKEFAKEFAKE npm run deploy', { error: 'Exit code 3\nAuthorization: Bearer abcdefFAKEFAKE' }));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  const raw = JSON.stringify(readProjectEvents(dir).events);
  assert.ok(raw.length > 2 && !raw.includes('FAKEFAKE'), raw);
  const [event] = readProjectEvents(dir).events;
  for (const field of FIELDS) assert.ok(field in event, field);
  assert.equal(event.type, 'tool.failed');
  assert.equal(event.exit_code, 3);
  assert.equal(event.tool, 'Bash');
  assert.equal(event.session, 'sess-1');
  assert.ok(event.tool_use_id.startsWith('toolu_'));
});

test('a Windows path is recorded like lsh-rules sees it, so the proposed path rule matches the real call', () => {
  const dir = project();
  const payload = (id) => ({ session_id: 's1', tool_name: 'Read', tool_input: { file_path: 'C:\\proj\\src\\gone.js' }, tool_use_id: id, error: 'File does not exist.' });
  for (const id of ['t1', 't2', 't3']) record(dir, payload(id));
  const { events } = readProjectEvents(dir);
  assert.equal(events[0].target, 'C:/proj/src/gone.js');
  const [loop] = analyze(events, { ...DEFAULTS }).failure_loops;
  const compiled = compileRules({ version: 1, rules: [loop.proposal.rule] });
  assert.equal(decide(compiled, 'Read', { file_path: 'C:\\proj\\src\\gone.js' }).decision, 'ask');
});

test('record never blocks: bad input exits 0 and writes nothing', () => {
  const dir = project();
  for (const input of ['not json', '{}', '']) assert.equal(record(dir, input).status, 0);
  assert.equal(readProjectEvents(dir).events.length, 0);
});

test('a loop needs min_failures of the same call inside the window', () => {
  const t = { ...DEFAULTS };
  assert.equal(analyze([failed('npm test', 0), failed('npm test', 1)], t).failure_loops.length, 0);
  const loops = analyze([failed('npm test', 0), failed('npm  test', 1), failed(' npm test', 2), failed('npm run lint', 3)], t).failure_loops;
  assert.equal(loops.length, 1);
  assert.equal(loops[0].count, 3);
  assert.equal(loops[0].target, 'npm test');
  assert.equal(analyze([failed('npm test', 0), failed('npm test', 40), failed('npm test', 80)], t).failure_loops.length, 0, 'spread over 80 min with a 30 min window');
  assert.equal(analyze([failed('npm test', 0), failed('npm test', 40), failed('npm test', 80)], { ...t, window_minutes: 90 }).failure_loops.length, 1);
});

test('scope: per session by default, across sessions on request; interrupts are ignored', () => {
  const spread = [failed('make', 0, { session: 'a' }), failed('make', 1, { session: 'b' }), failed('make', 2, { session: 'c' })];
  assert.equal(analyze(spread, { ...DEFAULTS }).failure_loops.length, 0);
  assert.equal(analyze(spread, { ...DEFAULTS, scope: 'all' }).failure_loops[0].sessions.length, 3);
  const interrupted = [failed('make', 0), failed('make', 1), failed('make', 2, { interrupted: true })];
  assert.equal(analyze(interrupted, { ...DEFAULTS }).failure_loops.length, 0);
});

test('the proposed rule is valid for lsh-rules and matches the looping command only', () => {
  const [loop] = analyze([failed('npm run build -- --prod', 0), failed('npm run build -- --prod', 1), failed('npm run build -- --prod', 2)], { ...DEFAULTS }).failure_loops;
  const { rule } = loop.proposal;
  assert.equal(rule.decision, 'ask');
  assert.equal(rule.id, 'ask-loop-npm-run-build-prod');
  const compiled = compileRules({ version: 1, rules: [rule] });
  assert.equal(decide(compiled, 'Bash', { command: 'npm run build -- --prod' }).decision, 'ask');
  assert.equal(decide(compiled, 'Bash', { command: 'npm  run build -- --prod ' }).decision, 'ask');
  assert.equal(decide(compiled, 'Bash', { command: 'npm run build' }).decision, 'defer');
  assert.equal(loop.proposal.matches_observed_target, true);
});

test('a masked secret becomes a wildcard so the rule still matches the real command', () => {
  const pattern = patternFor('curl -H "Authorization: Bearer [REDACTED]" https://x.test');
  assert.ok(new RegExp(pattern).test('curl -H "Authorization: Bearer abc.def" https://x.test'));
});

test('file tools get a path rule; other tools get no rule but still a fix hint', () => {
  const read = (minutes) => failed('src/missing.js', minutes, { tool: 'Read' });
  const [loop] = analyze([read(0), read(1), read(2)], { ...DEFAULTS, decision: 'deny' }).failure_loops;
  assert.equal(loop.proposal.rule.path, '^\\s*src/missing\\.js\\s*$');
  assert.equal(loop.proposal.rule.decision, 'deny');
  const web = (minutes) => failed('', minutes, { tool: 'WebFetch' });
  assert.equal(analyze([web(0), web(1), web(2)], { ...DEFAULTS }).failure_loops[0].proposal, null);
});

test('retried refusals become an instruction, not a rule', () => {
  const denied = (minutes) => ({ ts: iso(minutes), type: 'guard.denied', decided_by: 'rule', rule: 'deny-git-force-push', reason: 'Force push rewrites shared history.', tool: 'Bash', target: 'git push --force', session: 's1' });
  const result = analyze([denied(0), denied(1), denied(2)], { ...DEFAULTS });
  assert.equal(result.denial_loops.length, 1);
  assert.match(result.denial_loops[0].instruction, /deny-git-force-push/);
  assert.equal(analyze([denied(0), denied(1), denied(2)], { ...DEFAULTS, include_denials: false }).denial_loops.length, 0);
});

test('thresholds come from .leashr/learn.json, flags override, typos are errors', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, '.leashr', 'learn.json'), JSON.stringify({ version: 1, min_failures: 4 }));
  assert.equal(loadThresholds(dir, {}).thresholds.min_failures, 4);
  assert.equal(loadThresholds(dir, { min_failures: 2 }).thresholds.min_failures, 2);
  fs.writeFileSync(path.join(dir, '.leashr', 'learn.json'), JSON.stringify({ version: 1, min_failure: 4 }));
  assert.throws(() => loadThresholds(dir, {}), LearnError);
  assert.throws(() => loadThresholds(project(), { min_failures: 1 }), LearnError);
});

test('analyze only reads: rules and the journal are left untouched', () => {
  const dir = project();
  const rules = '{"version":1,"rules":[]}';
  fs.writeFileSync(path.join(dir, '.leashr', 'rules.json'), rules);
  for (let i = 0; i < 3; i += 1) record(dir, failurePayload('npm test'));
  const journal = JSON.stringify(readProjectEvents(dir).events);
  const result = spawnSync(process.execPath, [LEARN, 'analyze', '--dir', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LOOP 1 {2}Bash {2}"npm test"/);
  assert.match(result.stdout, /Nothing is applied/);
  assert.match(result.stdout, /"id":"ask-loop-npm-test"/);
  assert.equal(fs.readFileSync(path.join(dir, '.leashr', 'rules.json'), 'utf8'), rules);
  assert.equal(JSON.stringify(readProjectEvents(dir).events), journal);
  const json = JSON.parse(spawnSync(process.execPath, [LEARN, 'analyze', '--dir', dir, '--json'], { encoding: 'utf8' }).stdout);
  assert.equal(json.failure_loops[0].count, 3);
});

test('the shared events.js is identical to the lsh-mission copy', () => {
  const read = (skill) => fs.readFileSync(path.join(__dirname, '..', '..', skill, 'scripts', 'events.js'), 'utf8');
  assert.equal(read('lsh-learn'), read('lsh-mission'));
});

test('--with-fixes: the first successful non read-only command after the loop is proposed as an instruction, never applied', () => {
  const dir = project();
  const transcripts = path.join(dir, 'transcripts');
  fs.mkdirSync(transcripts);
  const session = 'sess-fix-1';
  const ts = (s) => new Date(Date.UTC(2026, 10, 26, 10, 0, s)).toISOString();
  const day = path.join(dir, '.mission', 'events');
  fs.mkdirSync(day);
  const failed = (s) => ({ ts: ts(s), mission: null, type: 'tool.failed', session, tool: 'Bash', target: 'npm run typecheck', error: 'Exit code 2', exit_code: 2, interrupted: false });
  fs.writeFileSync(path.join(day, '2026-11-26.jsonl'), `${[failed(1), failed(2), failed(3)].map((e) => JSON.stringify(e)).join('\n')}\n`);
  let n = 0;
  const call = (command, isError) => {
    n += 1;
    return [
      { type: 'assistant', uuid: `a${n}`, sessionId: session, timestamp: ts(n), message: { content: [{ type: 'tool_use', id: `t${n}`, name: 'Bash', input: { command } }] } },
      { type: 'user', uuid: `u${n}`, sessionId: session, timestamp: ts(n), message: { content: [{ type: 'tool_result', tool_use_id: `t${n}`, is_error: isError, content: isError ? 'Exit code 2' : 'ok' }] } },
    ];
  };
  const lines = [...call('npm run typecheck', true), ...call('npm run typecheck', true), ...call('npm run typecheck', true), ...call('cat tsconfig.json', false), ...call('npx tsc -p tsconfig.app.json --noEmit', false)];
  fs.writeFileSync(path.join(transcripts, `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'));
  const before = fs.readdirSync(path.join(dir, '.leashr'));
  const run = (...args) => spawnSync(process.execPath, [LEARN, 'analyze', '--dir', dir, ...args], { encoding: 'utf8' });
  const r = run('--with-fixes', '--transcripts', transcripts);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Candidate fix from the transcript \(a5\)/);
  assert.match(r.stdout, /`npm run typecheck` fails here \(exit 2\); in session sess-fix, `npx tsc -p tsconfig\.app\.json --noEmit` succeeded right after/);
  assert.equal(JSON.parse(run('--with-fixes', '--transcripts', transcripts, '--json').stdout).failure_loops[0].fix.command, 'npx tsc -p tsconfig.app.json --noEmit');
  assert.deepEqual(fs.readdirSync(path.join(dir, '.leashr')), before, 'nothing written');
  assert.doesNotMatch(run().stdout, /Candidate fix/, 'off by default');
  fs.writeFileSync(path.join(transcripts, `${session}.jsonl`), call('npm run typecheck', true).map((l) => JSON.stringify(l)).join('\n'));
  assert.match(run('--with-fixes', '--transcripts', transcripts).stdout, /No successful command after the loop/);
});
