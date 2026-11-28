'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { prove, table, exitCode } = require('../scripts/prove.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'prove.js');
const node = JSON.stringify(process.execPath);

function project(status = 'approved') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-prove-'));
  fs.writeFileSync(path.join(dir, 'ok.js'), 'console.log("all good")\n');
  fs.writeFileSync(path.join(dir, 'ko.js'), 'console.error("expected 6, got 7"); process.exit(1)\n');
  const prd = `---
status: ${status}
---

# Demo

## Goal

Demo.

## Out of scope

- Nothing.

## Acceptance criteria

- **CA-01** Passes. Verify: \`${node} ok.js\`
- **CA-02** Fails. Verify: \`${node} ko.js\`
- **CA-03** Same command as CA-01. Verify: \`${node} ok.js\`
- **CA-04** Checked by eye. Verify: manual, open the page and read the title
- **CA-05** Retired.

## Phases

| Phase | Criteria | Tier |
|---|---|---|
| P1 Core | CA-01, CA-02 | standard |
| P2 Rest | CA-03, CA-04 | fast |
`;
  fs.writeFileSync(path.join(dir, 'prd.md'), prd);
  return dir;
}

test('each CA gets pass, fail or unproved; a shared command runs once; retired CA are skipped', () => {
  const dir = project();
  const report = prove(path.join(dir, 'prd.md'), { cwd: dir });
  const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId), ['CA-01', 'CA-02', 'CA-03', 'CA-04']);
  assert.equal(byId['CA-01'].status, 'pass');
  assert.equal(byId['CA-02'].status, 'fail');
  assert.equal(byId['CA-02'].exit, 1);
  assert.match(byId['CA-02'].output, /expected 6, got 7/);
  assert.equal(byId['CA-03'].shared, true);
  assert.equal(byId['CA-04'].status, 'unproved');
  assert.match(byId['CA-04'].reason, /manual check: open the page/);
  assert.deepEqual(report.summary, { pass: 2, fail: 1, unproved: 1, denied: 0 });
  assert.equal(exitCode(report.summary), 1);
  assert.equal(report.prd, 'prd.md');
  assert.match(report.prd_sha256, /^[0-9a-f]{64}$/);
});

test('--phase and --only narrow the run; unproved alone gives exit 3', () => {
  const dir = project();
  const p2 = prove(path.join(dir, 'prd.md'), { cwd: dir, phase: 'P2' });
  assert.deepEqual(p2.results.map((r) => r.id), ['CA-03', 'CA-04']);
  assert.equal(exitCode(p2.summary), 3);
  const one = prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-01'] });
  assert.equal(exitCode(one.summary), 0);
  assert.throws(() => prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-09'] }), /no criterion matches/);
});

test('a draft PRD is refused unless --allow-draft: its commands were not approved by the user', () => {
  const dir = project('draft');
  assert.throws(() => prove(path.join(dir, 'prd.md'), { cwd: dir }), /not approved/);
  assert.equal(prove(path.join(dir, 'prd.md'), { cwd: dir, allowDraft: true }).summary.pass, 2);
});

test('a command over the timeout fails with the reason', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'slow.js'), 'setTimeout(() => {}, 5000)\n');
  const text = fs.readFileSync(path.join(dir, 'prd.md'), 'utf8').replace('ok.js`\n- **CA-02**', 'slow.js`\n- **CA-02**');
  fs.writeFileSync(path.join(dir, 'prd.md'), text);
  const r = prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-01'], timeoutMs: 300 });
  assert.equal(r.results[0].status, 'fail');
  assert.match(r.results[0].reason, /timed out after 300 ms/);
});

test('installed Leashr rules gate every command: deny is not run, ask is left unproved, a broken hook fails closed', () => {
  const dir = project();
  const bin = path.join(dir, '.leashr', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // Fake rules hook: denies ko.js, asks for ok.js.
  fs.writeFileSync(path.join(bin, 'evaluate.js'), `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const c=JSON.parse(s).tool_input.command;
if(c.includes('ko.js')){process.stderr.write('Leashr blocked this Bash call (rule deny-ko)');process.exit(2)}
if(c.includes('ok.js'))process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'ask',permissionDecisionReason:'rule ask-ok'}}));});\n`);
  fs.writeFileSync(path.join(dir, 'ran.txt'), '');
  const report = prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-01', 'CA-02'] });
  assert.equal(report.results[0].status, 'unproved');
  assert.match(report.results[0].reason, /rule ask-ok/);
  assert.equal(report.results[1].status, 'denied');
  assert.match(report.results[1].reason, /deny-ko/);
  assert.equal(exitCode(report.summary), 1);
  fs.writeFileSync(path.join(bin, 'evaluate.js'), 'process.exit(7)\n');
  assert.equal(prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-01'] }).results[0].status, 'denied');
});

test('a test runner that exits 0 after reporting zero tests fails', () => {
  const dir = project();
  for (const [file, line] of [['zero-node.js', 'ℹ tests 0'], ['zero-tap.js', '# tests 0'], ['zero-jest.js', 'Tests:       0 total']]) {
    fs.writeFileSync(path.join(dir, file), `console.log(${JSON.stringify(line)})\n`);
    fs.writeFileSync(path.join(dir, 'prd.md'), fs.readFileSync(path.join(dir, 'prd.md'), 'utf8').replace(/(\*\*CA-01\*\* Passes\. Verify: `)[^`]+`/, `$1${node} ${file}\``));
    const r = prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-01'] });
    assert.equal(r.results[0].exit, 0);
    assert.equal(r.results[0].status, 'fail', file);
    assert.match(r.results[0].reason, /no test ran/);
  }
  fs.writeFileSync(path.join(dir, 'one.js'), "console.log('ℹ tests 1')\n");
  fs.writeFileSync(path.join(dir, 'prd.md'), fs.readFileSync(path.join(dir, 'prd.md'), 'utf8').replace(/(\*\*CA-01\*\* Passes\. Verify: `)[^`]+`/, `$1${node} one.js\``));
  assert.equal(prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-01'] }).results[0].status, 'pass');
});

test('secrets in command output are masked', () => {
  const dir = project();
  const token = ['ghp', 'A'.repeat(36)].join('_');
  fs.writeFileSync(path.join(dir, 'ko.js'), `console.error("API_KEY=abc123 ${token}"); process.exit(1)\n`);
  const r = prove(path.join(dir, 'prd.md'), { cwd: dir, only: ['CA-02'] });
  assert.ok(!r.results[0].output.includes(token));
  assert.ok(!r.results[0].output.includes('abc123'));
});

test('CLI: markdown table, --out, journal event, exit codes', () => {
  const dir = project();
  const r = spawnSync(process.execPath, [SCRIPT, 'run', 'prd.md', '--cwd', dir, '--out', 'proof/p.json'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /\| CA-02 \| P1 \| FAIL \|/);
  assert.match(r.stdout, /2 pass, 1 fail, 1 unproved, 0 denied/);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'proof', 'p.json'), 'utf8'));
  assert.equal(table(saved).split('\n').filter((l) => l.startsWith('| CA-')).length, 4);
  const day = fs.readdirSync(path.join(dir, '.mission', 'events'))[0];
  const ev = JSON.parse(fs.readFileSync(path.join(dir, '.mission', 'events', day), 'utf8').trim().split('\n').pop());
  assert.equal(ev.type, 'prove.result');
  assert.equal(ev.fail, 1);
  const t = spawnSync(process.execPath, [SCRIPT, 'table', path.join(dir, 'proof', 'p.json')], { encoding: 'utf8' });
  assert.equal(t.status, 0);
  assert.equal(spawnSync(process.execPath, [SCRIPT, 'run'], { encoding: 'utf8' }).status, 2);
});
