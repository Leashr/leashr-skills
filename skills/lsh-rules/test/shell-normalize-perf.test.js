'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { compileRules, decide } = require('../scripts/evaluate.js');
const { BUNDLED_RULES } = require('../scripts/rules.js');

const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));

// Hostile inputs aimed at the reading of shell spellings (#47): $'...', ${IFS}, glued expansions, here-strings, pipes and
// heredocs to a shell, nested eval. Measured as a growth, not against a fixed number of milliseconds (a runner's speed
// varies): each input is judged at a base size and at SCALE times that size, and the cost must grow about linearly
// (SCALE for a linear analysis, SCALE squared for a quadratic one). Each measure is the fastest of SAMPLES runs.
const SCALE = 4;
const SAMPLES = 5;
const MAX_RATIO = 9;
const NOISE_FLOOR_MS = 2;
// The hook has a 5 s timeout and fails closed: one slow judgment turns a normal command into a refusal.
const CEILING_MS = 1000;

const HOSTILE = {
  'many ${ then one }': (n) => '${'.repeat(5000 * n) + '}',
  'many ${ without }': (n) => '${'.repeat(5000 * n),
  'many ${IFS}': (n) => 'a${IFS}'.repeat(2500 * n),
  'many $IFS': (n) => 'a$IFS'.repeat(2500 * n),
  "many $' without end": (n) => "$'".repeat(2500 * n) + 'x',
  "one $' with many \\x": (n) => `$'${'\\x41'.repeat(5000 * n)}'`,
  'many backslashes': (n) => '\\'.repeat(25000 * n + 1),
  'many $@ glued in a word': (n) => 'r$@'.repeat(5000 * n) + 'm',
  'many $@ glued in double quotes': (n) => `"${'r$@'.repeat(5000 * n)}m"`,
  'many <<< to bash': (n) => 'bash <<< '.repeat(2500 * n),
  'many <<a on one line': (n) => '<<a '.repeat(5000 * n),
  'bash and many <<a on one line, then a': (n) => `bash ${'<<a '.repeat(5000 * n)}\na\n`,
  'many echo piped to bash': (n) => 'echo a | bash '.repeat(1250 * n),
  'many <( to bash': (n) => 'bash <('.repeat(2500 * n),
  'many unquoted heredocs with $(': (n) => 'cat <<EOF\n$(x)\nEOF\n'.repeat(750 * n),
  'many heredocs piped to bash': (n) => 'cat <<EOF | bash\nx\nEOF\n'.repeat(750 * n),
  'many eval': (n) => 'eval '.repeat(2500 * n) + "'x'",
  'eval among words': (n) => 'a eval '.repeat(2500 * n),
  'bash -c and many --': (n) => `bash -c${' --'.repeat(2500 * n)} 'x'`,
  'long double-quoted code': (n) => `bash -c "${'a\\"b '.repeat(5000 * n)}"`,
};

function timed(fn) {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

// The fastest of SAMPLES runs after a warm-up: another process taking the CPU only ever adds time, so the minimum is the
// cost of the code itself, while the median still carries a busy runner's preemptions (public CI, 0.1.11).
function fastest(fn) {
  fn();
  return Math.min(...Array.from({ length: SAMPLES }, () => timed(fn)));
}

for (const [name, build] of Object.entries(HOSTILE)) {
  test(`#47 perf: ${name} is judged in linear time`, () => {
    const text = { 1: build(1), [SCALE]: build(SCALE) };
    const small = fastest(() => decide(compiled, 'Bash', { command: text[1] }));
    const large = fastest(() => decide(compiled, 'Bash', { command: text[SCALE] }));
    const detail = `${small.toFixed(2)} ms at 1x, ${large.toFixed(2)} ms at ${SCALE}x (${text[SCALE].length} chars)`;
    assert.ok(large < CEILING_MS, `over ${CEILING_MS} ms, ${detail}`);
    assert.ok(large <= MAX_RATIO * Math.max(small, NOISE_FLOOR_MS), `not linear (limit ${MAX_RATIO}x), ${detail}`);
  });
}
