'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { validateConfig, computeLedger, updateState, CapError, capPaths } = require('../scripts/cap.js');
const { FIELDS, localDay, toNano, readProjectEvents, dayFile, eventsFile } = require('../scripts/events.js');
const { run: costReport } = require('../../lsh-cost/scripts/report.js');

const CAP = path.join(__dirname, '..', 'scripts', 'cap.js');
const NOW = Date.parse('2026-11-21T10:00:00Z');
const TODAY_TS = new Date(NOW - 60 * 1000).toISOString();
const YESTERDAY_TS = new Date(NOW - 36 * 3600 * 1000).toISOString();

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function project({ cap, kill, mission } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-cap-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.mission'), { recursive: true });
  if (cap !== undefined) fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), typeof cap === 'string' ? cap : JSON.stringify({ version: 1, ...cap }));
  if (kill !== undefined) fs.writeFileSync(path.join(dir, '.leashr', 'kill.json'), JSON.stringify(kill));
  if (mission) fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission, started_at: TODAY_TS }));
  return dir;
}

function addEvents(dir, events) {
  fs.appendFileSync(path.join(dir, '.mission', 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

const request = (session, requestId, cost, extra = {}) => ({ ts: TODAY_TS, mission: null, type: 'cost.request', cost_usd_est: cost, source: 'otel', session, request_id: requestId, agent: 'main', ...extra });
const link = (session, mission) => ({ ts: TODAY_TS, mission, type: 'mission.session', source: 'lsh-mission', session });

function heartbeat(dir, ageMs = 1000) {
  fs.writeFileSync(capPaths(dir).heartbeat, JSON.stringify({ pid: 1, updated_at: NOW - ageMs }));
}

function sessionState(dir, session, { totalUsd, mission, ageMs = 1000, day = localDay(new Date(NOW)) }) {
  const nano = toNano(totalUsd);
  fs.writeFileSync(path.join(capPaths(dir).sessions, `${session}.json`), JSON.stringify({
    session, mission, total_nano: nano, by_day_nano: { [day]: nano }, by_mission_nano: { [mission || '(none)']: nano }, updated_at: NOW - ageMs,
  }));
}

function hook(dir, verb, input, { now = NOW, env = {}, args = [] } = {}) {
  return spawnSync(process.execPath, [CAP, verb, '--dir', dir, '--now', String(now), ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
  });
}

const tool = (session, extra = {}) => ({ session_id: session, tool_name: 'Read', tool_input: { file_path: 'src/a.js' }, tool_use_id: 'toolu_1', ...extra });

// A cap reached on a main-session tool call: refused and the session stopped (B6), with the reason also on stderr.
function assertStopped(result) {
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.continue, false);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.stopReason, /Leashr stopped the session/);
  return result;
}

function capEvents(dir) {
  return readProjectEvents(dir).events.filter((e) => e.source === 'lsh-cap');
}

function journalText(dir) {
  return JSON.stringify(readProjectEvents(dir).events);
}

function addDayEvents(dir, events) {
  for (const event of events) {
    const file = dayFile(dir, localDay(event.ts));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(event) + '\n');
  }
}

test('config validation: unknown keys and bad amounts are errors', () => {
  assert.deepEqual(validateConfig({ version: 1, mission_usd: 2 }).day_usd, null);
  for (const bad of [
    { version: 2 },
    { version: 1, mision_usd: 1 },
    { version: 1, mission_usd: 0 },
    { version: 1, day_usd: -1 },
    { version: 1, day_usd: '5' },
    { version: 1, warn_ratio: 1.5 },
    { version: 1, otel_wait_ms: 9000 },
  ]) assert.throws(() => validateConfig(bad), CapError, JSON.stringify(bad));
});

test('no cap configured: the hook defers silently and audits cap.deferred', () => {
  const dir = project();
  const result = hook(dir, 'guard', tool('s1'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  const [event] = capEvents(dir);
  assert.equal(event.type, 'cap.deferred');
  assert.equal(event.rule, 'no_cap');
  assert.equal(event.tool_use_id, 'toolu_1');
  for (const field of FIELDS) assert.ok(field in event, field);
  assert.equal(event.cost_usd_est, null, 'decision events never carry cost');
});

test('kill switch blocks tool calls and prompts, with or without caps', () => {
  const dir = project({ kill: { on: true, reason: 'runaway loop' } });
  const guard = hook(dir, 'guard', tool('s1'));
  assert.equal(guard.status, 2);
  assert.match(guard.stderr, /kill switch is on \(runaway loop\)/);
  const prompt = hook(dir, 'prompt', { session_id: 's1', prompt: 'hello' });
  assert.equal(prompt.status, 2);
  const events = capEvents(dir);
  assert.deepEqual(events.map((e) => [e.type, e.rule, e.hook]), [['cap.denied', 'kill_switch', 'PreToolUse'], ['cap.denied', 'kill_switch', 'UserPromptSubmit']]);
  assert.equal(events[1].target, null, 'prompt text is never written');
  assert.ok(!JSON.stringify(events).includes('hello'));
});

test('kill and resume commands write the switch and audit it', () => {
  const dir = project();
  assert.equal(spawnSync(process.execPath, [CAP, 'kill', '--dir', dir, '--reason', 'stop now'], { encoding: 'utf8' }).status, 0);
  assert.equal(hook(dir, 'guard', tool('s1')).status, 2);
  assert.equal(spawnSync(process.execPath, [CAP, 'resume', '--dir', dir], { encoding: 'utf8' }).status, 0);
  assert.equal(hook(dir, 'guard', tool('s1')).status, 0);
  const types = capEvents(dir).map((e) => e.type);
  assert.deepEqual(types, ['cap.kill_on', 'cap.denied', 'cap.kill_off', 'cap.deferred']);
});

test('mission cap: spend of every session of the mission adds up (a /clear does not reset it)', () => {
  const dir = project({ cap: { mission_usd: 0.01 }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s-old', 'alpha'), request('s-old', 'r1', 0.006), link('s-new', 'alpha'), request('s-new', 'r2', 0.003), request('s-other', 'r3', 0.5, { mission: 'beta' })]);
  const under = hook(dir, 'guard', tool('s-new'));
  assert.equal(under.status, 0, under.stderr);
  addEvents(dir, [request('s-new', 'r4', 0.0015)]);
  const over = hook(dir, 'guard', tool('s-new'));
  assertStopped(over);
  assert.match(over.stderr, /mission alpha has spent \$0\.0105 of its \$0\.0100 cap/);
  assert.match(over.stderr, /before it ran/);
  const last = capEvents(dir).at(-1);
  assert.equal(last.type, 'cap.reached');
  assert.equal(last.rule, 'cap-mission');
  assert.equal(last.mission_spent_usd, 0.0105);
});

test('the cap counts exactly what lsh-cost reports for the mission (same signal, no gap)', () => {
  const dir = project({ cap: { mission_usd: 1 }, mission: 'alpha' });
  addEvents(dir, [
    link('s1', 'alpha'), request('s1', 'r1', 0.001234567), request('s1', 'r1', 0.001234567),
    request('s1', 'r2', 0.002, { agent: 'general-purpose', agent_id: 'a1' }),
    request('s2', 'r3', 0.0031, { mission: 'alpha' }), request('s3', 'r4', 0.9, { mission: 'beta' }),
  ]);
  const { events } = require('../scripts/events.js').readEvents(path.join(dir, '.mission', 'events.jsonl'));
  const ledger = computeLedger(dir, { mission: 'alpha', day: localDay(new Date(NOW)), events });
  const report = costReport({ events: path.join(dir, '.mission', 'events.jsonl'), mission: 'alpha', session: null, transcript: null, expect: null });
  assert.equal(ledger.missionNano, report.total.cost_nano);
  assert.equal(ledger.missionNano, toNano(0.001234567) + toNano(0.002) + toNano(0.0031));
});

test('day cap counts today only, across missions and sessions', () => {
  const dir = project({ cap: { day_usd: 0.01 } });
  heartbeat(dir);
  addEvents(dir, [request('s1', 'r0', 5, { ts: YESTERDAY_TS }), request('s1', 'r1', 0.004, { mission: 'a' }), request('s2', 'r2', 0.004, { mission: 'b' })]);
  assert.equal(hook(dir, 'guard', tool('s2')).status, 0);
  addEvents(dir, [request('s3', 'r3', 0.003)]);
  const result = hook(dir, 'guard', tool('s2'));
  assertStopped(result);
  assert.match(result.stderr, /day \d{4}-\d{2}-\d{2} has spent \$0\.0110 of its \$0\.0100 cap/);
  assert.equal(capEvents(dir).at(-1).rule, 'cap-day');
});

test('subagent spend is counted and the subagent call is audited with its agent_id', () => {
  const dir = project({ cap: { mission_usd: 0.005 }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r1', 0.003), request('s1', 'r2', 0.0025, { agent: 'general-purpose', agent_id: 'agent123' })]);
  const result = hook(dir, 'guard', tool('s1', { agent_id: 'agent123' }));
  assert.equal(result.status, 2);
  const last = capEvents(dir).at(-1);
  assert.equal(last.agent_id, 'agent123');
  assert.equal(last.type, 'cap.reached');
});

test('statusline state alone keeps the cap live; a stale state fails closed', () => {
  const dir = project({ cap: { mission_usd: 1 }, mission: 'alpha' });
  sessionState(dir, 's1', { totalUsd: 0.01, mission: 'alpha', ageMs: 2000 });
  assert.equal(hook(dir, 'guard', tool('s1')).status, 0);
  sessionState(dir, 's1', { totalUsd: 0.01, mission: 'alpha', ageMs: 16000 });
  const stale = hook(dir, 'guard', tool('s1'));
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /16 s old \(limit 15 s\)/);
  assert.equal(capEvents(dir).at(-1).rule, 'state_stale');
});

test('no signal at all fails closed; a dead collector is reported as stale', () => {
  const dir = project({ cap: { day_usd: 1 } });
  const none = hook(dir, 'guard', tool('s1'));
  assert.equal(none.status, 2);
  assert.equal(capEvents(dir).at(-1).rule, 'signal_missing');
  heartbeat(dir, 60000);
  addEvents(dir, [request('s1', 'r1', 0.001)]);
  const dead = hook(dir, 'guard', tool('s1'));
  assert.equal(dead.status, 2);
  assert.match(dead.stderr, /collector heartbeat is 60 s old/);
});

test('collector up but no cost yet for the session: waits, then fails closed', () => {
  const dir = project({ cap: { day_usd: 1, otel_wait_ms: 400 } });
  heartbeat(dir);
  const started = Date.now();
  const result = hook(dir, 'guard', tool('s1'));
  assert.equal(result.status, 2);
  assert.ok(Date.now() - started >= 400);
  assert.match(result.stderr, /no OpenTelemetry cost arrived for this session/);
});

test('collector up and the first cost arrives during the wait: the call goes through', async () => {
  const dir = project({ cap: { day_usd: 1, otel_wait_ms: 4000 } });
  heartbeat(dir);
  const child = spawn(process.execPath, [CAP, 'guard', '--dir', dir, '--now', String(NOW)], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(JSON.stringify(tool('s1')));
  setTimeout(() => addEvents(dir, [request('s1', 'r1', 0.001)]), 600);
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  assert.equal(capEvents(dir).at(-1).type, 'cap.deferred');
});

test('the larger of the two signals counts for a session', () => {
  const dir = project({ cap: { mission_usd: 0.02 }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r1', 0.01)]);
  sessionState(dir, 's1', { totalUsd: 0.025, mission: 'alpha' });
  const result = hook(dir, 'guard', tool('s1'));
  assertStopped(result);
  assert.match(result.stderr, /\$0\.0250 of its \$0\.0200/);
});

test('warning threshold: the call goes through with a systemMessage and cap.warned', () => {
  const dir = project({ cap: { mission_usd: 0.01, warn_ratio: 0.8 }, mission: 'alpha' });
  sessionState(dir, 's1', { totalUsd: 0.0085, mission: 'alpha' });
  const result = hook(dir, 'guard', tool('s1'));
  assert.equal(result.status, 0);
  assert.match(JSON.parse(result.stdout).systemMessage, /85%/);
  assert.equal(capEvents(dir).at(-1).type, 'cap.warned');
});

test('prompt hook blocks before any spend once the cap is reached, and needs no live signal', () => {
  const dir = project({ cap: { mission_usd: 0.01 }, mission: 'alpha' });
  addEvents(dir, [link('s0', 'alpha'), request('s0', 'r1', 0.002)]);
  assert.equal(hook(dir, 'prompt', { session_id: 'fresh', prompt: 'go' }).status, 0);
  addEvents(dir, [request('s0', 'r2', 0.009)]);
  const blocked = hook(dir, 'prompt', { session_id: 'fresh', prompt: 'go' });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /Prompt blocked before any spend/);
});

for (const [label, setup, input, rule] of [
  ['invalid cap file', (dir) => fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), '{ broken'), tool('s1'), 'config_error'],
  ['unknown cap key', (dir) => fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), '{"version":1,"day_usd":1,"dayusd":2}'), tool('s1'), 'config_error'],
  ['invalid kill file', (dir) => fs.writeFileSync(path.join(dir, '.leashr', 'kill.json'), '{"on":"yes"}'), tool('s1'), 'config_error'],
  ['no session id', () => {}, { tool_name: 'Read' }, 'invalid_input'],
  ['path-like session id', () => {}, tool('../../x'), 'invalid_input'],
  ['not JSON', () => {}, 'nope', 'invalid_input'],
  ['unreadable session state', (dir) => { heartbeat(dir); fs.writeFileSync(path.join(capPaths(dir).sessions, 'zz.json'), '{'); }, tool('s1'), 'state_unreadable'],
]) {
  test(`fails closed: ${label}`, () => {
    const dir = project({ cap: { day_usd: 1 } });
    setup(dir);
    const result = hook(dir, 'guard', input);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(capEvents(dir).at(-1).decided_by, rule);
  });
}

test('stdin that never closes is denied after the timeout', async () => {
  const dir = project();
  const child = spawn(process.execPath, [CAP, 'guard', '--dir', dir, '--stdin-timeout-ms', '300'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 2);
  assert.equal(capEvents(dir).at(-1).decided_by, 'timeout');
});

test('unwritable audit trail turns a pass into a refusal', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'blocker'), 'x');
  const result = hook(dir, 'guard', tool('s1'), { args: ['--events', path.join(dir, 'blocker', 'events.jsonl')] });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /audit_error/);
});

test('a Windows path is audited with "/" like lsh-rules does', () => {
  const dir = project();
  hook(dir, 'guard', { session_id: 's1', tool_name: 'Read', tool_input: { file_path: 'C:\\proj\\a.js' } });
  assert.equal(capEvents(dir).at(-1).target, 'C:/proj/a.js');
});

test('secrets in the tool input are masked in the audit trail', () => {
  const dir = project();
  hook(dir, 'guard', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'curl -H "Authorization: Bearer sk-FAKEFAKEFAKEFAKE" x' } });
  assert.ok(!journalText(dir).includes('FAKEFAKE'));
});

test('statusline state: deltas per day and mission, /clear starts a new session, rate limits sampled on change', () => {
  const dir = project({ mission: 'alpha' });
  const input = (session, cost, rateLimits) => ({ session_id: session, cost: { total_cost_usd: cost }, model: { id: 'claude-haiku-5-5' }, rate_limits: rateLimits });
  const rl = { five_hour: { used_percentage: 12, resets_at: 1795252200 }, seven_day: { used_percentage: 30, resets_at: 1795608000 } };
  updateState(dir, input('s1', 0, rl), NOW, {});
  updateState(dir, input('s1', 0.004, rl), NOW + 2000, {});
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'beta' }));
  const state = updateState(dir, input('s1', 0.006, { ...rl, five_hour: { used_percentage: 13, resets_at: 1795252200 } }), NOW + 4000, {});
  assert.equal(state.total_nano, 6000000);
  assert.deepEqual(state.by_mission_nano, { alpha: 6000000 }, 'a session keeps the mission it started under, even after current.json changes');
  assert.equal(state.by_day_nano[localDay(new Date(NOW))], 6000000);
  const cleared = updateState(dir, input('s2', 0.0001, rl), NOW + 6000, {});
  assert.equal(cleared.total_nano, 100000);
  assert.deepEqual(cleared.by_mission_nano, { beta: 100000 }, 'a new session follows the current mission');
  const samples = fs.readFileSync(capPaths(dir).quota, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(samples.map((s) => [s.session, s.windows.five_hour.used_percentage]), [['s1', 12], ['s1', 13], ['s2', 12]]);
  assert.throws(() => updateState(dir, { session_id: 's3' }, NOW, {}), CapError, 'no cost, no state: nothing is invented');
});

test('statusline command writes the state, prints the cap line and chains an existing statusline', () => {
  const dir = project({ cap: { mission_usd: 0.05 }, mission: 'alpha' });
  fs.writeFileSync(capPaths(dir).chain, JSON.stringify({ command: `"${process.execPath.replace(/\\/g, '/')}" -e "process.stdout.write('THEIRS')"` }));
  const result = spawnSync(process.execPath, [CAP, 'statusline', '--now', String(NOW)], {
    input: JSON.stringify({ session_id: 's1', cost: { total_cost_usd: 0.01 }, model: { id: 'm' }, workspace: { project_dir: dir } }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^THEIRS\nleashr alpha \$0\.0100\/\$0\.0500 \| session \$0\.0100$/);
  assert.ok(fs.existsSync(path.join(capPaths(dir).sessions, 's1.json')));
});

test('statusline without usable input says the state was not written', () => {
  const dir = project();
  const result = spawnSync(process.execPath, [CAP, 'statusline', '--dir', dir], { input: '{}', encoding: 'utf8' });
  assert.match(result.stdout, /NOT written/);
});

test('set and status: caps written, spend shown, exit 3 once reached', () => {
  const dir = project({ mission: 'alpha' });
  const set = spawnSync(process.execPath, [CAP, 'set', '--dir', dir, '--mission', '0.01', '--day', '2'], { encoding: 'utf8' });
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(capPaths(dir).config, 'utf8')), { version: 1, mission_usd: 0.01, day_usd: 2 });
  assert.equal(spawnSync(process.execPath, [CAP, 'set', '--dir', dir, '--mission', '-1'], { encoding: 'utf8' }).status, 1);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r1', 0.02)]);
  const status = spawnSync(process.execPath, [CAP, 'status', '--dir', dir, '--json', '--now', String(NOW)], { encoding: 'utf8' });
  assert.equal(status.status, 3);
  const report = JSON.parse(status.stdout);
  assert.equal(report.scopes[0].reached, true);
  assert.equal(report.mission_spent_usd, 0.02);
  assert.ok(capEvents(dir).some((e) => e.type === 'cap.set' && e.mission_cap_usd === 0.01));
});

test('the shared events.js is identical to the lsh-mission copy', () => {
  const read = (skill) => fs.readFileSync(path.join(__dirname, '..', '..', skill, 'scripts', 'events.js'), 'utf8');
  assert.equal(read('lsh-cap'), read('lsh-mission'));
});

test('redact masks common secret shapes without over-masking ordinary text', () => {
  const { redact } = require('../scripts/events.js');
  const masked = [
    ['echo sk_live_abcdefghijk', 'sk_live_abcdefghijk'],
    ['stripe charges --api-key sk_test_51Habcdefgh', 'sk_test_51Habcdefgh'],
    ['curl -u admin:hunter2 http://x', 'hunter2'],
    ['curl --user bob:pass123 http://x', 'pass123'],
    ['curl -H "X-Auth-Token: abc123def" http://x', 'abc123def'],
    ["curl -H 'X-Custom-Api-Key: zzz999yyy' http://x", 'zzz999yyy'],
    ['curl -H "Cookie: session=abc123xyz" http://x', 'abc123xyz'],
    ['curl -H "Authorization: Token tok_abc123" http://x', 'tok_abc123'],
    ['aws --secret-access-key wJalrXUtnFEMI', 'wJalrXUtnFEMI'],
    ['OPENAI_KEY=abcd1234 node x.js', 'abcd1234'],
    ['export STRIPE_SECRET=shh123 && run', 'shh123'],
    ['DEPLOY_TOKEN=deadbeef ./deploy', 'deadbeef'],
    ['tool --client-secret s3cr3tvalue', 's3cr3tvalue'],
    ['tool --access-token=tokvalue99', 'tokvalue99'],
  ];
  for (const [input, secret] of masked) {
    const out = redact(input);
    assert.ok(!out.includes(secret), `not masked: ${input} -> ${out}`);
    assert.ok(out.includes('[REDACTED]'), `no marker: ${out}`);
  }
  const untouched = [
    'git push -u origin main',
    'docker run -u 1000:1000 node',
    'curl -H "Content-Type: application/json" http://x',
    'curl -H "X-Forwarded-For: 10.0.0.1" http://x',
    'npm run build --max-tokens 100',
    'echo monkey=banana',
    'ls -la src/keyboard.js',
    'node --test',
    'mkdir -p a/b',
  ];
  for (const input of untouched) assert.equal(redact(input), input);
});

test('kill --reason is redacted in the switch file, the journal and the output', () => {
  const dir = project();
  const result = spawnSync(process.execPath, [CAP, 'kill', '--dir', dir, '--reason', 'leak sk_live_abcdefghijk found'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const everything = result.stdout + fs.readFileSync(path.join(dir, '.leashr', 'kill.json'), 'utf8') + journalText(dir);
  assert.ok(!everything.includes('sk_live_abcdefghijk'));
  assert.ok(everything.includes('[REDACTED]'));
});

function statuslineProcess(dir, session, cost) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CAP, 'statusline', '--now', String(NOW)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify({ session_id: session, cost: { total_cost_usd: cost }, model: { id: 'm' }, workspace: { project_dir: dir } }));
  });
}

test('concurrent statuslines of one session lose or invent no spend', async () => {
  const dir = project({ mission: 'alpha' });
  for (const [cost, expected] of [[0.01, 10000000], [0.03, 30000000]]) {
    const results = await Promise.all(Array.from({ length: 16 }, () => statuslineProcess(dir, 's1', cost)));
    for (const r of results) assert.equal(r.code, 0);
    for (const r of results) assert.doesNotMatch(r.stdout, /NOT written/);
    const state = JSON.parse(fs.readFileSync(path.join(capPaths(dir).sessions, 's1.json'), 'utf8'));
    assert.equal(state.total_nano, expected);
    assert.equal(state.by_day_nano[localDay(new Date(NOW))], expected);
    assert.equal(state.by_mission_nano.alpha, expected);
  }
});

test('a stale state lock is cleaned up, a live one makes the statusline fail closed', () => {
  const dir = project({ mission: 'alpha' });
  const lock = path.join(capPaths(dir).sessions, 's1.json.lock');
  const input = { session_id: 's1', cost: { total_cost_usd: 0.01 } };
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.equal(updateState(dir, input, NOW, {}).total_nano, 10000000);
  assert.ok(!fs.existsSync(lock), 'lock released');
  fs.writeFileSync(lock, '');
  assert.throws(() => updateState(dir, input, NOW, {}), /locked/);
  assert.ok(fs.existsSync(lock), 'a live lock is never stolen');
});

test('updateState waits for a lock held by another process (mutual exclusion)', async () => {
  const dir = project({ mission: 'alpha' });
  const marker = path.join(dir, 'marker');
  const sessionFile = path.join(capPaths(dir).sessions, 's1.json');
  const holder = `
    const fs = require('node:fs');
    const { withStateLock } = require(${JSON.stringify(CAP)});
    withStateLock(${JSON.stringify(sessionFile)}, () => {
      fs.writeFileSync(${JSON.stringify(marker)}, 'in');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
      fs.writeFileSync(${JSON.stringify(marker)}, 'out');
    });
  `;
  const child = spawn(process.execPath, ['-e', holder], { stdio: 'ignore' });
  const closed = new Promise((resolve) => child.on('close', resolve));
  for (let i = 0; i < 300 && !fs.existsSync(marker); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'in', 'holder is inside its critical section');
  updateState(dir, { session_id: 's1', cost: { total_cost_usd: 0.01 } }, NOW, {});
  assert.equal(fs.readFileSync(marker, 'utf8'), 'out', 'updateState only ran after the holder released the lock');
  assert.equal(await closed, 0);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, 'utf8')).total_nano, 10000000);
});

test('quota.jsonl is truncated to its newest samples once it grows past 1 MB', () => {
  const dir = project({ mission: 'alpha' });
  const quota = capPaths(dir).quota;
  const old = JSON.stringify({ ts: 'x', session: 'old', windows: { five_hour: { used_percentage: 1, resets_at: null } }, pad: 'p'.repeat(1000) });
  fs.writeFileSync(quota, `${Array.from({ length: 1200 }, () => old).join('\n')}\n`);
  assert.ok(fs.statSync(quota).size > 1024 * 1024);
  updateState(dir, { session_id: 's1', cost: { total_cost_usd: 0.001 }, rate_limits: { five_hour: { used_percentage: 50, resets_at: 1795252200 } } }, NOW, {});
  const lines = fs.readFileSync(quota, 'utf8').trim().split('\n');
  assert.equal(lines.length, 501);
  assert.equal(JSON.parse(lines[lines.length - 1]).session, 's1');
});

test('B4: stale_seconds above 300 is refused with a message that names the limit and the value', () => {
  assert.equal(validateConfig({ version: 1, stale_seconds: 300 }).stale_seconds, 300);
  assert.throws(() => validateConfig({ version: 1, stale_seconds: 600 }), (error) => error instanceof CapError && /at most 300/.test(error.message) && /got 600/.test(error.message));
  assert.throws(() => validateConfig({ version: 1, stale_seconds: 0 }), /greater than 0/);
  const dir = project({ cap: { day_usd: 1, stale_seconds: 600 } });
  const result = hook(dir, 'guard', tool('s1'));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /stale_seconds.*at most 300.*got 600/);
});

test('B5: writers append to a day file, never to the legacy events.jsonl', () => {
  const dir = project();
  hook(dir, 'guard', tool('s1'));
  assert.ok(fs.existsSync(eventsFile(dir)), 'today file');
  assert.ok(!fs.existsSync(path.join(dir, '.mission', 'events.jsonl')));
  assert.equal(capEvents(dir).length, 1);
});

test('B5: the legacy events.jsonl is split into day files on the first guard, spend kept', () => {
  const dir = project({ cap: { mission_usd: 0.01 }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r0', 0.009, { ts: YESTERDAY_TS }), request('s1', 'r1', 0.002)]);
  const result = hook(dir, 'guard', tool('s1'));
  assertStopped(result);
  assert.match(result.stderr, /mission alpha has spent \$0\.0110/);
  assert.ok(!fs.existsSync(path.join(dir, '.mission', 'events.jsonl')));
  assert.ok(fs.existsSync(path.join(dir, '.mission', 'events.jsonl.migrated')));
  assert.ok(fs.existsSync(dayFile(dir, localDay(YESTERDAY_TS))));
  assert.equal(readProjectEvents(dir).events.filter((e) => e.type === 'cost.request').length, 2);
});

test('B5: mission spend adds up across days, day spend counts today only', () => {
  const dir = project({ cap: { mission_usd: 0.01, day_usd: 0.5 }, mission: 'alpha' });
  heartbeat(dir);
  addDayEvents(dir, [link('s1', 'alpha'), request('s1', 'r0', 0.007, { ts: YESTERDAY_TS }), request('s2', 'r1', 0.002, { ts: YESTERDAY_TS, mission: 'alpha' }), request('s1', 'r2', 0.0005)]);
  const under = hook(dir, 'guard', tool('s1'));
  assert.equal(under.status, 0, under.stderr);
  const event = capEvents(dir).at(-1);
  assert.equal(event.mission_spent_usd, 0.0095, 'yesterday unattributed request is attributed through today link');
  assert.equal(event.day_spent_usd, 0.0005);
  addDayEvents(dir, [request('s1', 'r3', 0.001)]);
  assertStopped(hook(dir, 'guard', tool('s1')));
});

test('B5: closed days are served from the index, not read again', () => {
  const dir = project({ cap: { mission_usd: 1 }, mission: 'alpha' });
  heartbeat(dir);
  addDayEvents(dir, [link('s1', 'alpha'), request('s1', 'r0', 0.25, { ts: YESTERDAY_TS })]);
  const first = hook(dir, 'guard', tool('s1'));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(capEvents(dir).at(-1).mission_spent_usd, 0.25);
  assert.ok(fs.existsSync(path.join(dir, '.mission', 'events', 'index.json')));
  const file = dayFile(dir, localDay(YESTERDAY_TS));
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace('"cost_usd_est":0.25', '"cost_usd_est":0.99'));
  assert.equal(fs.statSync(file).size, Buffer.byteLength(text));
  hook(dir, 'guard', tool('s1'));
  assert.equal(capEvents(dir).at(-1).mission_spent_usd, 0.25, 'same size = same day, index trusted');
  fs.appendFileSync(file, JSON.stringify(request('s1', 'r9', 0.1, { ts: YESTERDAY_TS })) + '\n');
  hook(dir, 'guard', tool('s1'));
  assert.equal(capEvents(dir).at(-1).mission_spent_usd, 1.09, 'a changed closed day is read again');
});

test('B5: with explicit --events the single file is used as before', () => {
  const dir = project({ cap: { mission_usd: 0.01 }, mission: 'alpha' });
  heartbeat(dir);
  const file = path.join(dir, 'custom.jsonl');
  fs.writeFileSync(file, [link('s1', 'alpha'), request('s1', 'r1', 0.02)].map((e) => JSON.stringify(e)).join('\n') + '\n');
  assertStopped(hook(dir, 'guard', tool('s1'), { args: ['--events', file] }));
});

// P2: cap per agent name (agent_usd). Spend of an agent = its OpenTelemetry cost.request in the current mission.
const expert = (agentId = 'e1') => ({ agent_type: 'lsh:expert', agent_id: agentId });
const byExpert = (session, requestId, cost, extra = {}) => request(session, requestId, cost, { agent: 'lsh:expert', agent_id: 'e1', ...extra });

test('CA-16 agent_usd is validated: an object of valid agent names to positive amounts', () => {
  assert.deepEqual(validateConfig({ version: 1, agent_usd: { 'lsh:expert': 0.05, 'general-purpose': 1 } }).agent_usd, { 'lsh:expert': 0.05, 'general-purpose': 1 });
  for (const agent_usd of [[], 'x', null, { 'lsh:expert': 0 }, { 'lsh:expert': -1 }, { 'lsh:expert': '1' }, { 'lsh:expert': null }, { 'lsh expert': 1 }, { 'lsh:Expert:x': 1 }, { main: 1 }, { custom: 1 }, { '': 1 }]) {
    assert.throws(() => validateConfig({ version: 1, agent_usd }), CapError, JSON.stringify(agent_usd));
  }
  const dir = project({ cap: { agent_usd: { 'lsh:expert': -1 } } });
  const result = hook(dir, 'guard', tool('s1'));
  assert.equal(result.status, 2);
  assert.equal(capEvents(dir).at(-1).rule, 'config_error');
});

test('CA-16 an agent at its cap is refused (cap-agent, scope agent:<name>); the main session and other agents are decided as before', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 0.05 } }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r0', 0.5), byExpert('s1', 'r1', 0.03), request('s1', 'r2', 0.4, { agent: 'lsh:standard', agent_id: 'd1' })]);
  const under = hook(dir, 'guard', tool('s1', expert()));
  assert.equal(under.status, 0, under.stderr);
  assert.deepEqual([capEvents(dir).at(-1).rule, capEvents(dir).at(-1).agent, capEvents(dir).at(-1).agent_spent_usd], ['under_cap', 'lsh:expert', 0.03]);
  addEvents(dir, [byExpert('s1', 'r3', 0.025)]);
  const over = hook(dir, 'guard', tool('s1', expert()));
  assert.equal(over.status, 2);
  assert.match(over.stderr, /agent lsh:expert in mission alpha has spent \$0\.0550 of its \$0\.0500 cap/);
  const last = capEvents(dir).at(-1);
  assert.deepEqual([last.type, last.rule, last.scope, last.agent, last.agent_id], ['cap.reached', 'cap-agent', 'agent:lsh:expert', 'lsh:expert', 'e1']);
  const main = hook(dir, 'guard', tool('s1'));
  assert.equal(main.status, 0, main.stderr);
  assert.deepEqual([capEvents(dir).at(-1).rule, capEvents(dir).at(-1).agent], ['no_cap', 'main']);
  const other = hook(dir, 'guard', tool('s1', { agent_type: 'lsh:standard', agent_id: 'd1' }));
  assert.equal(other.status, 0, other.stderr);
  assert.equal(capEvents(dir).at(-1).rule, 'no_cap');
});

test('CA-16 only the current mission counts; without a mission, today counts', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 0.05 } }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r1', 0.01), byExpert('s2', 'r2', 0.9, { mission: 'beta', agent_id: 'e9' }), byExpert('s1', 'r3', 0.02, { ts: YESTERDAY_TS })]);
  assert.equal(hook(dir, 'guard', tool('s1', expert())).status, 0);
  assert.equal(capEvents(dir).at(-1).agent_spent_usd, 0.03, 'mission alpha across days, not beta');
  fs.rmSync(path.join(dir, '.mission', 'current.json'));
  const today = hook(dir, 'guard', tool('s4', expert()));
  assert.equal(today.status, 2, 'a session with no mission: today = 0.01 + 0.9 (s1 stays bound to alpha)');
  assert.match(today.stderr, /agent lsh:expert today has spent \$0\.9100/);
});

test('CA-16 mission and agent caps apply together; the stricter refusal is reported', () => {
  const dir = project({ cap: { mission_usd: 10, agent_usd: { 'lsh:expert': 0.01 } }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r0', 0.5), byExpert('s1', 'r1', 0.02)]);
  assert.equal(hook(dir, 'guard', tool('s1')).status, 0, 'main under the mission cap');
  assert.equal(capEvents(dir).at(-1).rule, 'under_cap');
  assert.equal(hook(dir, 'guard', tool('s1', expert())).status, 2);
  assert.equal(capEvents(dir).at(-1).rule, 'cap-agent');
});

test('CA-16 a capped agent without a live collector is refused (signal_missing, state_stale); statusline alone is not enough', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 1 } }, mission: 'alpha' });
  sessionState(dir, 's1', { totalUsd: 0.01, mission: 'alpha' });
  addEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r1', 0.01)]);
  const none = hook(dir, 'guard', tool('s1', expert()));
  assert.equal(none.status, 2);
  assert.equal(capEvents(dir).at(-1).rule, 'signal_missing');
  assert.match(none.stderr, /per-agent cap .*OpenTelemetry/);
  assert.equal(hook(dir, 'guard', tool('s1')).status, 0, 'the main session is not capped');
  heartbeat(dir, 60000);
  const stale = hook(dir, 'guard', tool('s1', expert()));
  assert.equal(stale.status, 2);
  assert.equal(capEvents(dir).at(-1).rule, 'state_stale');
});

test('CA-16 the first cost of a capped agent is waited for, then the call fails closed', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 1 }, otel_wait_ms: 300 }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r1', 0.01)]);
  const started = Date.now();
  const result = hook(dir, 'guard', tool('s1', expert('e-new')));
  assert.equal(result.status, 2);
  assert.ok(Date.now() - started >= 300);
  assert.equal(capEvents(dir).at(-1).rule, 'signal_missing');
  assert.match(result.stderr, /no OpenTelemetry cost arrived for this agent/);
});

test('CA-16 masked agent names (custom) count against every agent cap, so the cap never under-counts', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 0.05 } }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r1', 0.01), request('s1', 'r2', 0.045, { agent: 'custom', agent_id: 'e1' })]);
  const result = hook(dir, 'guard', tool('s1', expert()));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /masked/);
  assert.match(result.stderr, /OTEL_LOG_TOOL_DETAILS=1/);
  assert.equal(capEvents(dir).at(-1).agent_masked_usd, 0.045);
});

test('CA-16 agent spend of closed days comes from the index, like the mission spend', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 1 } }, mission: 'alpha' });
  heartbeat(dir);
  addDayEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r0', 0.25, { ts: YESTERDAY_TS }), byExpert('s1', 'r1', 0.01)]);
  assert.equal(hook(dir, 'guard', tool('s1', expert())).status, 0);
  assert.equal(capEvents(dir).at(-1).agent_spent_usd, 0.26);
  assert.equal(hook(dir, 'guard', tool('s1', expert())).status, 0);
  assert.equal(capEvents(dir).at(-1).agent_spent_usd, 0.26, 'served from index.json');
});

test('CA-16 an index written by the previous version (no spend per agent) is rebuilt, not trusted', () => {
  const dir = project({ cap: { agent_usd: { 'lsh:expert': 1 } }, mission: 'alpha' });
  heartbeat(dir);
  addDayEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r0', 0.25, { ts: YESTERDAY_TS }), byExpert('s1', 'r1', 0.01)]);
  const closed = [localDay(YESTERDAY_TS)].map((d) => `${d}:${fs.statSync(dayFile(dir, d)).size}`).join(',');
  fs.writeFileSync(path.join(dir, '.mission', 'events', 'index.json'), JSON.stringify({ version: 1, fingerprint: closed, closed: { sessions: { s1: { requests: 1, by_mission: { alpha: 250000000 }, unattributed: 0 } }, links: { s1: 'alpha' } } }));
  assert.equal(hook(dir, 'guard', tool('s1', expert())).status, 0);
  assert.equal(capEvents(dir).at(-1).agent_spent_usd, 0.26);
});

test('CA-16 set --agent writes agent_usd, off removes it; status shows each agent cap', () => {
  const dir = project({ mission: 'alpha' });
  const set = (...args) => spawnSync(process.execPath, [CAP, 'set', '--dir', dir, ...args], { encoding: 'utf8' });
  assert.equal(set('--agent', 'lsh:expert=0.05', '--agent', 'lsh:review=0.02').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(capPaths(dir).config, 'utf8')).agent_usd, { 'lsh:expert': 0.05, 'lsh:review': 0.02 });
  assert.equal(set('--agent', 'lsh:review=off').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(capPaths(dir).config, 'utf8')).agent_usd, { 'lsh:expert': 0.05 });
  assert.equal(set('--agent', 'lsh:expert=-2').status, 1);
  assert.equal(set('--agent', 'nonsense').status, 1);
  addEvents(dir, [link('s1', 'alpha'), byExpert('s1', 'r1', 0.06)]);
  const status = spawnSync(process.execPath, [CAP, 'status', '--dir', dir, '--json', '--now', String(NOW)], { encoding: 'utf8' });
  assert.equal(status.status, 3);
  const report = JSON.parse(status.stdout);
  assert.deepEqual(report.agents, [{ agent: 'lsh:expert', cap_usd: 0.05, spent_usd: 0.06, masked_usd: 0, reached: true }]);
});

test('CA-21 without agent_usd a sub-agent call is decided exactly as before', () => {
  const dir = project({ cap: { mission_usd: 1 }, mission: 'alpha' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'alpha'), request('s1', 'r1', 0.01), byExpert('s1', 'r2', 0.01)]);
  assert.equal(hook(dir, 'guard', tool('s1', expert())).status, 0);
  const last = capEvents(dir).at(-1);
  assert.deepEqual([last.rule, last.agent, last.agent_spent_usd], ['under_cap', 'lsh:expert', undefined]);
});

test('a session link decides the whole spend of a closed day, whatever attribute its requests carried', () => {
  const dir = project();
  const closed = {
    sessions: { s1: { requests: 3, by_mission: { beta: 100000000, alpha: 50000000 }, unattributed: 25000000, agents: {} } },
    links: { s1: 'alpha' },
  };
  const day = localDay(new Date(NOW));
  assert.equal(computeLedger(dir, { mission: 'alpha', day, events: [], closed }).missionNano, 175000000);
  assert.equal(computeLedger(dir, { mission: 'beta', day, events: [], closed }).missionNano, 0);
  const unlinked = { ...closed, links: {} };
  assert.equal(computeLedger(dir, { mission: 'beta', day, events: [], closed: unlinked }).missionNano, 100000000, 'without a link the attribute stands');
});

// B6: the real requests of the cap bench (bench/data/cap-lsh-1.json, 2026-11-26): usage from the transcript, cost from OpenTelemetry.
const USAGE = {
  r1: { input_tokens: 2, output_tokens: 221, cache_read_input_tokens: 18659, cache_creation_input_tokens: 4780, cache_creation: { ephemeral_1h_input_tokens: 4780, ephemeral_5m_input_tokens: 0 } },
  r2: { input_tokens: 2, output_tokens: 80, cache_read_input_tokens: 23439, cache_creation_input_tokens: 351, cache_creation: { ephemeral_1h_input_tokens: 351, ephemeral_5m_input_tokens: 0 } },
  r3: { input_tokens: 2, output_tokens: 74, cache_read_input_tokens: 23790, cache_creation_input_tokens: 115, cache_creation: { ephemeral_1h_input_tokens: 115, ephemeral_5m_input_tokens: 0 } },
};
const COST = { r1: 0.00125329, r2: 0.00034479, r3: 0.00029798 };

function transcript(dir, ids, { garbage = 0 } = {}) {
  const file = path.join(dir, 'transcript.jsonl');
  const lines = [];
  if (garbage) lines.push(JSON.stringify({ type: 'user', message: { content: 'x'.repeat(garbage) } }), 'not json {');
  for (const id of ids) {
    // a streamed answer is written as several entries of one request (thinking, then tool_use), same usage
    for (const part of ['thinking', 'tool_use']) {
      lines.push(JSON.stringify({ type: 'assistant', timestamp: TODAY_TS, requestId: id, message: { id: `msg_${id}`, model: 'claude-haiku-5-5', usage: USAGE[id], content: [part === 'tool_use' ? { type: part, id: `toolu_${id}` } : { type: part }] } }));
    }
    lines.push(JSON.stringify({ type: 'user', timestamp: TODAY_TS, message: { content: [{ type: 'tool_result', content: 'ok' }] } }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const benchProject = (capUsd) => {
  const dir = project({ cap: { mission_usd: capUsd }, mission: 'capm' });
  heartbeat(dir);
  addEvents(dir, [link('s1', 'capm'), request('s1', 'r1', COST.r1), request('s1', 'r2', COST.r2)]);
  return dir;
};

test('B6: a cap reached on a main-session tool call stops the session (continue false) and refuses the tool', () => {
  const dir = benchProject(0.0015);
  const result = hook(dir, 'guard', tool('s1'));
  assert.equal(result.status, 0, 'Claude Code reads continue:false only with exit 0');
  const out = JSON.parse(result.stdout);
  assert.equal(out.continue, false);
  assert.match(out.stopReason, /mission capm has spent \$0\.0016 of its \$0\.0015 cap/);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(capEvents(dir).at(-1).type, 'cap.reached');
});

test('B6: requests already in the transcript but not yet reported by the collector count against the cap, with the next one', () => {
  const dir = benchProject(0.002);
  const without = hook(dir, 'guard', tool('s1'));
  assert.equal(without.status, 0);
  assert.notEqual(JSON.parse(without.stdout || '{}').continue, false, 'no transcript: same decision as before (under the cap)');
  const result = hook(dir, 'guard', tool('s1', { tool_use_id: 'toolu_r3', transcript_path: transcript(dir, ['r1', 'r2', 'r3']) }));
  const out = JSON.parse(result.stdout);
  assert.equal(out.continue, false, result.stdout + result.stderr);
  assert.match(out.stopReason, /1 request not yet reported/);
  assert.match(out.stopReason, /next request/);
  const last = capEvents(dir).at(-1);
  assert.equal(last.type, 'cap.reached');
  assert.equal(last.rule, 'cap-mission');
  // reported spend 0.00159808 + r3 estimated (actual 0.00029798) + the next request (about 0.00028)
  assert.ok(Math.abs(last.projected_usd - 0.00217) < 0.00002, String(last.projected_usd));
});

test('B6: the next request is estimated from the last one: refused when it would cross the cap, allowed when it fits', () => {
  const fits = benchProject(0.0019);
  const ok = hook(fits, 'guard', tool('s1', { tool_use_id: 'toolu_r2', transcript_path: transcript(fits, ['r1', 'r2']) }));
  assert.equal(ok.status, 0);
  assert.notEqual(JSON.parse(ok.stdout || '{}').continue, false, ok.stdout);
  const crosses = benchProject(0.0018);
  const stop = hook(crosses, 'guard', tool('s1', { tool_use_id: 'toolu_r2', transcript_path: transcript(crosses, ['r1', 'r2']) }));
  assert.equal(JSON.parse(stop.stdout).continue, false, stop.stdout);
});

test('B6: a fresher statusline state is not counted twice with the unreported requests', () => {
  const dir = benchProject(0.0022);
  sessionState(dir, 's1', { totalUsd: COST.r1 + COST.r2 + COST.r3, mission: 'capm' });
  const result = hook(dir, 'guard', tool('s1', { tool_use_id: 'toolu_r3', transcript_path: transcript(dir, ['r1', 'r2', 'r3']) }));
  assert.equal(result.status, 0);
  assert.notEqual(JSON.parse(result.stdout || '{}').continue, false, '0.00190 + next 0.00028 < 0.0022');
});

test('B6: the prompt hook also refuses a prompt whose first request would cross the cap', () => {
  const dir = benchProject(0.0018);
  const blocked = hook(dir, 'prompt', { session_id: 's1', prompt: 'go', transcript_path: transcript(dir, ['r1', 'r2']) });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /next request/);
});

test('B6: a sub-agent call at the cap is refused without stopping the session', () => {
  const dir = benchProject(0.0015);
  const result = hook(dir, 'guard', tool('s1', { agent_id: 'a1', agent_type: 'general-purpose' }));
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('B6: a sub-agent call is not counted as a missing request of the main transcript (its answers are in its own transcript)', () => {
  const dir = benchProject(0.0019);
  const result = hook(dir, 'guard', tool('s1', { agent_id: 'a1', agent_type: 'general-purpose', tool_use_id: 'toolu_sub', transcript_path: transcript(dir, ['r1', 'r2']) }));
  assert.equal(result.status, 0, result.stderr);
});

test('B6: the transcript is read from its tail: a large head or a broken line does not matter, nothing readable means no estimate', () => {
  const dir = benchProject(0.002);
  const big = hook(dir, 'guard', tool('s1', { tool_use_id: 'toolu_r3', transcript_path: transcript(dir, ['r1', 'r2', 'r3'], { garbage: 2 * 1024 * 1024 }) }));
  assert.equal(JSON.parse(big.stdout).continue, false, big.stdout);
  const missing = hook(dir, 'guard', tool('s1', { transcript_path: path.join(dir, 'nope.jsonl') }));
  assert.equal(missing.status, 0);
  assert.notEqual(JSON.parse(missing.stdout || '{}').continue, false);
});

test('B6: the request of the checked call, not yet written to the transcript (Claude Code writes it with a delay), is estimated too', () => {
  // measured on the cap bench (lsh run 5, 2026-11-26): at the third call the transcript had r1 and r2 only
  const fits = benchProject(0.0019);
  const written = hook(fits, 'guard', tool('s1', { tool_use_id: 'toolu_r2', transcript_path: transcript(fits, ['r1', 'r2']) }));
  assert.notEqual(JSON.parse(written.stdout || '{}').continue, false, 'r2 written: 0.00160 + next 0.00028 fits under 0.0019');
  const late = benchProject(0.0019);
  const result = hook(late, 'guard', tool('s1', { tool_use_id: 'toolu_r3', transcript_path: transcript(late, ['r1', 'r2']) }));
  const out = JSON.parse(result.stdout);
  assert.equal(out.continue, false, result.stdout);
  assert.match(out.stopReason, /1 request not yet reported/);
});
