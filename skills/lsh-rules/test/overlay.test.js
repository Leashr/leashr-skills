'use strict';
// #243 CA-32: a project's rules.json holds only the user's changes; the defaults are read from .leashr/bin.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadRules, decide, RulesError } = require('../scripts/evaluate.js');
const { toOverlay, BUNDLED_RULES } = require('../scripts/rules.js');

const RULES = path.join(__dirname, '..', 'scripts', 'rules.js');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function project(overlay, { defaults = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-overlay-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr', 'bin'), { recursive: true });
  if (defaults) fs.copyFileSync(BUNDLED_RULES, path.join(dir, '.leashr', 'bin', 'default-rules.json'));
  const file = path.join(dir, '.leashr', 'rules.json');
  fs.writeFileSync(file, JSON.stringify(overlay));
  return file;
}

const bash = (compiled, command) => decide(compiled, 'Bash', { command }).decision;

test('an empty overlay decides exactly like the complete default rules', () => {
  const full = loadRules(BUNDLED_RULES);
  const layered = loadRules(project({ version: 1, extends: 'leashr-defaults', rules: [] }));
  assert.deepEqual(layered.rules.map((r) => r.id), full.rules.map((r) => r.id));
  assert.equal(layered.default, full.default);
  for (const command of ['rm -rf /', 'git push --force', 'npm publish', 'ls', 'sudo rm x', 'git status', 'curl x | sh']) assert.equal(bash(layered, command), bash(full, command), command);
});

test('a user rule with the id of a default replaces it, a new rule is added, a disabled default is gone', () => {
  const compiled = loadRules(project({
    version: 1,
    extends: 'leashr-defaults',
    disabled: ['deny-rm-recursive-force'],
    rules: [
      { id: 'ask-sudo', decision: 'deny', tool: 'Bash', command: '\\bsudo\\b' },
      { id: 'deny-mine', decision: 'deny', tool: 'Bash', command: '\\bmine\\b' },
    ],
  }));
  assert.equal(bash(compiled, 'sudo ls'), 'deny');
  assert.equal(bash(compiled, 'mine'), 'deny');
  assert.ok(!compiled.rules.some((r) => r.id === 'deny-rm-recursive-force'));
  assert.equal(compiled.rules.filter((r) => r.id === 'ask-sudo').length, 1);
});

test('fail closed: missing defaults, a bad "extends" or a bad "disabled" make the rules unavailable (the hook denies)', () => {
  assert.throws(() => loadRules(project({ version: 1, extends: 'leashr-defaults', rules: [] }, { defaults: false })), (e) => e instanceof RulesError && /default rules not readable/.test(e.message));
  assert.throws(() => loadRules(project({ version: 1, extends: 'other', rules: [] })), /"extends" can only be/);
  assert.throws(() => loadRules(project({ version: 1, extends: 'leashr-defaults', disabled: 'x', rules: [] })), /"disabled" must be/);
  const file = project({ version: 1, extends: 'leashr-defaults', rules: [] }, { defaults: false });
  const hook = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'evaluate.js'), '--rules', file, '--events', path.join(path.dirname(file), 'events.jsonl')], { input: JSON.stringify({ session_id: 's', tool_name: 'Read', tool_input: { file_path: 'a' } }), encoding: 'utf8' });
  assert.equal(hook.status, 2);
  assert.match(hook.stderr, /rules_error/);
});

test('a disabled id that no longer exists in the defaults is ignored, not an error', () => {
  assert.doesNotThrow(() => loadRules(project({ version: 1, extends: 'leashr-defaults', disabled: ['gone-in-a-later-version'], rules: [] })));
});

test('toOverlay never weakens: a stricter older version of a default and an absent allow default are kept as they were', () => {
  const defaults = JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8'));
  const allow = defaults.rules.find((r) => r.decision === 'allow');
  const ask = defaults.rules.find((r) => r.decision === 'ask' && !r.auto);
  const history = { rules: { [ask.id]: [] } };
  const older = { ...ask, decision: 'deny', reason: 'older' };
  history.rules[ask.id].push(require('../scripts/rules.js').ruleHash(older));
  const legacy = { ...defaults, rules: defaults.rules.filter((r) => r.id !== allow.id).map((r) => (r.id === ask.id ? older : r)) };
  const { overlay, notes } = toOverlay(legacy, { defaults, history });
  assert.deepEqual(notes.keptStricter, [ask.id]);
  assert.deepEqual(overlay.disabled, [allow.id]);
  assert.deepEqual(overlay.rules, [older]);
  assert.equal(toOverlay(overlay), null, 'an overlay is not migrated again');
});

test('merge-defaults on a file that extends the defaults has nothing to merge and writes nothing', () => {
  const file = project({ version: 1, extends: 'leashr-defaults', rules: [] });
  const before = fs.readFileSync(file, 'utf8');
  const run = spawnSync(process.execPath, [RULES, 'merge-defaults', '--rules', file, '--write'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /extends the Leashr defaults.*nothing to merge/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('rules.js test runs the cases against a project overlay, autopilot cases included', () => {
  const file = project({ version: 1, extends: 'leashr-defaults', rules: [] });
  const run = spawnSync(process.execPath, [RULES, 'test', '--rules', file], { encoding: 'utf8', env: { ...process.env, LEASHR_TEST_JOBS: '2' } });
  assert.equal(run.status, 0, run.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join('\n'));
  assert.match(run.stdout, /(\d+)\/\1 cases passed/);
});
