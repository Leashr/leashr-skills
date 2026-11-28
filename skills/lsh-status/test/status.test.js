'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { buildStatus, formatStatus, main } = require('../scripts/status.js');
const { localDay } = require('../scripts/events.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'status.js');
const NOW = '2026-11-26T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const ago = (minutes) => new Date(NOW_MS - minutes * 60000).toISOString();
// Fake token, built at run time so the secret scanner of the repository does not flag the test itself.
const SECRET = ['ghp', 'abcdefgh1234567890'].join('_');

function project(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-status-'));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`);
  }
  return dir;
}

const jsonl = (events) => `${events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n')}\n`;
const dayFile = `.mission/events/${localDay(new Date(NOW_MS))}.jsonl`;

function fullProject() {
  return project({
    '.mission/current.json': { mission: 'billing-fix', title: 'Fix billing', started_at: ago(120) },
    '.mission/sessions/s1.json': { session: 's1', mission: 'billing-fix', bound_at: ago(110) },
    '.leashr/cap.json': { version: 1, mission_usd: 1, day_usd: null },
    [dayFile]: jsonl([
      { ts: ago(120), mission: 'billing-fix', type: 'mission.started', source: 'lsh-mission' },
      { ts: ago(110), mission: 'billing-fix', type: 'mission.session', session: 's1' },
      { ts: ago(100), mission: 'billing-fix', type: 'cost.request', session: 's1', request_id: 'r1', cost_usd_est: 0.1 },
      { ts: ago(90), mission: 'billing-fix', type: 'cost.request', session: 's1', request_id: 'r2', cost_usd_est: 0.2 },
      { ts: ago(90), mission: 'billing-fix', type: 'cost.request', session: 's1', request_id: 'r2', cost_usd_est: 0.2 },
      { ts: ago(80), mission: 'other', type: 'cost.request', session: 's1', request_id: 'r3', cost_usd_est: 0.05 },
      { ts: ago(70), mission: 'alpha', type: 'cost.request', session: 's9', request_id: 'r4', cost_usd_est: 0.4 },
      { ts: ago(60), mission: 'billing-fix', type: 'guard.denied', rule: 'deny-git-force-push', tool: 'Bash', target: `git push --force https://x:${SECRET}@github.com/o/r` },
      { ts: ago(50), mission: 'billing-fix', type: 'guard.denied', rule: 'deny-git-force-push', tool: 'Bash', target: 'git push --force origin main' },
      { ts: ago(45), mission: 'billing-fix', type: 'guard.asked', rule: 'ask-publish-package', tool: 'Bash', target: 'npm publish' },
      { ts: ago(40), mission: 'billing-fix', type: 'cap.reached', rule: 'cap-mission', tool: 'Bash' },
      { ts: ago(30), mission: 'billing-fix', type: 'tool.failed', tool: 'Bash', target: 'npm test', exit_code: 1 },
      { ts: ago(20), mission: 'billing-fix', type: 'tool.failed', tool: 'Bash', target: 'npm  test', exit_code: 1 },
      { ts: ago(10), mission: 'billing-fix', type: 'tool.failed', tool: 'Bash', target: 'npm test', exit_code: 2 },
      { ts: ago(10), mission: 'billing-fix', type: 'tool.failed', tool: 'Bash', target: 'ls nope', exit_code: 2 },
      { ts: ago(5), mission: 'alpha', type: 'guard.denied', rule: 'deny-env-read', tool: 'Read', target: '.env' },
      { ts: ago(60 * 30), mission: 'billing-fix', type: 'guard.denied', rule: 'old-rule', tool: 'Bash', target: 'old' },
      'not json',
    ]),
  });
}

test('recap of the current mission: cost against the cap, refusals, asks and loops in the window', () => {
  const dir = fullProject();
  const report = buildStatus(dir, { now: NOW_MS });
  assert.equal(report.mission.scope, 'billing-fix');
  assert.equal(report.mission.from, 'current');
  assert.equal(report.mission.sessions_bound, 1);
  // r2 is counted once; r3 says "other" but its session s1 is bound to billing-fix.
  assert.equal(report.cost.signal, true);
  assert.equal(report.cost.mission.requests, 3);
  assert.ok(Math.abs(report.cost.mission.usd - 0.35) < 1e-9);
  assert.equal(report.cost.mission.cap_usd, 1);
  assert.ok(Math.abs(report.cost.mission.used_ratio - 0.35) < 1e-9);
  assert.equal(report.cost.day.cap_usd, null);
  assert.deepEqual(report.blocked.blocks.map((g) => [g.type, g.rule, g.count]), [['guard.denied', 'deny-git-force-push', 2], ['cap.reached', 'cap-mission', 1]]);
  assert.deepEqual(report.blocked.asks.map((g) => [g.rule, g.count]), [['ask-publish-package', 1]]);
  assert.deepEqual(report.blocked.repeated_failures.map((f) => [f.target, f.count, f.last_exit_code]), [['npm test', 3, 2]]);
  assert.deepEqual(report.other_missions.map((m) => m.mission), ['alpha']);
  assert.equal(report.journal.unparsable, 1);
  const text = formatStatus(report);
  assert.match(text, /Mission: billing-fix "Fix billing" \(current/);
  assert.match(text, /mission billing-fix: \$0\.3500 over 3 request\(s\), cap \$1\.0000, 35% used/);
  assert.match(text, /guard\.denied deny-git-force-push x2/);
  assert.match(text, /failing in a loop \(3\+\): Bash npm test x3/);
  assert.match(text, /1 UNPARSABLE line/);
  assert.doesNotMatch(text, /old-rule/);
});

test('secrets in a journal target never reach the output', () => {
  const dir = project({
    '.mission/current.json': { mission: 'm' },
    [dayFile]: jsonl([{ ts: ago(1), mission: 'm', type: 'guard.denied', rule: 'r', tool: 'Bash', target: `curl -H "Authorization: Bearer ${SECRET}" x` }]),
  });
  for (const args of [[], ['--json']]) {
    let text = '';
    assert.equal(main(['--dir', dir, '--now', NOW, ...args], (t) => { text += t; }), 0);
    assert.ok(!text.includes(SECRET), text);
    assert.match(text, /REDACTED/);
  }
});

test('no cost signal: cost is n/a, never $0', () => {
  const dir = project({ '.mission/current.json': { mission: 'm' }, [dayFile]: jsonl([{ ts: ago(1), mission: 'm', type: 'mission.started' }]) });
  const report = buildStatus(dir, { now: NOW_MS });
  assert.equal(report.cost.signal, false);
  const text = formatStatus(report);
  assert.match(text, /n\/a: no cost\.request event/);
  assert.doesNotMatch(text, /\$0\.0000/);
});

test('empty project: no mission, nothing blocked, no journal', () => {
  const dir = project();
  const text = formatStatus(buildStatus(dir, { now: NOW_MS }));
  assert.match(text, /Mission: none current/);
  assert.match(text, /Kill switch: off/);
  assert.match(text, /nothing refused, asked or failing in a loop/);
  assert.match(text, /Journal: 0 day file\(s\), 0 event\(s\)/);
});

test('broken files are reported as unknown, the recap still prints', () => {
  const dir = project({ '.mission/current.json': '{nope', '.leashr/cap.json': '{nope', '.leashr/kill.json': { on: 'yes' } });
  const text = formatStatus(buildStatus(dir, { now: NOW_MS }));
  assert.match(text, /Mission: unknown \(\.mission\/current\.json not valid JSON/);
  assert.match(text, /Kill switch: unknown \(\.leashr\/kill\.json has no boolean "on"\)/);
  assert.match(text, /caps: unknown \(\.leashr\/cap\.json not valid JSON/);
});

test('kill switch on is shown first-class', () => {
  const dir = project({ '.leashr/kill.json': { on: true, reason: 'runaway loop' } });
  assert.match(formatStatus(buildStatus(dir, { now: NOW_MS })), /Kill switch: ON \(runaway loop\): every tool call is refused/);
});

test('--mission looks at another mission; learn.json min_failures is honoured', () => {
  const dir = fullProject();
  fs.writeFileSync(path.join(dir, '.leashr', 'learn.json'), JSON.stringify({ version: 1, min_failures: 4 }));
  const report = buildStatus(dir, { mission: 'alpha', now: NOW_MS });
  assert.equal(report.mission.from, 'option');
  assert.equal(report.cost.mission.requests, 1);
  assert.deepEqual(report.blocked.blocks.map((g) => g.rule), ['deny-env-read']);
  assert.equal(report.blocked.min_failures, 4);
  assert.equal(buildStatus(dir, { now: NOW_MS }).blocked.repeated_failures.length, 0);
});

test('a loop is one session repeating the same failure; interrupted calls do not count (as lsh-learn)', () => {
  const failed = (minute, session, extra = {}) => ({ ts: ago(minute), mission: 'm', type: 'tool.failed', session, tool: 'Bash', target: 'npm test', exit_code: 1, ...extra });
  const dir = project({
    '.mission/current.json': { mission: 'm' },
    [dayFile]: jsonl([
      failed(9, 'a', { interrupted: true }), failed(8, 'a', { interrupted: true }), failed(7, 'a', { interrupted: true }),
      failed(6, 'b'), failed(5, 'c'), failed(4, 'd'),
      failed(3, 'e'), failed(2, 'e'), failed(1, 'e'),
    ]),
  });
  assert.deepEqual(buildStatus(dir, { now: NOW_MS }).blocked.repeated_failures.map((f) => [f.session, f.count]), [['e', 3]]);
});

test('--mission still shows its scope when current.json is broken', () => {
  const dir = fullProject();
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), '{nope');
  const text = formatStatus(buildStatus(dir, { mission: 'alpha', now: NOW_MS }));
  assert.match(text, /Mission: alpha \(not the current mission\)/);
  assert.match(text, /Current mission unknown \(\.mission\/current\.json not valid JSON/);
});

test('--window widens the period', () => {
  const dir = fullProject();
  const rules = buildStatus(dir, { window: '2d', now: NOW_MS }).blocked.blocks.map((g) => g.rule);
  assert.ok(rules.includes('old-rule'));
});

function snapshot(dir) {
  const entries = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else entries.push(`${path.relative(dir, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${fs.statSync(full).mtimeMs}`);
    }
  };
  walk(dir);
  return entries.sort();
}

test('read only: the project is byte for byte the same after a run (CLI, text and JSON)', () => {
  const dir = fullProject();
  const before = snapshot(dir);
  for (const extra of [[], ['--json']]) {
    const run = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--now', NOW, ...extra], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    if (extra.length) assert.equal(JSON.parse(run.stdout).mission.scope, 'billing-fix');
  }
  assert.deepEqual(snapshot(dir), before);
});

test('bad arguments exit 1 with the usage', () => {
  for (const args of [['--window', '0h'], ['--window', 'soon'], ['--now', 'x'], ['--bogus'], ['--dir']]) {
    const run = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1, args.join(' '));
    assert.match(run.stderr, /Usage: status\.js/);
  }
});
