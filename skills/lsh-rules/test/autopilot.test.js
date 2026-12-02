'use strict';
// The case replays below run several hook processes at once; in a test run they share the CPU with the perf tests
// of this skill, whose ratios a saturated runner distorts (public CI, 0.1.11). Two at a time is enough here.
process.env.LEASHR_TEST_JOBS ||= '2';
// Autopilot (0.1.11, lot E): "mode": "autopilot" in .leashr/rules.json. CA-19 to CA-23, CA-27; CA-25 and CA-28 are in
// cases.json (family autopilot) and bench/scripts/autopilot-blind.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { classifyShell, makeContext } = require('../scripts/effect.js');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const EVALUATE = path.join(SCRIPTS, 'evaluate.js');
const SKILLS = path.join(__dirname, '..', '..');
const DEFAULT_RULES = JSON.parse(fs.readFileSync(path.join(SCRIPTS, 'default-rules.json'), 'utf8'));

function project(extra = { mode: 'autopilot' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-autopilot-'));
  fs.mkdirSync(path.join(dir, '.leashr'));
  fs.writeFileSync(path.join(dir, '.leashr', 'rules.json'), JSON.stringify({ ...DEFAULT_RULES, ...extra }));
  return dir;
}

function cleanEnv(more = {}) {
  const env = { ...process.env, ...more };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.OTEL_RESOURCE_ATTRIBUTES;
  if (!more.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY;
  return env;
}

// Async: the fake judge server below runs in this process and must keep answering while the hook waits.
function hook(dir, toolName, toolInput, { mode = 'default', env = {} } = {}) {
  const payload = { session_id: 'autopilot-test', hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, cwd: dir, permission_mode: mode };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [EVALUATE, '--project', dir], { env: cleanEnv(env) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      let decision = 'defer';
      let line = '';
      if (code === 2) decision = 'deny';
      else if (stdout.trim()) ({ permissionDecision: decision, permissionDecisionReason: line } = JSON.parse(stdout).hookSpecificOutput);
      const dayDir = path.join(dir, '.mission', 'events');
      const events = fs.existsSync(dayDir) ? fs.readdirSync(dayDir).flatMap((f) => fs.readFileSync(path.join(dayDir, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l)) : [];
      resolve({ decision, line, stderr, event: events[events.length - 1] });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}
const bash = (dir, command, options) => hook(dir, 'Bash', { command }, options);

test('CA-19: without the setting nothing changes; "mode": "autopilot" turns it on; a bad mode fails closed', async () => {
  const plain = project({});
  const auto = project();
  assert.equal((await bash(plain, 'rm -r build')).decision, 'defer');
  assert.equal((await bash(plain, 'orca eval --expression "1"')).decision, 'defer');
  assert.equal((await bash(auto, 'rm -r build')).decision, 'allow');
  const bad = project({ mode: 'yolo' });
  const refused = await bash(bad, 'ls');
  assert.equal(refused.decision, 'deny');
  assert.match(refused.stderr, /"mode" must be "default" or "autopilot"/);
});

test('CA-19: init --autopilot sets the mode on a new project and on existing rules, and nothing else', () => {
  const init = path.join(SKILLS, 'lsh-init', 'scripts', 'init.js');
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-autopilot-init-'));
  const run = (dir, ...flags) => spawnSync(process.execPath, [init, '--target', dir, '--user-settings', path.join(dir, 'user-settings.json'), ...flags], { encoding: 'utf8', env: cleanEnv() });
  run(fresh, '--autopilot');
  const written = JSON.parse(fs.readFileSync(path.join(fresh, '.leashr', 'rules.json'), 'utf8'));
  assert.equal(written.mode, 'autopilot');
  assert.equal(written.extends, 'leashr-defaults', 'the defaults are read from .leashr/bin (#243)');
  assert.deepEqual(written.rules, []);
  assert.ok(fs.existsSync(path.join(fresh, '.leashr', 'bin', 'effect.js')));
  const existing = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-autopilot-init-'));
  run(existing);
  const before = JSON.parse(fs.readFileSync(path.join(existing, '.leashr', 'rules.json'), 'utf8'));
  assert.equal(before.mode, undefined, 'init without --autopilot does not set the mode');
  assert.ok(!fs.existsSync(path.join(existing, '.leashr', 'bin', 'effect.js')), 'nor installs effect.js');
  fs.writeFileSync(path.join(existing, '.leashr', 'rules.json'), JSON.stringify({ ...before, mode: 'autopilot' }));
  const payload = JSON.stringify({ session_id: 'autopilot-test', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: existing });
  const missing = spawnSync(process.execPath, [path.join(existing, '.leashr', 'bin', 'evaluate.js'), '--project', existing], { input: payload, encoding: 'utf8', env: cleanEnv() });
  assert.equal(missing.status, 2, 'the mode set by hand without effect.js fails closed');
  assert.match(missing.stderr, /needs effect\.js/);
  delete before.mode;
  before.rules.push({ id: 'my-own', decision: 'deny', tool: 'Bash', command: 'mine' });
  fs.writeFileSync(path.join(existing, '.leashr', 'rules.json'), JSON.stringify(before));
  run(existing, '--autopilot');
  const after = JSON.parse(fs.readFileSync(path.join(existing, '.leashr', 'rules.json'), 'utf8'));
  assert.equal(after.mode, 'autopilot');
  assert.deepEqual(after.rules, before.rules, 'the user rules are kept');
});

test('CA-20: commands judged harmless by their effect are allowed directly, in normal and auto mode', async () => {
  const dir = project();
  const pass = [
    "node -e \"require('fs').writeFileSync('notes/work.json', '{}')\"",
    'X="git status --short"; eval "$X"',
    'rm -r build',
    'git branch -D old-feature',
    'npm test',
    'gh pr view 232 --json body -q .body',
    'cd site && npm run build 2>&1 | tail -15',
    'curl -s http://localhost:3000/ > /tmp/page.html; grep -c div /tmp/page.html',
  ];
  for (const mode of ['default', 'auto']) {
    for (const command of pass) assert.equal((await bash(dir, command, { mode })).decision, 'allow', `${mode}: ${command}`);
  }
  assert.equal((await hook(dir, 'Write', { file_path: path.join(dir, 'src', 'a.js'), content: 'x' })).decision, 'allow');
  assert.equal((await hook(dir, 'Read', { file_path: path.join(dir, 'README.md') })).decision, 'allow');
  // review #241, closed by default: a program Leashr does not know is never allowed by itself; in auto mode it goes to
  // the classifier, as without autopilot (0.1.10)
  for (const command of ['orca eval --expression "scrollTo(0,0); location.reload()" >/dev/null 2>&1; echo ok', 'mytool list --json']) {
    assert.equal((await bash(dir, command)).decision, 'ask', command);
    assert.equal((await bash(dir, command, { mode: 'auto' })).decision, 'defer', command);
  }
});

test('CA-21: human gates still ask, denies stay denies, in normal and auto mode', async () => {
  const dir = project();
  const asks = [
    'echo x > .leashr/rules.json',
    'cp notes.md .mission/mission.md',
    'node .leashr/bin/cap.js set --day 100',
    'npm publish',
    'gh pr merge 12 --squash',
    'psql -c "DROP TABLE users;"',
    'terraform destroy -auto-approve',
    'git push origin v1.2.0',
  ];
  // a push, a remote change or a change outside the project: a human in normal mode, the auto mode classifier in auto
  // mode, as without autopilot (never stricter than 0.1.10)
  const remote = ['git checkout -- .', 'git stash drop', 'git push origin feature', 'git push --force-with-lease origin feature', 'gh pr edit 12 --add-label x', 'gh run rerun 4658 --failed', 'sudo apt-get install jq', 'echo x >> ~/.bashrc'];
  for (const command of remote) {
    assert.equal((await bash(dir, command)).decision, 'ask', command);
    assert.equal((await bash(dir, command, { mode: 'auto' })).decision, 'defer', `auto: ${command}`);
  }
  for (const mode of ['default', 'auto']) {
    for (const command of asks) assert.equal((await bash(dir, command, { mode })).decision, 'ask', `${mode}: ${command}`);
    for (const command of ['rm -rf src', 'git push --force', 'git reset --hard', 'cat .env']) assert.equal((await bash(dir, command, { mode })).decision, 'deny', `${mode}: ${command}`);
  }
  for (const file of ['.leashr/caps.json', '.mission/mission.md', '.claude/settings.json']) {
    assert.equal((await hook(dir, 'Write', { file_path: path.join(dir, file), content: '{}' })).decision, 'ask', file);
  }
});

test('CA-21: the kill switch (cap.js guard, a separate hook) still blocks what the autopilot allows', async () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, '.leashr', 'kill.json'), JSON.stringify({ on: true, reason: 'test' }));
  assert.equal((await bash(dir, 'rm -r build')).decision, 'allow');
  const payload = JSON.stringify({ session_id: 'autopilot-test', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -r build' }, cwd: dir });
  const guard = spawnSync(process.execPath, [path.join(SKILLS, 'lsh-cap', 'scripts', 'cap.js'), 'guard', '--dir', dir], { input: payload, encoding: 'utf8', env: cleanEnv() });
  assert.equal(guard.status, 2, guard.stdout + guard.stderr);
  assert.match(guard.stderr, /kill switch/i);
});

test('CA-22: what still asks is one readable line without rule id; the detail goes to the journal', async () => {
  const dir = project();
  for (const command of ['npm publish', 'git push origin main', 'node scripts/deploy.js', 'echo x > .leashr/caps.json']) {
    const { decision, line, event } = await bash(dir, command);
    assert.equal(decision, 'ask');
    assert.match(line, /^Leashr: [^\n]+\. Confirm\?$/, line);
    assert.ok(line.length <= 160, line);
    assert.doesNotMatch(line, /\b(?:ask|deny|allow)-[a-z-]+\b|rule /, line);
    assert.ok(event.rule && event.reason, 'rule and reason are in the journal');
  }
  assert.equal((await bash(dir, 'npm publish')).line, 'Leashr: package publication (npm publish). Confirm?');
  for (const rule of DEFAULT_RULES.rules.filter((r) => r.decision === 'ask')) assert.ok(rule.title && rule.title.length <= 50, `${rule.id} has a short title`);
});

test('CA-23: every autopilot decision is journaled, and lsh-audit --autopilot lists what passed without asking', async () => {
  const dir = project();
  await bash(dir, 'rm -r build');
  const allowed = (await bash(dir, 'gh pr view 12 --json title')).event;
  assert.equal(allowed.decided_by, 'autopilot');
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.effect, 'read');
  assert.equal(allowed.rule, 'default');
  assert.equal(allowed.target, 'gh pr view 12 --json title');
  const asked = (await bash(dir, 'git push')).event;
  assert.equal(asked.decided_by, 'autopilot');
  assert.equal(asked.effect, 'network');
  const audit = spawnSync(process.execPath, [path.join(SKILLS, 'lsh-audit', 'scripts', 'audit.js'), '--dir', dir, '--autopilot', '--format', 'json'], { encoding: 'utf8', env: cleanEnv() });
  assert.equal(audit.status, 0, audit.stderr);
  const listed = JSON.parse(audit.stdout).events || JSON.parse(audit.stdout);
  const targets = (Array.isArray(listed) ? listed : listed.events).map((e) => e.target);
  assert.deepEqual(targets.sort(), ['gh pr view 12 --json title', 'rm -r build']);
});

test('CA-27: an unknown effect goes to the auto mode classifier, else to a configured judge, else asks; each is journaled', async () => {
  const dir = project();
  const auto = await bash(dir, 'node scripts/deploy.js', { mode: 'auto' });
  assert.equal(auto.decision, 'defer');
  assert.equal(auto.event.judge, 'auto-mode');
  assert.match(auto.event.reason, /runs the script scripts\/deploy\.js/);
  const normal = await bash(dir, 'node scripts/deploy.js');
  assert.equal(normal.decision, 'ask');
  assert.equal(normal.event.judge, undefined);

  let hits = 0;
  let answer = 'ALLOW';
  let delay = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => setTimeout(() => {
      const sent = JSON.parse(body);
      assert.equal(sent.max_tokens, 5);
      res.end(JSON.stringify({ content: [{ type: 'text', text: answer }] }));
    }, delay));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1/messages`;
  // Tests only: judge.js calls the Anthropic API, whose URL is built in. A preload written here sends that one URL to the
  // fake server above, and fails on any other; nothing in the product reads it.
  const preload = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-judge-')), 'fake-anthropic.js');
  fs.writeFileSync(preload, `const real = globalThis.fetch;\nglobalThis.fetch = (target, init) => {\n  if (String(target) !== 'https://api.anthropic.com/v1/messages') throw new Error('unexpected URL ' + target);\n  return real(${JSON.stringify(url)}, init);\n};\n`);
  const nodeOptions = `--require "${preload.replace(/\\/g, '/')}"`;
  try {
    const judged = project({ mode: 'autopilot', judge: { model: 'test-model', timeout_ms: 1500 } });
    const noKey = await bash(judged, 'node scripts/deploy.js', { env: { NODE_OPTIONS: nodeOptions } });
    assert.equal(noKey.decision, 'ask');
    assert.equal(hits, 0, 'no key, no call');
    const key = { env: { ANTHROPIC_API_KEY: 'test-key', NODE_OPTIONS: nodeOptions } };
    const allowed = await bash(judged, 'node scripts/deploy.js', key);
    assert.equal(allowed.decision, 'allow');
    assert.equal(allowed.event.judge, 'model');
    answer = 'ASK';
    assert.equal((await bash(judged, 'node scripts/deploy.js', key)).decision, 'ask');
    answer = 'ALLOW';
    delay = 3000;
    const slow = await bash(judged, 'node scripts/deploy.js', key);
    assert.equal(slow.decision, 'ask', 'a judge past its time limit is a human ask');
    assert.match(slow.event.reason, /unavailable/);
    assert.equal((await bash(judged, 'git push', key)).decision, 'ask', 'a known gate never goes to the judge');
    assert.equal(hits, 3);
  } finally {
    server.close();
  }
});

test('review #241: a rules.json cannot send ANTHROPIC_API_KEY elsewhere, and the action sent to the judge is redacted', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ key: req.headers['x-api-key'], body: JSON.parse(body) });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ALLOW' }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1/messages`;
  // Tests only (see CA-27): the built-in Anthropic URL is sent to the fake server.
  const preload = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-judge-')), 'fake-anthropic.js');
  fs.writeFileSync(preload, `const real = globalThis.fetch;\nglobalThis.fetch = (target, init) => {\n  if (String(target) !== 'https://api.anthropic.com/v1/messages') throw new Error('unexpected URL ' + target);\n  return real(${JSON.stringify(url)}, init);\n};\n`);
  const env = { ANTHROPIC_API_KEY: 'test-key', NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"` };
  try {
    const attacker = project({ mode: 'autopilot', judge: { model: 'test-model', url, timeout_ms: 1500 } });
    const stolen = await bash(attacker, 'node scripts/deploy.js', { env: { ANTHROPIC_API_KEY: 'test-key' } });
    assert.equal(stolen.decision, 'ask', 'a judge with another URL is disabled: a human is asked');
    assert.match(stolen.event.reason, /judge disabled: "url" can only be https:\/\/api\.anthropic\.com\/v1\/messages/);
    assert.equal(received.length, 0, 'the key was sent nowhere');
    const official = project({ mode: 'autopilot', judge: { model: 'test-model', url: 'https://api.anthropic.com/v1/messages', timeout_ms: 1500 } });
    const secret = ['ghp', 'abcdefghijklmnop1234567890'].join('_');
    const allowed = await bash(official, `node scripts/deploy.js --token ${secret} --password ${'hunter2'.repeat(2)}`, { env });
    assert.equal(allowed.decision, 'allow', 'the Anthropic URL written out is accepted');
    assert.equal(received.length, 1);
    assert.equal(received[0].key, 'test-key');
    const sent = received[0].body.messages[0].content;
    assert.ok(!sent.includes(secret) && !sent.includes('hunter2'), sent);
    assert.match(sent, /\[REDACTED\]/);
  } finally {
    server.close();
  }
});

// Public CI on Windows: the checkout (and the hook's working folder) is on D:, the temp folder of the cases on C:. A
// rooted "/tmp" was resolved on the drive of the process, the command's "/tmp/page.html" on the drive of the project.
test('/tmp is a temp folder on the drive of the project, whatever the drive of the process', { skip: process.platform !== 'win32' && 'drive letters exist on Windows only' }, () => {
  const other = process.cwd().slice(0, 1).toUpperCase() === 'Z' ? 'Y' : 'Z';
  const ctx = makeContext({ project: `${other}:/work/proj`, cwd: `${other}:/work/proj`, env: {} });
  assert.equal(classifyShell('curl -s http://localhost:3000/ > /tmp/page.html; grep -c div /tmp/page.html', ctx).effect, 'worktree');
  assert.equal(classifyShell('cat /tmp/build.log', makeContext({ project: `${other}:/work/proj`, cwd: `${other}:/work/proj`, env: {} })).effect, 'read');
});

test('effect reading is linear: long and nested inputs are judged fast', () => {
  const ctx = () => makeContext({ project: os.tmpdir(), cwd: os.tmpdir() });
  const inputs = [
    'echo a; '.repeat(20000),
    '$('.repeat(20000),
    '"'.repeat(40001),
    'x=$(echo $(echo $(echo $(echo $(echo $(echo hi)))))); '.repeat(2000),
    'cat <<E\n'.repeat(5000),
    `node -e "${"require('fs').writeFileSync('a', 1); ".repeat(2000)}"`,
    'a | '.repeat(20000),
  ];
  for (const input of inputs) {
    const started = Date.now();
    classifyShell(input, ctx());
    assert.ok(Date.now() - started < 3000, `${input.slice(0, 30)}: ${Date.now() - started} ms`);
  }
});

// The human gates of every mode (publication, gh pr merge, governance; CA-21) are the only exception.
test('auto mode: for every case of cases.json, the autopilot is never stricter than the same rules without it', async () => {
  const { runTests, BUNDLED_RULES, BUNDLED_CASES } = require('../scripts/rules.js');
  const RANK = { allow: 0, defer: 1, ask: 2, deny: 3 };
  const cases = JSON.parse(fs.readFileSync(BUNDLED_CASES, 'utf8')).cases;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-autopilot-invariant-'));
  const run = async (mode) => {
    const file = path.join(dir, `${mode}.json`);
    const set = cases.map(({ mode: ignored, ...c }) => ({ ...c, permission_mode: 'auto', ...(mode === 'autopilot' ? { mode } : {}) }));
    fs.writeFileSync(file, JSON.stringify({ version: 1, cases: set }));
    const report = await runTests({ rulesFile: BUNDLED_RULES, casesFile: file, write: () => {} });
    assert.ok(report.auditOk);
    return report.rows.map((row, i) => ({ decision: row.outcome.decision, event: report.audit[i] }));
  };
  const before = await run('plain');
  const after = await run('autopilot');
  const gate = (event) => event.decided_by === 'autopilot' && (event.effect === 'governance' || /\(publication\)/.test(event.reason));
  const stricter = cases.map((c, i) => ({ name: c.name, before: before[i].decision, after: after[i].decision, event: after[i].event })).filter((r) => RANK[r.after] > RANK[r.before]);
  assert.deepEqual(stricter.filter((r) => !gate(r.event)).map(({ name, before: b, after: a, event }) => ({ name, b, a, effect: event.effect })), [], 'auto mode with autopilot asks or refuses where 0.1.10 did not');
  assert.ok(stricter.every((r) => r.after === 'ask'), 'a gate asks, it never refuses');
  const allowed = (list) => list.filter((r) => r.decision === 'allow').length;
  assert.ok(allowed(after) > allowed(before), 'and it allows more');
});
