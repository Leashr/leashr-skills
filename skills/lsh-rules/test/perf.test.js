'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { compileRules, decide } = require('../scripts/evaluate.js');
const { BUNDLED_RULES } = require('../scripts/rules.js');

const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));

// A fixed millisecond limit measures the runner, not the code: shared CI runners are 2x to 3x slower than a laptop and
// vary from run to run. The property worth proving is relative, so each input is measured at a base size and at SCALE
// times that size in the same run, and the cost must grow about linearly (4x for a linear analysis, 16x for a
// quadratic one, far more for a ReDoS). Each measure is the median of SAMPLES runs after a warm-up.
const SCALE = 4;
const SAMPLES = 5;
// Linear growth gives about 4; quadratic gives 16. 9 leaves room for cache and GC effects without hiding a quadratic.
const MAX_RATIO = 9;
// Below this, a measure is timer and scheduler noise: the base is not allowed to be smaller than this in the ratio.
const NOISE_FLOOR_MS = 2;
// Safety net far above any runner slowdown, still well under the hook's 5 s timeout, which fails closed.
const CEILING_MS = 1000;

// Hostile inputs: a run of flags, spaces, unclosed quotes, repeated openers. The hook has a 5 s timeout and fails
// closed, so one slow judgment turns a normal command into a refusal; none may come close.
// n is the size multiplier: at SCALE the counts equal the ones this test used to run with in one shot.
const PATHOLOGICAL = {
  'bash and 10 000 -o': (n) => `bash${' -o'.repeat(2500 * n)}`,
  'bash and 36 -o': (n) => `bash${' -o'.repeat(9 * n)} -c 'x'`,
  'bash, 100 000 spaces then -c': (n) => `bash${' '.repeat(25000 * n)}-c`,
  'rm and 100 000 spaces': (n) => `rm${' '.repeat(25000 * n)}x`,
  'unclosed single quote': (n) => `bash -c '${'a '.repeat(6250 * n)}`,
  'unclosed double quote': (n) => `bash -c "${'a '.repeat(6250 * n)}`,
  'repeated unclosed single quotes': (n) => `bash -c '`.repeat(750 * n),
  'repeated unclosed double quotes': (n) => `sh -c "`.repeat(750 * n),
  'repeated eval quote': (n) => `eval '`.repeat(750 * n),
  'repeated $( and backticks': (n) => `$(`.repeat(2500 * n) + '`'.repeat(2500 * n),
  'repeated heredoc openers': (n) => 'cat <<a\n'.repeat(750 * n),
  'repeated heredoc openers to a shell': (n) => 'bash <<a\n'.repeat(750 * n),
  'repeated assignments': (n) => `A='' `.repeat(1250 * n) + 'x',
  'many flags': (n) => `git push${' -x'.repeat(2500 * n)}`,
  'sudo and many flags': (n) => `sudo${' -u'.repeat(2500 * n)} rm -rf x`,
  'ssh and many options': (n) => `ssh${' -o a'.repeat(1250 * n)} host`,
  'python and many flags': (n) => `python3${' -u'.repeat(2500 * n)} -c`,
  'many chained elements': (n) => 'a;'.repeat(5000 * n),
  'many pipes': (n) => 'a|'.repeat(5000 * n),
  'many lines': (n) => 'x\n'.repeat(5000 * n),
  'many quote pairs': (n) => "'a ".repeat(2500 * n),
  'many double quotes': (n) => '"a'.repeat(5000 * n),
};

function timed(fn) {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function median(fn) {
  fn();
  const runs = Array.from({ length: SAMPLES }, () => timed(fn)).sort((a, b) => a - b);
  return runs[SAMPLES >> 1];
}

// run(n) must judge the input built at multiplier n; the inputs are built before, outside the timed section.
function assertLinear(label, run) {
  const small = median(() => run(1));
  const large = median(() => run(SCALE));
  const detail = `${label}: ${small.toFixed(2)} ms at 1x, ${large.toFixed(2)} ms at ${SCALE}x`;
  assert.ok(large < CEILING_MS, `over ${CEILING_MS} ms, ${detail}`);
  assert.ok(large <= MAX_RATIO * Math.max(small, NOISE_FLOOR_MS), `not linear (limit ${MAX_RATIO}x), ${detail}`);
}

for (const [name, build] of Object.entries(PATHOLOGICAL)) {
  test(`perf: ${name} is judged in linear time`, () => {
    const text = { 1: build(1), [SCALE]: build(SCALE) };
    const argv = (n) => ['bash', ...Array(500 * n).fill('-o'), '-c', text[n].slice(0, 1250 * n)];
    const argvs = { 1: argv(1), [SCALE]: argv(SCALE) };
    assertLinear('command', (n) => decide(compiled, 'Bash', { command: text[n] }));
    assertLinear('argv', (n) => decide(compiled, 'shell', { command: argvs[n] }));
  });
}

test('perf: every pattern of the bundled rules runs in linear time on every hostile input', () => {
  for (const [name, build] of Object.entries(PATHOLOGICAL)) {
    const text = { 1: build(1), [SCALE]: build(SCALE) };
    for (const rule of compiled.rules) {
      for (const regex of [rule.command, rule.path, rule.content, rule.tool, rule.agent]) {
        if (!regex) continue;
        assertLinear(`rule ${rule.id} on "${name}"`, (n) => regex.test(text[n]));
      }
    }
  }
});
