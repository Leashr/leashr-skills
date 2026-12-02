'use strict';
// #243: the prompt is refused only by a reached cap or the kill switch; the statusline does not start Node when nothing
// changed, and its cache keeps the heartbeat the cap reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { capPaths, statuslineKey, readStates } = require('../scripts/cap.js');
const { localDay, toNano } = require('../scripts/events.js');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const CAP = path.join(SCRIPTS, 'cap.js');
const SH = process.platform === 'win32' ? ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/sh.exe'].find((p) => fs.existsSync(p)) : '/bin/sh';
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function project(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-cap-hune-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, '.leashr', name), content);
  return dir;
}

const prompt = (dir, input = { session_id: 's1', prompt: 'go' }, args = []) => spawnSync(process.execPath, [CAP, 'prompt', '--dir', dir, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });

test('CA-31 a broken cap file, a bad option or a bad input do not block the prompt: a warning, and the tool calls stay guarded', () => {
  for (const [label, dir, args, input] of [
    ['invalid cap.json', project({ 'cap.json': '{ not json' }), [], undefined],
    ['unknown key', project({ 'cap.json': '{"version":1,"day_usd":1,"typo":2}' }), [], undefined],
    ['bad option', project(), ['--bogus'], undefined],
    ['input without session', project({ 'cap.json': '{"version":1,"day_usd":1}' }), [], '{"prompt":"go"}'],
  ]) {
    const run = prompt(dir, input, args);
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    assert.match(JSON.parse(run.stdout).systemMessage, /cap check failed on this prompt.*goes through, tool calls stay guarded/, label);
  }
  const broken = project({ 'cap.json': '{ not json' });
  const guard = spawnSync(process.execPath, [CAP, 'guard', '--dir', broken], { input: JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8' });
  assert.equal(guard.status, 2, 'a tool call is still refused: the cap is unknown');
});

test('CA-31 a reached cap and the kill switch still block the prompt', () => {
  const killed = prompt(project({ 'kill.json': '{"on":true,"reason":"stop"}' }));
  assert.equal(killed.status, 2);
  assert.match(killed.stderr, /kill switch/);
  const dir = project({ 'cap.json': '{"version":1,"day_usd":1}' });
  const nano = toNano(2);
  const day = localDay(new Date());
  fs.writeFileSync(path.join(capPaths(dir).sessions, 's1.json'), JSON.stringify({ session: 's1', mission: null, total_nano: nano, by_day_nano: { [day]: nano }, by_mission_nano: { '(none)': nano }, updated_at: Date.now() }));
  const reached = prompt(dir);
  assert.equal(reached.status, 2);
  assert.match(reached.stderr, /cap reached/);
});

test('CA-38 statuslineKey reads the session and the cost as statusline.sh cuts them', () => {
  assert.equal(statuslineKey('{"session_id":"ab-1","cost":{"total_cost_usd":0.25,"x":1}}'), 'ab-1 0.25');
  assert.equal(statuslineKey('{"session_id": "ab-1", "cost": {"total_cost_usd":  1.5e-3 }}'), 'ab-1 1.5e-3');
  assert.equal(statuslineKey('{"cost":{"total_cost_usd":1}}'), null);
  assert.equal(statuslineKey('{"session_id":"../x","cost":{"total_cost_usd":1}}'), null);
});

function installed() {
  const dir = project();
  const bin = path.join(dir, '.leashr', 'bin');
  fs.mkdirSync(bin);
  for (const name of ['cap.js', 'events.js']) fs.copyFileSync(path.join(SCRIPTS, name), path.join(bin, name));
  fs.writeFileSync(path.join(bin, 'statusline.sh'), fs.readFileSync(path.join(SCRIPTS, 'statusline.sh'), 'utf8').replace(/\r\n/g, '\n'));
  return dir;
}

const statusInput = (session, cost, duration) => JSON.stringify({ session_id: session, cost: { total_cost_usd: cost, total_duration_ms: duration }, model: { id: 'm' }, workspace: {} });
function statusline(dir, input, env = {}) {
  const { STATUS_LINE } = require('../../lsh-init/scripts/init.js');
  return spawnSync(SH, ['-c', STATUS_LINE.command], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ...env } });
}

test('CA-38 statusline.sh starts Node only when the cost, the cap or the kill switch changed; the cache time is the heartbeat', { skip: !SH }, () => {
  const dir = installed();
  const state = path.join(capPaths(dir).sessions, 's1.json');
  const cache = path.join(capPaths(dir).sessions, 's1.line');
  const first = statusline(dir, statusInput('s1', 0.25, 100));
  assert.equal(first.stdout, 'leashr no cap | session $0.2500');
  assert.equal(fs.readFileSync(cache, 'utf8'), 's1 0.25\nleashr no cap | session $0.2500\n');
  const written = fs.readFileSync(state, 'utf8');
  const old = Date.now() - 60000;
  fs.utimesSync(cache, new Date(old), new Date(old));
  const before = JSON.parse(written).updated_at;
  // Same cost, later duration: no Node (the state file is not rewritten), same line, a fresh heartbeat.
  const second = statusline(dir, statusInput('s1', 0.25, 2100));
  assert.equal(second.stdout, 'leashr no cap | session $0.2500');
  assert.equal(fs.readFileSync(state, 'utf8'), written, 'Node did not run');
  assert.ok(fs.statSync(cache).mtimeMs > old + 30000, 'the cache was rewritten: heartbeat');
  assert.ok(readStates(dir).states.get('s1').updated_at > before + 30000 - 60000 && readStates(dir).states.get('s1').updated_at >= Date.now() - 5000, 'the cap reads the heartbeat');
  // Without Node on the PATH the statusline says Leashr is inactive here.
  assert.equal(statusline(dir, statusInput('s1', 0.25, 4100), { PATH: path.join(dir, 'none') }).stdout, 'leashr inactive: Node.js not found');
  // A new cost starts Node.
  assert.equal(statusline(dir, statusInput('s1', 0.5, 6100)).stdout, 'leashr no cap | session $0.5000');
  // A cap set since the last line starts Node too, even in the same second.
  fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), '{"version":1,"day_usd":10}');
  assert.match(statusline(dir, statusInput('s1', 0.5, 8100)).stdout, /^leashr today \$0\.5000\/\$10\.0000/);
  // A chained statusline always goes through Node, which runs it.
  fs.writeFileSync(path.join(dir, '.leashr', 'statusline-chain.json'), JSON.stringify({ command: 'echo mine', from: 'x' }));
  assert.match(statusline(dir, statusInput('s1', 0.5, 9100)).stdout, /^mine\n/);
});

test('CA-38 the cap reads the statusline cache time as the heartbeat of the session: a tool call passes the liveness check', () => {
  const dir = project({ 'cap.json': '{"version":1,"day_usd":10}' });
  const nano = toNano(1);
  const old = Date.now() - 120000;
  fs.writeFileSync(path.join(capPaths(dir).sessions, 's1.json'), JSON.stringify({ session: 's1', mission: null, total_nano: nano, by_day_nano: { [localDay(new Date())]: nano }, by_mission_nano: { '(none)': nano }, updated_at: old }));
  const guard = () => spawnSync(process.execPath, [CAP, 'guard', '--dir', dir], { input: JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }), encoding: 'utf8' });
  const stale = guard();
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /state_stale/);
  assert.equal(readStates(dir).states.get('s1').updated_at, old);
  fs.writeFileSync(path.join(capPaths(dir).sessions, 's1.line'), 's1 1\nleashr today $1/$10\n');
  assert.ok(readStates(dir).states.get('s1').updated_at > old);
  assert.equal(guard().status, 0, 'the statusline rewrote its cache without Node: the session is live');
});
