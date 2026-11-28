'use strict';
// A consumer that closes stdout early (`... | head -1`) must not crash a CLI with an EPIPE trace:
// the command finishes its work and exits with the code it would have had with a reader.
// Replay against the pre-fix scripts: EPIPE_SKILLS_DIR=<dir of an older skills/> node --test skills/lsh-mission/test/epipe.test.js
// Only CLIs that keep the event loop alive after writing can show EPIPE here: cap status, rules test, report, agents list and
// init end with an immediate process.exit(), which hides the error on Windows (not reproducible, so not tested).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SKILLS = process.env.EPIPE_SKILLS_DIR || path.join(__dirname, '..', '..');
const script = (skill, file) => path.join(SKILLS, skill, 'scripts', file);

const CLIS = [
  ['mission.js start', script('lsh-mission', 'mission.js'), (d) => ['start', 'epipe', '--dir', d]],
  ['learn.js analyze', script('lsh-learn', 'learn.js'), (d) => ['analyze', '--dir', d]],
  ['quota.js', script('lsh-quota', 'quota.js'), (d) => ['--dir', d]],
  ['audit.js --summary', script('lsh-audit', 'audit.js'), (d) => ['--dir', d, '--summary']],
];

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});
const project = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-epipe-'));
  created.push(dir);
  return dir;
};
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

function closedStdout(file, args, { input = '', nodeArgs = [] } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, file, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.destroy();
    child.stdin.end(input);
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

for (const [name, file, argv] of CLIS) {
  test(`${name}: stdout closed early gives no trace and the normal exit code`, async () => {
    const expected = spawnSync(process.execPath, [file, ...argv(project())], { env, encoding: 'utf8' });
    assert.ok(expected.stdout.length > 0, 'the command must print something for this test to mean anything');
    const closed = await closedStdout(file, argv(project()));
    assert.equal(closed.stderr, '');
    assert.equal(closed.status, expected.status);
  });
}

test('mission.js start leaves a consistent state when stdout is closed', async () => {
  const dir = project();
  const closed = await closedStdout(script('lsh-mission', 'mission.js'), ['start', 'epipe', '--dir', dir]);
  assert.equal(closed.status, 0);
  const shown = spawnSync(process.execPath, [script('lsh-mission', 'mission.js'), 'show', '--dir', dir], { env, encoding: 'utf8' });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /epipe/);
});

// Governance hook: a refusal is code 2 whatever happens to stdout.
const CAP = script('lsh-cap', 'cap.js');
const TOOL = JSON.stringify({ session_id: 's1', tool_name: 'Read', tool_input: { file_path: 'src/a.js' }, tool_use_id: 'toolu_1' });

function killed() {
  const dir = project();
  assert.equal(spawnSync(process.execPath, [CAP, 'kill', '--dir', dir, '--reason', 'stop now'], { env, encoding: 'utf8' }).status, 0);
  return dir;
}

function stdoutError() {
  const file = path.join(project(), 'stdout-error.js');
  fs.writeFileSync(file, "setTimeout(() => process.stdout.emit('error', Object.assign(new Error('fake EIO'), { code: 'EIO' })), 500);\n");
  return file;
}

test('cap.js guard: a refusal with stdout closed stays code 2 with the reason on stderr', async () => {
  const closed = await closedStdout(CAP, ['guard', '--dir', killed()], { input: TOOL });
  assert.equal(closed.status, 2);
  assert.match(closed.stderr, /blocked/);
  assert.doesNotMatch(closed.stderr, /EPIPE/);
});

test('cap.js guard: a refusal stays code 2 when stdout fails with something other than EPIPE', async () => {
  const closed = await closedStdout(CAP, ['guard', '--dir', killed()], { input: TOOL, nodeArgs: ['--require', stdoutError()] });
  assert.equal(closed.status, 2);
});

// Mission cap already reached: a main-session Claude Code call gets the stop (continue:false, exit 0), a Codex call
// its JSON refusal (exit 0). Both live on stdout: if stdout fails, the refusal falls back to code 2.
function capReached() {
  const dir = project();
  fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.mission'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'm1' }));
  fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), JSON.stringify({ version: 1, mission_usd: 0.01 }));
  fs.writeFileSync(path.join(dir, '.leashr', 'state', 'sessions', 'earlier.json'), JSON.stringify({ session: 'earlier', total_nano: 50000000, by_day_nano: {}, by_mission_nano: { m1: 50000000 }, updated_at: Date.now() }));
  return dir;
}
const CODEX_TOOL = fs.readFileSync(path.join(SKILLS, 'lsh-cap', 'test', 'fixtures', 'codex', 'PreToolUse.json'), 'utf8');

test('cap.js guard: the stop is a JSON refusal with exit 0 when stdout works (control)', () => {
  const run = spawnSync(process.execPath, [CAP, 'guard', '--dir', capReached()], { env, input: TOOL, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).continue, false);
});

for (const [name, input] of [['Claude Code stop (continue:false)', TOOL], ['Codex JSON refusal', CODEX_TOOL]]) {
  test(`cap.js guard: ${name} with stdout closed falls back to code 2`, async () => {
    const closed = await closedStdout(CAP, ['guard', '--dir', capReached()], { input });
    assert.equal(closed.status, 2);
    assert.match(closed.stderr, /cap rule cap-mission/);
    assert.doesNotMatch(closed.stderr, /EPIPE/);
  });

  test(`cap.js guard: ${name} with a stdout error other than EPIPE falls back to code 2`, async () => {
    const closed = await closedStdout(CAP, ['guard', '--dir', capReached()], { input, nodeArgs: ['--require', stdoutError()] });
    assert.equal(closed.status, 2);
    assert.match(closed.stderr, /fake EIO/);
  });
}

test('cap.js guard: a stdout error other than EPIPE exits non-zero', async () => {
  const closed = await closedStdout(CAP, ['guard', '--dir', project()], { input: TOOL, nodeArgs: ['--require', stdoutError()] });
  assert.notEqual(closed.status, 0);
  assert.match(closed.stderr, /fake EIO/);
});

test('mission.js: a stdout error other than EPIPE still crashes loudly', async () => {
  const closed = await closedStdout(script('lsh-mission', 'mission.js'), ['show', '--dir', project()], { nodeArgs: ['--require', stdoutError()] });
  assert.notEqual(closed.status, 0);
  assert.match(closed.stderr, /fake EIO/);
});
