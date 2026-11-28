'use strict';
// One session, one mission: the cost seen by the collector (OTEL_RESOURCE_ATTRIBUTES, fixed at launch) and the
// decisions of the hooks (current.json, read at each call) must land on the same mission, even when the mission
// changes while the session is open, or the session is resumed after a change.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run: audit, parseArgs } = require('../scripts/audit.js');
const { run: costReport } = require('../../lsh-cost/scripts/report.js');
const { createCollector } = require('../../lsh-cost/scripts/collector.js');
const { computeLedger } = require('../../lsh-cap/scripts/cap.js');
const { readProjectEvents, eventsFile } = require('../scripts/events.js');

const SKILLS = path.resolve(__dirname, '..', '..');
const MISSION = path.join(SKILLS, 'lsh-mission', 'scripts', 'mission.js');
const EVALUATE = path.join(SKILLS, 'lsh-rules', 'scripts', 'evaluate.js');
const CAP = path.join(SKILLS, 'lsh-cap', 'scripts', 'cap.js');
const LEARN = path.join(SKILLS, 'lsh-learn', 'scripts', 'learn.js');
const RULES = path.join(SKILLS, 'lsh-rules', 'scripts', 'default-rules.json');

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-attr-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr', 'state'), { recursive: true });
  fs.copyFileSync(RULES, path.join(dir, '.leashr', 'rules.json'));
  fs.writeFileSync(path.join(dir, '.leashr', 'state', 'collector.json'), JSON.stringify({ updated_at: Date.now() + 3600000 }));
  return dir;
}

const env = (dir, extra = {}) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLAUDE_PROJECT_DIR: dir, ...extra });
const node = (script, args, dir, input, extra) => spawnSync(process.execPath, [script, ...args], { input, env: env(dir, extra), encoding: 'utf8' });
const mission = (dir, ...args) => assert.equal(node(MISSION, [...args, '--dir', dir], dir).status, 0);
const sessionStart = (dir, session, source = 'startup') => node(MISSION, ['session-start'], dir, JSON.stringify({ session_id: session, source }));
const toolCall = (dir, session, id) => {
  const input = JSON.stringify({ session_id: session, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: id });
  const failure = JSON.stringify({ session_id: session, tool_name: 'Bash', tool_input: { command: 'false' }, tool_use_id: id, error: 'Exit code 1' });
  return [node(EVALUATE, [], dir, input), node(CAP, ['guard'], dir, input), node(LEARN, ['record'], dir, failure)];
};

const str = (key, value) => ({ key, value: { stringValue: String(value) } });
const dbl = (key, value) => ({ key, value: { doubleValue: value } });
// What Claude Code sends: the leashr.mission attribute is the one it read from its environment at launch.
const otlp = (attrMission, session, requestId, cost) => ({
  resourceLogs: [{
    resource: { attributes: attrMission ? [str('leashr.mission', attrMission)] : [] },
    scopeLogs: [{ logRecords: [{ timeUnixNano: String(BigInt(Date.now()) * 1000000n), attributes: [str('event.name', 'api_request'), str('session.id', session), str('request_id', requestId), str('model', 'claude-haiku-5-5'), dbl('cost_usd', cost)] }] }],
  }],
});

async function withCollector(dir, fn) {
  const server = createCollector({ events: () => eventsFile(dir), project: dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (...args) => assert.equal((await fetch(`${base}/v1/logs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(otlp(...args)) })).status, 200);
  try {
    await fn(send);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const eventsPath = (dir) => eventsFile(dir);
const read = (dir) => readProjectEvents(dir).events;
const guardMissions = (dir, session) => read(dir).filter((e) => /^(guard|cap|tool)\./.test(e.type) && e.session === session).map((e) => e.mission);

function totals(dir) {
  const result = {};
  for (const name of ['alpha', 'beta', null]) {
    const fromCost = costReport({ dir, events: null, mission: name, session: null, transcript: null, expect: null });
    const fromAudit = audit(parseArgs(['--dir', dir, '--summary', '--all', ...(name ? ['--mission', name] : [])])).summary.cost;
    assert.equal(fromAudit.cost_nano, fromCost.total.cost_nano, `audit and cost agree for mission ${name}`);
    result[name || 'all'] = fromCost.total.cost_nano / 1e9;
  }
  return result;
}

// Reproduces the defect: before the fix, s1 got its cost on alpha (attribute) and its decisions on beta (current.json).
test('a mission change while a session is open does not split the session', async () => {
  const dir = tempProject();
  mission(dir, 'start', 'alpha');
  assert.equal(sessionStart(dir, 's1').status, 0);
  await withCollector(dir, async (send) => {
    await send('alpha', 's1', 'r1', 0.25);
    mission(dir, 'start', 'beta', '--switch');
    for (const id of ['t1', 't2']) for (const r of toolCall(dir, 's1', id)) assert.equal(r.status, 0, r.stderr);
    await send('alpha', 's1', 'r2', 0.5);
    assert.deepEqual([...new Set(guardMissions(dir, 's1'))], ['alpha'], 'hook decisions follow the session, not current.json');
    assert.ok(guardMissions(dir, 's1').length >= 6, 'rules, cap and learn hooks all decided');
    assert.equal(sessionStart(dir, 's2').status, 0);
    await send('beta', 's2', 'r3', 0.125);
    toolCall(dir, 's2', 't3');
    assert.deepEqual([...new Set(guardMissions(dir, 's2'))], ['beta'], 'a new session follows the current mission');
  });
  assert.deepEqual(totals(dir), { alpha: 0.75, beta: 0.125, all: 0.875 });
});

test('a resumed session (new launch attribute, same session id) stays on its first mission in cost and in hooks', async () => {
  const dir = tempProject();
  mission(dir, 'start', 'alpha');
  sessionStart(dir, 's1');
  mission(dir, 'start', 'beta', '--switch');
  const resumed = sessionStart(dir, 's1', 'resume');
  assert.match(resumed.stdout, /bound to mission alpha .* current mission is beta/);
  await withCollector(dir, async (send) => {
    await send('beta', 's1', 'r1', 0.4);
    toolCall(dir, 's1', 't1');
  });
  const request = read(dir).find((e) => e.type === 'cost.request');
  assert.equal(request.mission, 'alpha');
  assert.equal(request.mission_attr, 'beta', 'the launch attribute is kept for the record');
  assert.deepEqual(guardMissions(dir, 's1'), ['alpha', 'alpha', 'alpha']);
  assert.equal(read(dir).filter((e) => e.type === 'mission.session').length, 1, 'one binding, not one per start');
  assert.deepEqual(totals(dir), { alpha: 0.4, beta: 0, all: 0.4 });
});

test('a journal written without binding stamps (collector offline, older version) is attributed the same way by lsh-cost, lsh-audit and lsh-cap', () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.mission', 'events'), { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { ts, mission: 'alpha', type: 'mission.session', source: 'lsh-mission', session: 's1' },
    { ts, mission: 'alpha', type: 'cost.request', cost_usd_est: 0.1, source: 'otel', session: 's1', request_id: 'r1', agent: 'main' },
    { ts, mission: 'beta', type: 'cost.request', cost_usd_est: 0.2, source: 'otel', session: 's1', request_id: 'r2', agent: 'main' },
    { ts, mission: null, type: 'cost.request', cost_usd_est: 0.3, source: 'otel', session: 's1', request_id: 'r3', agent: 'main' },
    { ts, mission: 'beta', type: 'mission.session', source: 'lsh-mission', session: 's1', session_source: 'resume' },
  ];
  fs.writeFileSync(eventsPath(dir), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  assert.deepEqual(totals(dir), { alpha: 0.6, beta: 0, all: 0.6 }, 'the first link wins');
  const events = read(dir);
  const ledger = computeLedger(dir, { mission: 'alpha', day: ts.slice(0, 10), events });
  assert.equal(ledger.missionNano, 600000000, 'the cap ledger counts the same spend for the mission');
  assert.equal(computeLedger(dir, { mission: 'beta', day: ts.slice(0, 10), events }).missionNano, 0);
});

test('a session that starts with no mission binds to the first mission a component sees, and keeps it', () => {
  const dir = tempProject();
  assert.equal(sessionStart(dir, 's1').status, 0);
  toolCall(dir, 's1', 't1');
  mission(dir, 'start', 'alpha');
  toolCall(dir, 's1', 't2');
  mission(dir, 'start', 'beta', '--switch');
  toolCall(dir, 's1', 't3');
  const missions = guardMissions(dir, 's1');
  assert.deepEqual([...new Set(missions.slice(0, 3))], [null], 'no mission yet: nothing invented');
  assert.deepEqual([...new Set(missions.slice(3))], ['alpha'], 'bound at the first call that sees a mission, then fixed');
});

// Real sequence observed with claude -p --input-format stream-json (Claude Code 2.1.310): after /clear the same process
// continues under a new session id, SessionStart fires with source "clear", and requests keep the attribute the
// process read when it started. Replayed here because the live run cannot be repeated without a model.
test('/clear: the new session follows the current mission even though the process still carries the launch attribute', async () => {
  const dir = tempProject();
  mission(dir, 'start', 'alpha');
  sessionStart(dir, 's1');
  mission(dir, 'start', 'beta', '--switch');
  assert.equal(sessionStart(dir, 's2', 'clear').stdout, '', 'nothing to warn about: the new session is on the current mission');
  await withCollector(dir, async (send) => {
    await send('alpha', 's1', 'r1', 0.1);
    await send('alpha', 's2', 'r2', 0.2);
  });
  toolCall(dir, 's2', 't1');
  const byRequest = Object.fromEntries(read(dir).filter((e) => e.type === 'cost.request').map((e) => [e.request_id, e.mission]));
  assert.deepEqual(byRequest, { r1: 'alpha', r2: 'beta' });
  assert.deepEqual([...new Set(guardMissions(dir, 's2'))], ['beta']);
  assert.deepEqual(totals(dir), { alpha: 0.1, beta: 0.2, all: 0.3 });
});
