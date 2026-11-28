'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compileRules, decide, endsWithAssignment } = require('../scripts/evaluate.js');
const { BUNDLED_RULES } = require('../scripts/rules.js');
const { readProjectEvents } = require('../scripts/events.js');

const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
const judge = (command) => decide(compiled, 'Bash', { command }).decision;
const argvJudge = (command) => decide(compiled, 'shell', { command }).decision;

// Principle: no limit of the analysis may weaken a refusal. Each limit is tested below it, at it, above it and at
// ten times it, with the dangerous command placed after the limit. Limits of the evaluator: the pieces of a command
// (MAX_TARGETS = 1000, past it the answer is at least ask). The window of the quote mask (was 512 characters), the
// number of wrappers (was 200) and of heredocs (was 100) are gone: they are read without limit, in linear time.
const DANGER = 'git push -f';

test('limit: the name before ="..." is read whole, whatever its length, and a shorter or longer one is judged the same', () => {
  for (const length of [1, 255, 511, 512, 513, 600, 5120]) {
    const name = `A${'1'.repeat(length)}`;
    assert.equal(judge(`${name}="${DANGER}"; $${name}`), 'deny', `name of ${length + 1}`);
    assert.equal(judge(`export  ${' '.repeat(length)}${name}="${DANGER}"; $${name}`), 'deny', `export, ${length} spaces`);
    assert.equal(judge(`declare -x${' '.repeat(length + 1)}${name}="${DANGER}"; $${name}`), 'deny', `declare, ${length} spaces`);
  }
});

test('limit: endsWithAssignment is the regular expression it replaces', () => {
  const ASSIGNMENT = /(?:^|[\s;&|(])(?:(?:export|local|declare)\s+(?:-\w+\s+)?)?[A-Za-z_]\w*=$/;
  const pieces = ['A', 'b1', '9', ' ', '  ', '\t', ';', '&', '|', '(', '=', '-x', '-', 'export', 'local', 'declare', 'exportx', 'xexport', '$', '"', '_'];
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let n = 0; n < 20000; n += 1) {
    let text = '';
    for (let i = Math.floor(random() * 9) + 1; i > 0; i -= 1) text += pieces[Math.floor(random() * pieces.length)];
    if (random() < 0.7) text += '=';
    assert.equal(endsWithAssignment(text, text.length), ASSIGNMENT.test(text), JSON.stringify(text));
  }
});

test('limit: wrappers, 200 is no longer a limit; the dangerous one comes after', () => {
  for (const count of [1, 199, 200, 201, 2000, 20000]) {
    assert.equal(judge(`env${' -u sh'.repeat(count)} sh -c '${DANGER}'`), 'deny', `env, ${count}`);
    assert.equal(judge(`sudo${' -u sh'.repeat(count)} sh -c '${DANGER}'`), 'deny', `sudo, ${count}`);
    assert.equal(judge(`${"eval 'true'; ".repeat(count)}eval '${DANGER}'`), 'deny', `eval, ${count}`);
    assert.equal(argvJudge(['env', ...Array(count).fill(['-u', 'sh']).flat(), 'sh', '-c', DANGER]), 'deny', `argv env, ${count}`);
  }
});

test('limit: heredocs, 100 is no longer a limit; their text stays text and a command after them is judged', () => {
  for (const count of [1, 99, 100, 101, 1000]) {
    const text = Array.from({ length: count }, (_, i) => `cat <<T${i}\n${DANGER}\nT${i}\n`).join('');
    assert.notEqual(judge(text), 'deny', `text only, ${count}`);
    assert.equal(judge(`${text}${DANGER}`), 'deny', `command after, ${count}`);
    assert.equal(judge(`${text}bash <<X\n${DANGER}\nX\n`), 'deny', `bash heredoc after, ${count}`);
  }
});

test('limit: past 1000 pieces the answer is at least ask, never defer, and deny stays deny', () => {
  for (const pieces of [10, 998, 999, 1000, 1001, 2000, 10000]) {
    const filler = Array.from({ length: pieces }, (_, i) => `echo ${i}`).join('; ');
    const verdict = judge(`${filler}; ${DANGER}`);
    assert.ok(verdict === 'deny' || verdict === 'ask', `${pieces} pieces: ${verdict}`);
    if (pieces <= 998) assert.equal(verdict, 'deny', `${pieces} pieces`);
    assert.equal(judge(`${DANGER}; ${filler}`), 'deny', `deny first, ${pieces}`);
    const benign = judge(filler);
    assert.ok(pieces <= 998 ? benign !== 'ask' : benign === 'ask', `benign, ${pieces}: ${benign}`);
  }
});

test('limit: the audit says why when the analysis limit is exceeded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-limit-'));
  try {
    fs.mkdirSync(path.join(dir, '.leashr'));
    fs.copyFileSync(BUNDLED_RULES, path.join(dir, '.leashr', 'rules.json'));
    const command = Array.from({ length: 1500 }, (_, i) => `echo ${i}`).join('; ');
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'evaluate.js'), '--project', dir], {
      input: JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"permissionDecision":"ask"/);
    const [event] = readProjectEvents(dir).events;
    assert.equal(event.rule, 'analysis-limit');
    assert.equal(event.decision, 'ask');
    assert.match(event.reason, /Analysis limit exceeded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limit: a danger hidden in a wrapper after the limit is stopped by analysis-limit, not by reading the whole command', () => {
  const wrapped = (count) => Array.from({ length: count }, (_, i) => `bash -c 'echo ${i}'`).join('; ');
  for (const count of [1, 250, 499, 500, 501, 1001, 10000]) {
    const result = decide(compiled, 'Bash', { command: `${wrapped(count)}; bash -c '${DANGER}'` });
    if (count <= 250) assert.equal(result.decision, 'deny', `${count} wrappers`);
    else if (count < 1001) assert.ok(['deny', 'ask'].includes(result.decision), `${count} wrappers: ${result.decision}`);
    else {
      assert.equal(result.decision, 'ask', `${count} wrappers`);
      assert.equal(result.rule, 'analysis-limit', `${count} wrappers`);
    }
  }
  const alone = decide(compiled, 'Bash', { command: `bash -c '${DANGER}'` });
  assert.equal(alone.decision, 'deny');
  assert.notEqual(alone.rule, 'analysis-limit');
});

// A read tool's include list is spread into push(): 150 000 entries overflowed the call stack (RangeError).
test('limit: 150 000 include entries of a read tool are judged without a stack overflow', () => {
  const include = new Array(150000).fill('src/a.js');
  assert.equal(decide(compiled, 'Read', { include }).decision, 'defer');
});
