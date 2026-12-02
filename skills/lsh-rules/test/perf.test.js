'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { compileRules, decide, evaluateHook } = require('../scripts/evaluate.js');
const { BUNDLED_RULES } = require('../scripts/rules.js');

const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));

// A fixed millisecond limit measures the runner, not the code: shared CI runners are 2x to 3x slower than a laptop and
// vary from run to run. The property worth proving is relative, so each input is measured at a base size and at SCALE
// times that size in the same run, and the cost must grow about linearly (4x for a linear analysis, 16x for a
// quadratic one, far more for a ReDoS). Each measure is the fastest of SAMPLES runs after a warm-up.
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

// The fastest of SAMPLES runs after a warm-up: another process taking the CPU only ever adds time, so the minimum is the
// cost of the code itself, while the median still carries a busy runner's preemptions (public CI, 0.1.11).
function fastest(fn) {
  fn();
  return Math.min(...Array.from({ length: SAMPLES }, () => timed(fn)));
}

// The ratio the limit is checked against: the base is raised to the noise floor.
const ratioOf = (small, large) => large / Math.max(small, NOISE_FLOOR_MS);

// run(n) must judge the input built at multiplier n; the inputs are built before, outside the timed section.
// Returns the measure, which each test reports (t.diagnostic): CI logs then show how close a run came to the limit.
function assertLinear(label, run) {
  const small = fastest(() => run(1));
  const large = fastest(() => run(SCALE));
  const ratio = ratioOf(small, large);
  const detail = `${label}: ${small.toFixed(2)} ms at 1x, ${large.toFixed(2)} ms at ${SCALE}x, ratio ${ratio.toFixed(2)}`;
  assert.ok(large < CEILING_MS, `over ${CEILING_MS} ms, ${detail}`);
  assert.ok(ratio <= MAX_RATIO, `not linear (limit ${MAX_RATIO}x), ${detail}`);
  return { ratio, detail };
}

for (const [name, build] of Object.entries(PATHOLOGICAL)) {
  test(`perf: ${name} is judged in linear time`, (t) => {
    const text = { 1: build(1), [SCALE]: build(SCALE) };
    const argv = (n) => ['bash', ...Array(500 * n).fill('-o'), '-c', text[n].slice(0, 1250 * n)];
    const argvs = { 1: argv(1), [SCALE]: argv(SCALE) };
    t.diagnostic(`ratio ${assertLinear(`${name}, command`, (n) => decide(compiled, 'Bash', { command: text[n] })).detail}`);
    t.diagnostic(`ratio ${assertLinear(`${name}, argv`, (n) => decide(compiled, 'shell', { command: argvs[n] })).detail}`);
  });
}

test('perf: every pattern of the bundled rules runs in linear time on every hostile input', (t) => {
  let worst = { ratio: 0, detail: 'none' };
  for (const [name, build] of Object.entries(PATHOLOGICAL)) {
    const text = { 1: build(1), [SCALE]: build(SCALE) };
    for (const rule of compiled.rules) {
      for (const regex of [rule.command, rule.path, rule.content, rule.tool, rule.agent]) {
        if (!regex) continue;
        const measured = assertLinear(`rule ${rule.id} on "${name}"`, (n) => regex.test(text[n]));
        if (measured.ratio > worst.ratio) worst = measured;
      }
    }
  }
  t.diagnostic(`ratio worst pattern ${worst.detail}`);
});

// Hook latency (#235). Claude Code runs the hook in a new process per call, with a 5 s timeout that fails closed. The
// hook appends to its journal without reading it and reads one session binding at most: its cost must not grow with
// the project's history. Measured in process, at a small and a large state, with the same relative limit as above.
const HOOK_PAYLOAD = JSON.stringify({ session_id: 'perf-session', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'gh pr checks 241' }, tool_use_id: 'toolu_perf' });

function hookProject(events, bindings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-perf-'));
  const line = `${JSON.stringify({ ts: new Date().toISOString(), type: 'guard.deferred', source: 'lsh-rules', target: 'x'.repeat(200) })}\n`;
  fs.writeFileSync(path.join(dir, 'events.jsonl'), line.repeat(events));
  fs.mkdirSync(path.join(dir, '.mission', 'sessions'), { recursive: true });
  for (let i = 0; i < bindings; i += 1) {
    fs.writeFileSync(path.join(dir, '.mission', 'sessions', `s${i}.json`), JSON.stringify({ session: `s${i}`, mission: 'm' }));
  }
  return dir;
}

async function hookMedian(dir) {
  const argv = ['--project', dir, '--rules', BUNDLED_RULES, '--events', path.join(dir, 'events.jsonl')];
  const once = async () => {
    const start = process.hrtime.bigint();
    const { result } = await evaluateHook({ argv, stdin: Readable.from([Buffer.from(HOOK_PAYLOAD)]), env: {}, cwd: dir });
    assert.equal(result.decision, 'defer');
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  await once();
  const runs = [];
  for (let i = 0; i < SAMPLES; i += 1) runs.push(await once());
  return Math.min(...runs);
}

test('perf: the hook cost does not grow with the journal and the session bindings', async (t) => {
  // 1 000 events against 100 000 (about 25 MB): reading the journal at each call would cost far more than the limit.
  const small = hookProject(1000, 10);
  const large = hookProject(100000, 2000);
  try {
    const a = await hookMedian(small);
    const b = await hookMedian(large);
    const ratio = ratioOf(a, b);
    const detail = `hook: ${a.toFixed(2)} ms with 1 000 events, ${b.toFixed(2)} ms with 100 000 events, ratio ${ratio.toFixed(2)}`;
    t.diagnostic(`ratio ${detail}`);
    assert.ok(ratio <= MAX_RATIO, `hook cost grows with the journal (limit ${MAX_RATIO}x), ${detail}`);
  } finally {
    fs.rmSync(small, { recursive: true, force: true });
    fs.rmSync(large, { recursive: true, force: true });
  }
});

// A new process per call: what the hook adds to a bare Node start (its modules, the rules) must stay a fraction of it.
// Measured on 02/12/2026, Windows 11, 16 threads: 70 ms against 49 ms on an idle machine, 651 against 332 ms at 85 %
// CPU, a ratio of 1.4 to 2. The calls alternate, so that load hits both sides alike.
const HOOK_SCRIPT = path.join(__dirname, '..', 'scripts', 'evaluate.js');
const MAX_START_RATIO = 4;
const START_SAMPLES = 11;

test('perf: one hook process costs little more than a bare Node start', (t) => {
  const dir = hookProject(0, 0);
  const empty = path.join(dir, 'empty.js');
  fs.writeFileSync(empty, '');
  const argv = [HOOK_SCRIPT, '--project', dir, '--rules', BUNDLED_RULES, '--events', path.join(dir, 'events.jsonl')];
  const spawnMs = (args) => {
    const start = process.hrtime.bigint();
    const run = spawnSync(process.execPath, args, { input: HOOK_PAYLOAD, env: {} });
    assert.equal(run.status, 0, String(run.stderr));
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  try {
    spawnMs([empty]);
    spawnMs(argv);
    const bare = [];
    const hook = [];
    for (let i = 0; i < START_SAMPLES; i += 1) {
      bare.push(spawnMs([empty]));
      hook.push(spawnMs(argv));
    }
    const mid = (list) => Math.min(...list);
    const ratio = mid(hook) / mid(bare);
    const detail = `process: bare Node ${mid(bare).toFixed(0)} ms, hook ${mid(hook).toFixed(0)} ms (fastest of ${START_SAMPLES}), ratio ${ratio.toFixed(2)}`;
    t.diagnostic(`ratio ${detail}`);
    assert.ok(ratio <= MAX_START_RATIO, `hook start too slow (limit ${MAX_START_RATIO}x a bare Node), ${detail}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
