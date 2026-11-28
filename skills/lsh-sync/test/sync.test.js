'use strict';
// CA-17 to CA-19 (a private spec): link, unlink, status, push, failures. Fake host, temporary HOME.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { run, credentialsFile, stateFile, toWire, EXIT } = require('../scripts/sync.js');
const { toNano } = require('../scripts/events.js');
const { tempDir, cleanup, isolateHome, fakeToken, writeJournal, fakeHost, io, sha } = require('./helpers.js');

const SYNC = path.join(__dirname, '..', 'scripts', 'sync.js');
const DAY = '2026-11-24';
const hosts = [];
test.beforeEach(() => isolateHome());
test.afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
  cleanup();
});
const host = async (mode) => {
  const h = await fakeHost(mode);
  hosts.push(h);
  return h;
};

const request = (i, extra = {}) => ({
  ts: `2026-11-24T10:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
  mission: 'alpha', type: 'cost.request', model: 'claude-opus-5-5', effort: 'high', tier: null, tokens_in: 10, tokens_out: 2,
  tokens_cache_read: 0, tokens_cache_write: 0, cost_usd_est: 0.000123, source: 'otel', agent: 'main', agent_id: null,
  session: 's1', request_id: `r${i}`, slug: null, ...extra,
});

async function linked(h, project = tempDir('lsh-sync-repo-')) {
  const token = fakeToken();
  const code = await run(['link', '--endpoint', h.endpoint, '--dir', project], io(`${token}\n`));
  assert.equal(code, EXIT.ok);
  return { project, token };
}

test('CA-17 link: --endpoint is required, no default', async () => {
  const t = io(`${fakeToken()}\n`);
  assert.equal(await run(['link', '--dir', tempDir('lsh-sync-repo-')], t), EXIT.usage);
  assert.match(t.out.stderr, /--endpoint is required/);
  assert.match(t.out.stderr, /usage:/);
  assert.ok(!fs.existsSync(credentialsFile()));
});

test('CA-17 link refuses a token given as an argument and a public http address', async () => {
  const token = fakeToken();
  const t = io('');
  assert.equal(await run(['link', token, '--endpoint', 'https://example.invalid'], t), EXIT.usage);
  assert.match(t.out.stderr, /stdin/);
  assert.ok(!t.out.stderr.includes(token));
  assert.equal(await run(['link', '--endpoint', 'http://example.invalid'], io(`${token}\n`)), EXIT.usage);
  assert.equal(await run(['link', '--endpoint', 'https://example.invalid'], io('not-a-token\n')), EXIT.usage);
  assert.ok(!fs.existsSync(credentialsFile()));
});

test('CA-17 link checks the token with the host: 401 exits with 3 and writes nothing', async () => {
  const h = await host(() => 401);
  const t = io(`${fakeToken()}\n`);
  assert.equal(await run(['link', '--endpoint', h.endpoint, '--dir', tempDir('lsh-sync-repo-')], t), EXIT.token);
  assert.match(t.out.stderr, /token revoked or invalid: run link again/);
  assert.ok(!fs.existsSync(credentialsFile()));
});

test('CA-17 link (real CLI, token on stdin) writes ~/.leashr/credentials, status hides the token, unlink removes it', async () => {
  const h = await host();
  const project = tempDir('lsh-sync-repo-');
  const token = fakeToken();
  const child = spawn(process.execPath, [SYNC, 'link', '--endpoint', `${h.endpoint}/`, '--dir', project], { env: process.env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end(`${token}\n`);
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  assert.ok(!out.includes(token.slice(12)), 'the full token is never printed');
  assert.equal(h.requests[0].authorization, `Bearer ${token}`);
  assert.deepEqual(h.requests[0].body, { format: 'leashr.events/1', events: [] });

  const saved = JSON.parse(fs.readFileSync(credentialsFile(), 'utf8'));
  assert.equal(saved.repos[project].endpoint, h.endpoint);
  assert.equal(saved.repos[project].token, token);
  if (process.platform !== 'win32') assert.equal(fs.statSync(credentialsFile()).mode & 0o777, 0o600);

  writeJournal(project, DAY, [request(1), request(2)]);
  const s = io();
  assert.equal(await run(['status', '--dir', project], s), EXIT.ok);
  assert.match(s.out.stdout, new RegExp(`host: ${h.endpoint}`));
  assert.match(s.out.stdout, new RegExp(`token: ${token.slice(0, 12)}…`));
  assert.match(s.out.stdout, /pending: 2 event/);
  assert.ok(!s.out.stdout.includes(token.slice(12)));

  assert.equal(await run(['unlink', '--dir', project], io()), EXIT.ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(credentialsFile(), 'utf8')).repos, {});
});

test('CA-18 push: 1,200 lines go in 3 batches, a second push sends nothing', async () => {
  const h = await host();
  const { project } = await linked(h);
  writeJournal(project, DAY, Array.from({ length: 1200 }, (_, i) => request(i)));
  const first = io();
  assert.equal(await run(['push', '--dir', project], first), EXIT.ok);
  const batches = h.requests.slice(1).map((r) => r.body.events.length);
  assert.deepEqual(batches, [500, 500, 200]);
  assert.equal(new Set(h.sent().map((e) => e.event_id)).size, 1200);
  assert.equal(h.ids.size, 1200);

  const calls = h.calls;
  assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
  assert.equal(h.calls, calls, 'no network call on the second push');
  const state = JSON.parse(fs.readFileSync(stateFile(project), 'utf8'));
  assert.equal(state.files[`${DAY}.jsonl`], fs.statSync(path.join(project, '.mission', 'events', `${DAY}.jsonl`)).size);
});

test('CA-18 push: attribution by mission.session, duplicates dropped, cost in nano-dollars, local-only types not sent', async () => {
  const h = await host();
  const { project } = await linked(h);
  writeJournal(project, DAY, [
    { ts: '2026-11-24T09:00:00.000Z', mission: 'beta', type: 'mission.started', source: 'lsh-mission', title: 'Beta', slug: null },
    { ts: '2026-11-24T09:00:01.000Z', mission: 'beta', type: 'mission.session', session: 's1', source: 'lsh-mission' },
    request(1, { mission: 'alpha', cost_usd_est: 0.022457 }),
    request(1, { mission: 'alpha', cost_usd_est: 0.022457, ts: '2026-11-24T10:00:09.000Z' }),
    request(2, { mission: null, cost_usd_est: null, agent: 'Explore', agent_id: 'sub1' }),
    { ts: '2026-11-24T10:05:00.000Z', type: 'cost.metric', metric: 'cost', tokens: 3 },
    { ts: '2026-11-24T10:06:00.000Z', type: 'cap.deferred', mission: 'beta' },
  ]);
  assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
  const sent = h.sent();
  assert.deepEqual(sent.map((e) => e.type), ['mission.started', 'mission.session', 'cost.request', 'cost.request']);
  const [r1, r2] = sent.filter((e) => e.type === 'cost.request');
  assert.equal(r1.mission, 'beta', 'the session link wins over the attribute, as in report.js');
  assert.equal(r1.cost_nusd, toNano(0.022457));
  assert.equal(r1.cost_nusd, 22457000);
  assert.equal(r2.mission, 'beta');
  assert.equal(r2.agent_id, 'sub1');
  assert.ok(!('cost_nusd' in r2), 'missing cost: never 0');
  for (const e of sent) assert.match(e.event_id, /^[0-9a-f]{64}$/);
});

test('CA-18 an incomplete line (being written) waits for the next push', async () => {
  const h = await host();
  const { project } = await linked(h);
  const file = writeJournal(project, DAY, [request(1)]);
  fs.appendFileSync(file, JSON.stringify(request(2)).slice(0, 40));
  assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
  assert.equal(h.sent().length, 1);
  fs.appendFileSync(file, `${JSON.stringify(request(2)).slice(40)}\n`);
  assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
  assert.deepEqual(h.sent().map((e) => e.request_id), ['r1', 'r2']);
});

for (const [label, mode, extraEnv] of [
  ['connection closed after reading', 'drop', {}],
  ['HTTP 500', 500, {}],
  ['HTTP 429', 429, {}],
  ['timeout', 'hang', { LSH_SYNC_TIMEOUT_MS: '300' }],
]) {
  test(`CA-19 failure (${label}): exit 2, cursor and journal untouched, the next push sends everything once`, async () => {
    let failing = true;
    const h = await host((i) => (i === 0 || !failing ? 'ok' : mode));
    const { project } = await linked(h);
    const file = writeJournal(project, DAY, Array.from({ length: 700 }, (_, i) => request(i)));
    const before = sha(file);
    const t = io();
    t.env = { ...process.env, ...extraEnv };
    assert.equal(await run(['push', '--dir', project], t), EXIT.unavailable);
    assert.equal(t.out.stderr.trim().split('\n').length, 1, 'one-line message');
    assert.match(t.out.stderr, /nothing is lost/);
    assert.ok(!fs.existsSync(stateFile(project)), 'cursor unchanged');
    assert.equal(sha(file), before, 'local journal untouched');

    failing = false;
    assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
    const ids = h.sent().map((e) => e.event_id);
    assert.equal(ids.length, 700);
    assert.equal(new Set(ids).size, 700, 'no event sent twice after recovery');
  });
}

test('CA-19 failure on the second batch: only the first batch counts, the next push resumes after it', async () => {
  let calls = 0;
  const h = await host((i) => (i === 2 && calls++ === 0 ? 503 : 'ok'));
  const { project } = await linked(h);
  writeJournal(project, DAY, Array.from({ length: 700 }, (_, i) => request(i)));
  assert.equal(await run(['push', '--dir', project], io()), EXIT.unavailable);
  assert.equal(h.sent().length, 500);
  assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
  assert.equal(h.sent().length, 700);
  assert.equal(new Set(h.sent().map((e) => e.event_id)).size, 700);
});

test('CA-19 token refused on push: exit 3 and "run link again"', async () => {
  let revoked = false;
  const h = await host((i) => (revoked && i > 0 ? 401 : 'ok'));
  const { project } = await linked(h);
  writeJournal(project, DAY, [request(1)]);
  revoked = true;
  const t = io();
  assert.equal(await run(['push', '--dir', project], t), EXIT.token);
  assert.equal(t.out.stderr.trim(), 'lsh-sync: token revoked or invalid: run link again');
  assert.ok(!fs.existsSync(stateFile(project)));
});

test('toWire: fields within the database bounds, otherwise the event stays local', () => {
  const raw = JSON.stringify(request(1));
  assert.ok(toWire(raw, request(1)));
  assert.equal(toWire(raw, request(1, { mission: 'm'.repeat(65) })), null);
  assert.equal(toWire(raw, { ...request(1), ts: 'not a date' }), null);
  assert.equal(toWire(raw, { ts: '2026-11-24T10:00:00Z', type: 'tool.failed' }), null);
  const long = toWire(raw, { ts: '2026-11-24T10:00:00Z', type: 'mission.started', title: 't'.repeat(500) });
  assert.ok(long.title.length <= 120);
});

test('toWire: the local-only fields of a cap stop (projected_usd, stopped) are not sent', () => {
  const event = { ts: '2026-11-24T10:00:00Z', type: 'cap.reached', source: 'lsh-cap', tool: 'Read', hook: 'PreToolUse', rule: 'cap-mission', decision: 'deny', decided_by: 'cap', scope: 'mission', mission_spent_usd: 0.05, projected_usd: 0.012, stopped: true };
  const wire = toWire(JSON.stringify(event), event);
  assert.equal(wire.rule, 'cap-mission');
  assert.equal(wire.mission_spent_usd, 0.05);
  assert.ok(!('projected_usd' in wire) && !('stopped' in wire));
});
