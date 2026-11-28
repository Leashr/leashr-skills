'use strict';
// CA-27 (a private spec): `auto on|off` adds and removes a SessionEnd hook, the hook never blocks the session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, stateFile, EXIT } = require('../scripts/sync.js');
const { tempDir, cleanup, isolateHome, fakeToken, writeJournal, fakeHost, io } = require('./helpers.js');

const SYNC = path.join(__dirname, '..', 'scripts', 'sync.js');
const settingsOf = (project) => path.join(project, '.claude', 'settings.json');
const read = (file) => fs.readFileSync(file, 'utf8');

test.beforeEach(() => isolateHome());
test.afterEach(() => cleanup());

test('CA-27 auto on adds one SessionEnd hook, off restores the settings byte for byte', async () => {
  const project = tempDir('lsh-sync-auto-');
  const original = `${JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'x' }] }] } }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(settingsOf(project)), { recursive: true });
  fs.writeFileSync(settingsOf(project), original);

  assert.equal(await run(['auto', 'on', '--dir', project], io()), EXIT.ok);
  const added = JSON.parse(read(settingsOf(project)));
  assert.equal(added.hooks.SessionEnd.length, 1);
  const [hook] = added.hooks.SessionEnd[0].hooks;
  assert.equal(hook.type, 'command');
  assert.match(hook.command, /sync\.js" push --background --dir /);
  assert.deepEqual(added.hooks.PreToolUse, JSON.parse(original).hooks.PreToolUse);

  const again = io();
  assert.equal(await run(['auto', 'on', '--dir', project], again), EXIT.ok);
  assert.equal(JSON.parse(read(settingsOf(project))).hooks.SessionEnd.length, 1, 'second on adds nothing');
  assert.match(again.out.stdout, /already on/);

  assert.equal(await run(['auto', 'off', '--dir', project], io()), EXIT.ok);
  assert.equal(read(settingsOf(project)), original);
  const off = io();
  await run(['auto', 'off', '--dir', project], off);
  assert.match(off.out.stdout, /already off/);
});

test('CA-27 auto on in a project without settings, then off, leaves an empty object', async () => {
  const project = tempDir('lsh-sync-auto-');
  assert.equal(await run(['auto', 'on', '--dir', project], io()), EXIT.ok);
  assert.equal(await run(['auto', 'off', '--dir', project], io()), EXIT.ok);
  assert.deepEqual(JSON.parse(read(settingsOf(project))), {});
});

test('CA-27 auto keeps the other SessionEnd hooks and refuses invalid settings', async () => {
  const project = tempDir('lsh-sync-auto-');
  const other = { hooks: [{ type: 'command', command: 'echo done' }] };
  fs.mkdirSync(path.dirname(settingsOf(project)), { recursive: true });
  fs.writeFileSync(settingsOf(project), JSON.stringify({ hooks: { SessionEnd: [other] } }));
  await run(['auto', 'on', '--dir', project], io());
  assert.equal(JSON.parse(read(settingsOf(project))).hooks.SessionEnd.length, 2);
  await run(['auto', 'off', '--dir', project], io());
  assert.deepEqual(JSON.parse(read(settingsOf(project))).hooks.SessionEnd, [other]);

  fs.writeFileSync(settingsOf(project), '{ not json');
  const bad = io();
  assert.equal(await run(['auto', 'on', '--dir', project], bad), EXIT.usage);
  assert.equal(read(settingsOf(project)), '{ not json', 'invalid settings are left untouched');
  assert.equal(await run(['auto', 'maybe', '--dir', project], io()), EXIT.usage);
});

test('CA-27 nothing is added without the auto command', () => {
  const init = fs.readFileSync(path.join(__dirname, '..', '..', 'lsh-init', 'scripts', 'init.js'), 'utf8');
  assert.ok(!/SessionEnd|lsh-sync|sync\.js/.test(init), 'lsh-init does not add the sync hook');
});

test('CA-27 push --background returns 0 in under 500 ms with an unreachable host, and the child logs the failure', async () => {
  const project = tempDir('lsh-sync-auto-');
  const h = await fakeHost();
  const token = fakeToken();
  assert.equal(await run(['link', '--endpoint', h.endpoint, '--dir', project], io(`${token}\n`)), EXIT.ok);
  await h.close();
  writeJournal(project, '2026-11-24', [
    { ts: '2026-11-24T10:00:00.000Z', mission: 'alpha', type: 'cost.request', model: 'm', effort: 'high', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0, cost_usd_est: 0.001, source: 'otel', agent: 'main', agent_id: null, session: 's', request_id: 'r1' },
  ]);

  const start = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [SYNC, 'push', '--background', '--dir', project], { env: process.env, encoding: 'utf8' });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(result.status, 0);
  assert.ok(ms < 500, `hook took ${ms} ms`);
  assert.equal(result.stdout + result.stderr, '', 'nothing printed in the session');

  const log = path.join(project, '.leashr', 'state', 'sync.log');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !/lsh-sync: /.test(fs.existsSync(log) ? read(log) : '')) await new Promise((r) => setTimeout(r, 100));
  assert.match(read(log), /lsh-sync: host unreachable/, 'the failure is in the log, not in the session');
  assert.equal(fs.existsSync(stateFile(project)), false, 'cursor did not move');
});

test('CA-27 push --background without link exits 0 and logs why', async () => {
  const project = tempDir('lsh-sync-auto-');
  const result = spawnSync(process.execPath, [SYNC, 'push', '--background', '--dir', project], { env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0);
  const log = path.join(project, '.leashr', 'state', 'sync.log');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !/lsh-sync: /.test(fs.existsSync(log) ? read(log) : '')) await new Promise((r) => setTimeout(r, 100));
  assert.match(read(log), /lsh-sync: no link for/);
});
