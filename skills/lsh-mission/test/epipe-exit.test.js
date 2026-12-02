'use strict';
// CLIs that end with an immediate process.exit() after writing: with stdout closed early they must still print no trace and
// keep their normal exit code. Measured on Windows (Node 24.14) and Linux (Docker node:24, 24.22.3): no EPIPE, before and after
// the listener, so this guards against a regression rather than proving the fix (see epipe.test.js for the CLIs that did crash).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SKILLS = process.env.EPIPE_SKILLS_DIR || path.join(__dirname, '..', '..');
const script = (skill, file) => path.join(SKILLS, skill, 'scripts', file);

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-epipe-exit-'));
  created.push(dir);
  return dir;
};
const withAgents = () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.leashr'));
  fs.writeFileSync(path.join(dir, '.leashr', 'agents.json'), '{"version":1,"agents":{"dev":{"tier":"standard"}}}');
  return dir;
};
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
// The first 20 bundled cases: the same CLI path and output format as the whole table (replayed by lsh-rules' own tests),
// with 20 hook processes instead of one per case of the table.
const someCases = () => {
  const file = path.join(tmp(), 'cases.json');
  const { cases } = JSON.parse(fs.readFileSync(script('lsh-rules', 'cases.json'), 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ cases: cases.slice(0, 20) }));
  return file;
};

const CLIS = [
  ['cap.js status', script('lsh-cap', 'cap.js'), () => ['status', '--dir', tmp()]],
  ['rules.js test', script('lsh-rules', 'rules.js'), () => ['test', '--cases', someCases()]],
  ['report.js', script('lsh-cost', 'report.js'), () => ['--dir', tmp()]],
  ['agents.js list', script('lsh-agents', 'agents.js'), () => ['list', '--dir', withAgents()]],
  ['init.js', script('lsh-init', 'init.js'), () => ['--target', tmp()]],
];

function closedStdout(file, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.destroy();
    child.stdin.end();
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

for (const [name, file, argv] of CLIS) {
  test(`${name}: stdout closed early gives no trace and the normal exit code`, async () => {
    const expected = spawnSync(process.execPath, [file, ...argv()], { env, encoding: 'utf8' });
    assert.ok(expected.stdout.length > 0, 'the command must print something for this test to mean anything');
    const closed = await closedStdout(file, argv());
    assert.doesNotMatch(closed.stderr, /EPIPE|at .*\.js:\d+/);
    assert.equal(closed.status, expected.status);
  });
}
