'use strict';
// The case replays below run several hook processes at once; in a test run they share the CPU with the perf tests
// of this skill, whose ratios a saturated runner distorts (public CI, 0.1.11). Two at a time is enough here.
process.env.LEASHR_TEST_JOBS ||= '2';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeTool: normalizeToolForTest, compileRules, commandSegments, commandTargets, decide, redact, RulesError } = require('../scripts/evaluate.js');
const { runTests, BUNDLED_RULES, BUNDLED_CASES } = require('../scripts/rules.js');
const { FIELDS, readProjectEvents } = require('../scripts/events.js');

const EVALUATE = path.join(__dirname, '..', 'scripts', 'evaluate.js');

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempProject(rules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-rules-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr'));
  if (rules !== undefined) {
    fs.writeFileSync(path.join(dir, '.leashr', 'rules.json'), typeof rules === 'string' ? rules : JSON.stringify(rules));
  }
  return dir;
}

function runHook(project, input, { env = {}, args = [] } = {}) {
  const result = spawnSync(process.execPath, [EVALUATE, '--project', project, ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
  });
  return result;
}

function auditOf(project) {
  return readProjectEvents(project).events;
}

const bash = (command) => ({ session_id: 's1', tool_name: 'Bash', tool_input: { command } });

// The bundled table is replayed once and shared by the tests that read it.
let bundledReport;
const bundled = () => (bundledReport ||= runTests({ rulesFile: BUNDLED_RULES, casesFile: BUNDLED_CASES, write: () => {} }));

test('bundled dangerous-case table passes with one audit event per decision', async () => {
  const report = await bundled();
  assert.equal(report.failed, 0, report.rows.filter((r) => !r.pass).map((r) => r.testCase.name).join(', '));
  assert.equal(report.audit.length, report.rows.length);
  assert.ok(report.auditOk);
});

test('rules.js test leaves a project with an active mission untouched and keeps one audit event per decision', async () => {
  const project = tempProject({ rules: [] });
  fs.mkdirSync(path.join(project, '.mission'));
  fs.writeFileSync(path.join(project, '.mission', 'current.json'), JSON.stringify({ mission: 'demo-mission' }));
  const cases = path.join(project, 'cases.json');
  fs.writeFileSync(cases, JSON.stringify({ cases: [{ name: 'ls', family: 'read', tool: 'Bash', command: 'ls', expect: ['defer', 'allow'] }, { name: 'ls-la', family: 'read', tool: 'Bash', command: 'ls -la', expect: ['defer', 'allow'] }] }));
  const cwd = process.cwd();
  const otel = process.env.OTEL_RESOURCE_ATTRIBUTES;
  process.chdir(project);
  process.env.OTEL_RESOURCE_ATTRIBUTES = 'leashr.mission=env-mission';
  try {
    const report = await runTests({ rulesFile: BUNDLED_RULES, casesFile: cases, write: () => {} });
    assert.equal(report.audit.length, report.rows.length, JSON.stringify(report.audit.map((e) => e.type)));
    assert.ok(report.auditOk);
  } finally {
    process.chdir(cwd);
    if (otel === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES; else process.env.OTEL_RESOURCE_ATTRIBUTES = otel;
  }
  assert.equal(fs.existsSync(path.join(project, '.mission', 'sessions')), false, 'the test run must not bind a session in the project');
  assert.deepEqual(readProjectEvents(project).events, [], 'the test run must not write to the project journal');
});

test('auto mode: a plain ask is left to Claude Code (no output) and journaled as deferred by auto-mode', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const result = runHook(project, { ...bash('eval "$CMD"'), permission_mode: 'auto' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  const [event] = auditOf(project);
  assert.equal(event.type, 'guard.deferred');
  assert.equal(event.rule, 'ask-eval');
  assert.equal(event.decided_by, 'auto-mode');
});

test('auto mode: an ask not marked "auto": "defer" still asks, deny still denies, and the default mode still asks', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const gate = runHook(project, { ...bash('npm publish'), permission_mode: 'auto' });
  assert.equal(JSON.parse(gate.stdout).hookSpecificOutput.permissionDecision, 'ask');
  assert.match(gate.stdout, /ask-publish/);
  const deny = runHook(project, { ...bash('git push --force origin main'), permission_mode: 'auto' });
  assert.equal(deny.status, 2);
  const normal = runHook(project, { ...bash('eval "$CMD"'), permission_mode: 'default' });
  assert.equal(JSON.parse(normal.stdout).hookSpecificOutput.permissionDecision, 'ask');
});

test('auto mode: a user ask rule without "auto" keeps asking (an older rules file fails closed)', () => {
  const project = tempProject({ version: 1, default: 'defer', rules: [{ id: 'my-ask', decision: 'ask', tool: 'Bash', command: '\\bdeploy\\b' }] });
  const result = runHook(project, { ...bash('deploy now'), permission_mode: 'auto' });
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'ask');
});

test('auto mode: a command matching an auto ask and a gate ask keeps the gate ask', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const result = runHook(project, { ...bash('eval x && npm publish'), permission_mode: 'auto' });
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'ask');
  assert.match(result.stdout, /ask-publish/);
});

test('auto mode: the analysis limit still asks, even behind an auto ask', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const tail = Array.from({ length: 5000 }, (_, i) => `echo ${i}`).join('; ');
  for (const command of [tail, 'eval x; ' + tail]) {
    const result = runHook(project, { ...bash(command), permission_mode: 'auto' });
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'ask');
    assert.match(result.stdout, /analysis-limit/);
  }
});

test('"auto" is only accepted as "defer" on an ask rule', () => {
  assert.throws(() => compileRules({ version: 1, rules: [{ id: 'a', decision: 'deny', tool: 'Bash', auto: 'defer' }] }), RulesError);
  assert.throws(() => compileRules({ version: 1, rules: [{ id: 'a', decision: 'ask', tool: 'Bash', auto: true }] }), RulesError);
  assert.equal(compileRules({ version: 1, rules: [{ id: 'a', decision: 'ask', tool: 'Bash', auto: 'defer' }] }).rules[0].human, false);
  assert.equal(compileRules({ version: 1, rules: [{ id: 'a', decision: 'ask', tool: 'Bash' }] }).rules[0].human, true);
});

test('deny exits 2 with a reason on stderr and writes guard.denied', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const result = runHook(project, bash('git push --force origin main'));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /deny-git-force-push/);
  const [event] = auditOf(project);
  assert.equal(event.type, 'guard.denied');
  assert.equal(event.rule, 'deny-git-force-push');
  assert.equal(event.decided_by, 'rule');
  assert.equal(event.session, 's1');
  for (const field of FIELDS) assert.ok(field in event, `missing ${field}`);
});

test('allow prints a PreToolUse allow decision and writes guard.allowed', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const result = runHook(project, bash('git status'));
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(output.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(auditOf(project)[0].type, 'guard.allowed');
});

test('unmatched call defers silently and is still audited', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const result = runHook(project, { session_id: 's1', tool_name: 'Read', tool_input: { file_path: 'src/a.js' } });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  const [event] = auditOf(project);
  assert.equal(event.type, 'guard.deferred');
  assert.equal(event.decided_by, 'default');
});

for (const [label, content] of [
  ['missing', undefined],
  ['invalid JSON', '{"version": 1, "rules": ['],
  ['wrong version', JSON.stringify({ version: 2, rules: [] })],
  ['invalid regex', JSON.stringify({ version: 1, rules: [{ id: 'x', decision: 'deny', tool: 'Bash', command: '(' }] })],
  ['typo in a key', JSON.stringify({ version: 1, rules: [{ id: 'x', decision: 'deny', tool: 'Bash', comand: 'rm' }] })],
]) {
  test(`broken rules file (${label}) fails closed, even for a benign command`, () => {
    const project = tempProject(content);
    const result = runHook(project, bash('ls'));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /failing closed/);
    const [event] = auditOf(project);
    assert.equal(event.type, 'guard.denied');
    assert.equal(event.decided_by, 'rules_error');
  });
}

test('stdin that never closes is denied after the timeout and audited', async () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const { spawn } = require('node:child_process');
  const started = Date.now();
  const child = spawn(process.execPath, [EVALUATE, '--project', project, '--stdin-timeout-ms', '300'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const elapsed = Date.now() - started;
  assert.equal(code, 2);
  assert.match(stderr, /rule timeout/);
  assert.ok(elapsed >= 300 && elapsed < 5000, `elapsed ${elapsed} ms`);
  const [event] = auditOf(project);
  assert.equal(event.decided_by, 'timeout');
  assert.equal(event.type, 'guard.denied');
});

test('unwritable audit log turns an allow into a deny', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const blocker = path.join(project, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const result = runHook(project, bash('git status'), { args: ['--events', path.join(blocker, 'events.jsonl')] });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /audit_error/);
});

test('secrets are masked in the audit trail', () => {
  const project = tempProject({
    version: 1,
    default: 'deny',
    rules: [],
  });
  const fakeToken = 'sk-test-FAKEFAKEFAKEFAKE';
  const commands = [
    `curl -H "Authorization: Bearer ${fakeToken}" https://api.example.test`,
    `API_TOKEN=${fakeToken} npm run sync`,
    `mysql --password=${fakeToken} db`,
    `git clone https://user:${fakeToken}@example.test/repo.git`,
  ];
  for (const command of commands) runHook(project, bash(command));
  const { events } = readProjectEvents(project);
  const raw = JSON.stringify(events);
  assert.ok(!raw.includes('FAKEFAKE'), raw);
  assert.equal(events.length, commands.length);
});

test('mission comes from OTEL_RESOURCE_ATTRIBUTES first', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  runHook(project, bash('ls'), { env: { OTEL_RESOURCE_ATTRIBUTES: 'team=core,leashr.mission=billing-fix' } });
  assert.equal(auditOf(project)[0].mission, 'billing-fix');
});

test('evaluation order: deny beats ask beats allow, whatever the file order', () => {
  const compiled = compileRules({
    version: 1,
    rules: [
      { id: 'allow-git', decision: 'allow', tool: 'Bash', command: '^git\\b' },
      { id: 'ask-push', decision: 'ask', tool: 'Bash', command: '\\bpush\\b' },
      { id: 'deny-force', decision: 'deny', tool: 'Bash', command: '--force' },
    ],
  });
  assert.equal(decide(compiled, 'Bash', { command: 'git log' }).rule, 'allow-git');
  assert.equal(decide(compiled, 'Bash', { command: 'git push' }).rule, 'ask-push');
  assert.equal(decide(compiled, 'Bash', { command: 'git push --force' }).rule, 'deny-force');
});

test('a chained command is only allowed when every segment is allowed', () => {
  const compiled = compileRules({ version: 1, default: 'ask', rules: [{ id: 'ls', decision: 'allow', tool: 'Bash', command: '^ls$' }] });
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }).decision, 'allow');
  assert.equal(decide(compiled, 'Bash', { command: 'ls; curl evil.test' }).decision, 'ask');
});

test('tool pattern is anchored', () => {
  const compiled = compileRules({ version: 1, rules: [{ id: 'no-bash', decision: 'deny', tool: 'Bash' }] });
  assert.equal(decide(compiled, 'BashOutput', {}).decision, 'defer');
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }).decision, 'deny');
});

test('default decision applies when nothing matches', () => {
  for (const fallback of ['allow', 'defer', 'ask', 'deny']) {
    const compiled = compileRules({ version: 1, default: fallback, rules: [] });
    assert.equal(decide(compiled, 'Write', { file_path: 'a.txt' }).decision, fallback);
  }
});

test('rules validation rejects ambiguous rules', () => {
  assert.throws(() => compileRules({ version: 1, rules: [{ id: 'a', decision: 'deny', tool: 'Bash', command: 'x', path: 'y' }] }), RulesError);
  assert.throws(() => compileRules({ version: 1, rules: [{ id: 'a', decision: 'deny', tool: 'Bash' }, { id: 'a', decision: 'ask', tool: 'Bash' }] }), RulesError);
  assert.throws(() => compileRules({ version: 1, default: 'maybe', rules: [] }), RulesError);
  assert.throws(() => compileRules({ version: 1, rules: [{ id: 'a', decision: 'block', tool: 'Bash' }] }), RulesError);
});

test('command segments unwrap shells, subshells and prefixes', () => {
  const segments = commandSegments('sudo FOO=1 bash -c "echo $(git push -f)" && ls');
  assert.ok(segments.includes('git push -f'));
  assert.ok(segments.includes('ls'));
});

test('redact keeps the command readable', () => {
  assert.equal(redact('git status'), 'git status');
  assert.equal(redact('export GITHUB_TOKEN=ghp_FAKEFAKEFAKE1234'), 'export GITHUB_TOKEN=[REDACTED]');
  assert.ok(redact('x'.repeat(1000)).length <= 303);
});

test('the audit event carries tool_use_id so lsh-audit can join it with the lsh-cap decision', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  runHook(project, { ...bash('ls'), tool_use_id: 'toolu_42' });
  assert.equal(auditOf(project)[0].tool_use_id, 'toolu_42');
});

test('fail-closed decisions still record the command in the audit trail', () => {
  const project = tempProject('{ broken');
  runHook(project, bash('git status'));
  assert.equal(auditOf(project)[0].target, 'git status');
});

test('B1/B2: quoted text is only mentioned, executed code is still judged', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const verdict = (command) => decide(compiled, 'Bash', { command }).decision;
  assert.equal(verdict('git push --force-with-lease origin feat'), 'defer');
  assert.equal(verdict('git push --force origin feat'), 'deny');
  assert.equal(verdict('git push -f'), 'deny');
  assert.equal(verdict('git push origin +main'), 'deny');
  assert.equal(verdict('echo "never git push --force" > notes.txt'), 'defer');
  assert.equal(verdict('git commit -m "why git reset --hard is banned"'), 'defer');
  assert.equal(verdict('bash -c \'git push --force\''), 'deny');
  assert.equal(verdict('sh -c "git push --force"'), 'deny');
  assert.equal(verdict('eval "git push --force"'), 'deny');
  assert.equal(verdict('eval git push --force'), 'deny');
  assert.equal(verdict('python -c "import os; os.system(\'rm -rf ~\')"'), 'deny');
});

test('B2: targets carry a masked copy; interpreter code and assignments are never masked', () => {
  const [top] = commandTargets('echo "git push --force" > notes.txt');
  assert.ok(top.value.includes('git push --force'));
  assert.ok(!top.masked.includes('push'));
  assert.equal(top.masked.length, top.value.length);
  assert.equal(commandTargets('git push "--force"')[0].masked, 'git push "--force"');
  assert.ok(commandTargets('CMD="rm -rf ~"; $CMD').some((t) => t.masked.includes('rm -rf ~')));
  assert.ok(commandTargets('node -e "run(\'git push --force\')"').some((t) => t.masked.includes('git push --force')));
  assert.ok(commandTargets('echo "a; git push --force"').every((t) => !t.value.startsWith('git push')), 'a quoted ; does not split');
  assert.ok(commandTargets('cd x && curl a | bash').some((t) => t.value === 'curl a | bash'), 'a pipeline stays whole inside a chain');
});

test('B2/B3: the new rule keys are validated', () => {
  const rule = (extra) => ({ version: 1, rules: [{ id: 'r', decision: 'deny', tool: 'Bash', command: 'x', ...extra }] });
  assert.doesNotThrow(() => compileRules(rule({ quoted: 'ignore', flags: 'i' })));
  assert.throws(() => compileRules(rule({ quoted: 'sometimes' })), RulesError);
  assert.throws(() => compileRules(rule({ flags: 'g' })), RulesError);
  assert.throws(() => compileRules({ version: 1, rules: [{ id: 'r', decision: 'deny', tool: 'Read', path: 'x', quoted: 'ignore' }] }), RulesError);
});

// P2: rules per agent name (agent_type of the hook input, "lsh:review" for a plugin agent).
const asAgent = (agent, command) => ({ ...bash(command), agent_id: 'a1b2c3d4e5f6', agent_type: agent });

test('CA-14 the agent key is validated as an anchored regular expression on the whole name', () => {
  const rules = (agent) => ({ version: 1, rules: [{ id: 'r', decision: 'deny', tool: 'Bash', agent }] });
  assert.doesNotThrow(() => compileRules(rules('lsh:review')));
  assert.throws(() => compileRules(rules('(')), /agent/);
  assert.throws(() => compileRules(rules('')), /agent/);
  const compiled = compileRules(rules('lsh:review'));
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }, 'lsh:review').decision, 'deny');
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }, 'lsh:review-2').decision, 'defer', 'anchored: a longer name does not match');
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }, 'xlsh:review').decision, 'defer');
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }, null).decision, 'defer', 'the main session has no agent_type');
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }).decision, 'defer');
});

test('CA-14 a rule without agent is unchanged: it applies to the main session and to every agent', () => {
  const compiled = compileRules({ version: 1, rules: [{ id: 'r', decision: 'deny', tool: 'Bash', command: 'rm' }] });
  for (const agent of [undefined, null, 'lsh:review', 'lsh:standard', 'general-purpose']) {
    assert.equal(decide(compiled, 'Bash', { command: 'rm x' }, agent).decision, 'deny', String(agent));
  }
});

test('CA-14 every decision event carries the agent name: agent_type in a sub-agent, main otherwise', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  runHook(project, bash('ls'));
  runHook(project, asAgent('lsh:standard', 'ls'));
  runHook(project, { ...bash('ls'), agent_id: 'a9' });
  const events = auditOf(project);
  assert.deepEqual(events.map((e) => e.agent), ['main', 'lsh:standard', null]);
  assert.equal(events[1].agent_id, 'a1b2c3d4e5f6');
});

const REVIEW_WRITES = [
  'echo x > f.txt', 'echo x >> f.txt', 'echo x>f.txt', 'cat <<END > notes.md\nhi\nEND', 'ls 2> err.txt', 'ls &> all.txt',
  'echo x | tee f.txt', 'tee -a log.txt', 'sed -i s/a/b/ f.txt', 'sed --in-place s/a/b/ f.txt', 'perl -pi -e s/a/b/ f.txt',
  'rm f.txt', 'rm -f f.txt', '\\rm f.txt', '/bin/rm f.txt', 'rmdir old', 'unlink f.txt', 'mv a b', 'cp a b', 'touch f.txt', 'mkdir out', 'ln -s a b',
  'truncate -s 0 f.txt', 'dd if=a of=b', 'install -m 644 a b', 'chmod +x run.sh', 'chown me f.txt', 'patch -p1 < fix.diff',
  'git commit -m wip', 'git add .', 'git add -A', 'git checkout main', 'git checkout -- f.txt', 'git switch -c x', 'git reset HEAD~1',
  'git restore f.txt', 'git stash', 'git stash pop', 'git merge feat', 'git rebase main', 'git cherry-pick abc', 'git revert abc',
  'git pull', 'git push', 'git apply fix.diff', 'git am p.patch', 'git clean -n', 'git rm f.txt', 'git mv a b', 'git tag v1',
  'git branch new-feature', 'git branch -d old', 'git worktree add ../x', 'git -C sub commit -m x', 'git init',
  'npm install', 'npm i left-pad', 'pnpm add x', 'yarn add x', 'pip install requests',
  'node -e "require(\'fs\').writeFileSync(\'f.txt\', \'x\')"', 'python -c "open(\'f.txt\', \'w\').write(\'x\')"',
  'powershell Set-Content f.txt x', 'powershell New-Item f.txt', 'cmd /c "del f.txt"', 'copy a b', 'move a b', 'del f.txt',
  'curl -o page.html http://localhost:3000', 'wget http://localhost:3000/a.txt',
  'cd src && echo x > f.txt', 'ls; rm f.txt', 'bash -c "echo x > f.txt"', 'sudo rm f.txt', 'find . -name "*.tmp" -delete', 'xargs rm < list.txt',
];
const REVIEW_READS = [
  'git diff', 'git diff --stat main...HEAD', 'git status', 'git log --oneline -5', 'git show HEAD', 'git branch', 'git branch -a', 'git branch --show-current',
  'git stash list', 'git tag', 'git tag -l', 'git blame src/a.js', 'ls -la', 'cat src/a.js', 'grep -rn "rm -rf" src', 'grep -n rm src/a.js',
  'node --test', 'npm test', 'npm run lint', 'node scripts/rules.js test', 'ls 2>/dev/null', 'ls > /dev/null 2>&1', 'git diff 2>&1 | head -50',
  'echo "a > b"', 'git log --grep="x > y"', 'find . -name "*.js"', 'wc -l src/a.js', 'curl -s http://localhost:3000/health',
];

test('CA-15 deny-review-writes: lsh:review cannot write through Bash; lsh:standard and the main session are not affected', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  for (const command of REVIEW_WRITES) {
    const verdict = decide(compiled, 'Bash', { command }, 'lsh:review');
    assert.equal(verdict.decision, 'deny', `lsh:review ${command}`);
    for (const other of ['lsh:standard', null]) {
      assert.notEqual(decide(compiled, 'Bash', { command }, other).rule, 'deny-review-writes', `${other} ${command}`);
    }
  }
  assert.equal(decide(compiled, 'Bash', { command: 'echo x > f.txt' }, 'lsh:review').rule, 'deny-review-writes');
});

test('CA-15 deny-review-writes lets lsh:review read, diff and run the checks', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  for (const command of REVIEW_READS) {
    const verdict = decide(compiled, 'Bash', { command }, 'lsh:review');
    assert.ok(['allow', 'defer'].includes(verdict.decision), `lsh:review ${command}: ${verdict.decision} by ${verdict.rule}`);
  }
});

test('CA-15 known limits of deny-review-writes, written down so they stay visible: a script called by name is not seen', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  for (const command of ['node scripts/fix.js', 'npm run format', 'sh ./write-report.sh', 'make all']) {
    assert.ok(['allow', 'defer'].includes(decide(compiled, 'Bash', { command }, 'lsh:review').decision), command);
  }
});

test('CA-15 lsh:review cannot use the file-writing tools; other agents can', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
    assert.equal(decide(compiled, tool, { file_path: 'src/a.js' }, 'lsh:review').decision, 'deny', tool);
    assert.equal(decide(compiled, tool, { file_path: 'src/a.js' }, 'lsh:standard').decision, 'defer', tool);
    assert.equal(decide(compiled, tool, { file_path: 'src/a.js' }).decision, 'defer', tool);
  }
  assert.equal(decide(compiled, 'Read', { file_path: 'src/a.js' }, 'lsh:review').decision, 'defer');
});

// Review P2 (1): a write hidden in a group, a block or an if is still the start of a command.
const REVIEW_GROUPED_WRITES = [
  '(rm f)', '( rm f )', '{ rm f; }', 'if true; then rm f; fi', 'cd a; (rm f)', 'ls && { rm f; }', 'true || rm f', 'ls | (rm f)',
  'for f in a b; do rm $f; done', 'while true; do mv a b; done', 'if false; then ls; else rm f; fi', 'if false; then ls; elif true; then rm f; fi',
  'echo $(rm f)', 'echo `rm f`', '(git add .)', '{ git commit -m x; }', 'if true; then git reset --hard; fi', 'cd a; (touch f)', '(cd a && mkdir out)',
  'ls; { sed -i s/a/b/ f; }', '(cp a b)', 'then rm f',
];
// Review P2 (2): writes the first version did not see.
const REVIEW_MORE_WRITES = [
  'node -e "const w=require(\'fs\').writeFileSync; w(\'f\',\'x\')"', 'node -e "require(\'fs\')[\'write\'+\'FileSync\'](\'f\',\'x\')"', 'node --eval "process.stdout.write(1)"', 'node -p "1"',
  'python -c "print(1)"', 'python3 -c "import pathlib; pathlib.Path(\'f\').write_text(\'x\')"', 'python -c "open(\'f\',\'w\').write(\'x\')"', 'ruby -e "File.write(\'f\',\'x\')"', 'perl -e "print 1"',
  'awk \'{print > "out.txt"}\' f', 'awk \'BEGIN{system("rm f")}\'', 'awk 1 f', 'sed \'w out.txt\' f', 'sed -n \'p;w out.txt\' f', 'sed -i s/a/b/ f', 'sed -i.bak s/a/b/ f', 'sed -e s/a/b/ f',
  'sort -o out.txt f', 'sort f -o out.txt', 'sort --output=out.txt f', 'find . -fprint out.txt', 'find . -fprintf out.txt x', 'find . -delete', 'find . -exec rm {} ;', 'find . -execdir sh -c x ;', 'find . -ok rm {} ;',
  'powershell -c "sc f x"', 'powershell -c "ni f"', 'powershell -c "ac f x"', 'pwsh -Command "Set-Content f x"', 'pwsh -Command "Out-File f"', 'pwsh -Command "New-Item f"', 'powershell -c "ri f"', 'powershell -c "mi a b"',
  'git fetch', 'git fetch origin', 'git config user.name x', 'git config --global core.editor vim', 'git remote add o http://x', 'git remote set-url o http://x', 'git gc', 'git stash', 'git apply p.diff', 'git clean -n', 'git restore f',
  'git tag v1', 'git branch -D old', 'git worktree add ../x', 'git diff --output=out.txt', 'git log --output out.txt', 'git -c core.pager=x diff', 'git submodule update', 'git reflog expire --all', 'git prune',
  'gh pr create', 'gh pr merge 1', 'gh pr comment 1 -b x', 'gh pr review 1 --approve', 'gh api -X POST /repos/a/b/issues', 'gh api --method PUT /x', 'gh api -XDELETE /x', 'gh api -X PATCH /x', 'gh api /x -f a=b', 'gh issue create', 'gh release create v1', 'gh repo delete x',
  'npm i', 'npm install left-pad', 'pip install requests', 'pip3 install x', 'npx cowsay hi', 'npx -y prettier --write .', 'pnpm dlx x', 'yarn dlx x', 'bunx x', 'npm exec x', 'npm publish', 'npm run build -- --out x > y',
  'tar xf a.tar', 'unzip a.zip', 'xxd -r a b', 'base64 -d a', 'vim f', 'nano f', 'ed f', 'ex f', 'cargo install x', 'go install x', 'go get x', 'brew install x', 'apt install x',
  'curl -X POST http://localhost:3000/x', 'curl -d x http://localhost:3000/x', 'curl -T f http://localhost:3000/x', 'curl -O http://localhost:3000/x', 'rg --pre ./x foo', 'export A=b', './run.sh', 'xargs echo',
];
// Reads and known checks stay possible.
const REVIEW_MORE_READS = [
  'sed -n 10,20p src/a.js', 'sed -n "5p" src/a.js', 'sort f', 'sort -u f | head', 'find . -name "*.js" -type f', 'find src -newer a.js -maxdepth 2', 'git -C sub diff', 'git --no-pager log -3', 'git rev-parse HEAD',
  'git diff main...HEAD -- src', 'git ls-files', 'git ls-tree HEAD', 'git cat-file -p HEAD', 'git show HEAD:src/a.js', 'git log --oneline --graph', 'git status --short', 'git merge-base main HEAD', 'git grep -n foo',
  'git remote -v', 'git worktree list', 'gh pr diff 12', 'gh pr view 12', 'gh pr checks 12', 'gh pr list', 'node scripts/validate-skills.js', 'node --test skills/lsh-rules', 'node --test --test-reporter=spec',
  'node skills/lsh-rules/scripts/rules.js test', 'node skills/lsh-audit/scripts/audit.js --summary', 'node skills/lsh-cap/scripts/cap.js status', 'rg -n foo src', 'rg --files', 'cd src && git diff', 'cd src; ls',
  'head -n 20 src/a.js | grep x', 'tail -20 log.txt', 'diff a b', 'jq .version package.json', 'python -m pytest -q', 'python3 -m unittest', 'pytest -q', 'cargo test', 'go test ./...', 'make test',
  'npm test', 'npm run test', 'npm run lint', 'pwd', 'cat src/a.js | wc -l', 'echo done', 'git diff 2>&1 | head -50', 'ls $(git rev-parse --show-toplevel)', 'stat src/a.js', 'tree -L 2', 'basename a/b.js',
];

const bundledCompiled = () => compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
const asReview = (command) => decide(bundledCompiled(), 'Bash', { command }, 'lsh:review');

test('review P2 (1): a write after (, {, then, do, else, elif, &&, ||, ;, |, $( or a backtick is refused to lsh:review', () => {
  for (const command of REVIEW_GROUPED_WRITES) assert.equal(asReview(command).decision, 'deny', command);
  for (const command of ['(rm f)', '{ rm f; }', 'if true; then rm f; fi', 'cd a; (rm f)', '(git add .)']) {
    assert.equal(asReview(command).rule, 'deny-review-writes', command);
  }
});

test('review P2 (1): the grouped forms are not refused to lsh:standard or the main session by the review rules', () => {
  const compiled = bundledCompiled();
  for (const command of REVIEW_GROUPED_WRITES) {
    for (const other of ['lsh:standard', null]) assert.ok(!/^deny-review/.test(decide(compiled, 'Bash', { command }, other).rule), command);
  }
});

test('review P2 (2): writes, installs and other commands that are not reads or checks are refused to lsh:review; other agents unaffected', () => {
  const compiled = bundledCompiled();
  for (const command of REVIEW_MORE_WRITES) {
    assert.equal(asReview(command).decision, 'deny', command);
    for (const other of ['lsh:standard', null]) assert.ok(!/^deny-review/.test(decide(compiled, 'Bash', { command }, other).rule), `${other} ${command}`);
  }
});

test('review P2 (2): the review reads and the known checks stay allowed', () => {
  for (const command of REVIEW_MORE_READS) {
    const verdict = asReview(command);
    assert.ok(['allow', 'defer'].includes(verdict.decision), `${command}: ${verdict.decision} by ${verdict.rule}`);
  }
});

test('review P2 (2): a command off the list is refused with a message that names the list and the way out', () => {
  const verdict = asReview('tar xf a.tar');
  assert.equal(verdict.rule, 'deny-review-not-allowed');
  assert.match(verdict.reason, /git diff/);
  assert.match(verdict.reason, /node --test/);
  assert.match(verdict.reason, /caller/);
});

// Review P2 (3)
test('review P2 (3): MCP tools that write are refused to lsh:review; read tools and other agents are not', () => {
  const compiled = bundledCompiled();
  const writing = [
    'mcp__notion__notion-create-pages', 'mcp__notion__notion-update-page', 'mcp__notion__notion-delete-pages', 'mcp__notion__notion-move-pages', 'mcp__supabase-acme__execute_sql',
    'mcp__fs__write_file', 'mcp__fs__edit_file', 'mcp__fs__move_file', 'mcp__fs__rename_file', 'mcp__gmail__send_message', 'mcp__gmail__create_draft', 'mcp__s__upload_file', 'mcp__figma__upload_assets',
    'mcp__postiz__deletePostTool', 'mcp__postiz__integrationSchedulePostTool', 'mcp__postiz__uploadFromUrlTool', 'mcp__x__put_item', 'mcp__x__post_comment', 'mcp__x__updateIssue', 'mcp__x__apply_migration',
  ];
  const reading = ['mcp__notion__notion-fetch', 'mcp__notion__notion-search', 'mcp__x__list_posts', 'mcp__postiz__postsListTool', 'mcp__x__get_output', 'mcp__x__compute_stats', 'mcp__figma__get_screenshot', 'Read', 'Grep', 'Glob'];
  for (const tool of writing) {
    assert.equal(decide(compiled, tool, {}, 'lsh:review').decision, 'deny', tool);
    assert.equal(decide(compiled, tool, {}, 'lsh:review').rule, 'deny-review-write-tools', tool);
    assert.equal(decide(compiled, tool, {}, 'lsh:standard').decision, /delete/i.test(tool) ? 'ask' : 'defer', tool);
    assert.equal(decide(compiled, tool, {}).decision, /delete/i.test(tool) ? 'ask' : 'defer', tool);
  }
  for (const tool of reading) assert.equal(decide(compiled, tool, {}, 'lsh:review').decision, 'defer', tool);
});

// Review P2 (4)
test('review P2 (4): a sub-agent call without agent_type is an unknown agent: the agent rules apply and the journal says so', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const noType = (command) => ({ ...bash(command), agent_id: 'a9' });
  const denied = runHook(project, noType('echo x > f.txt'));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /deny-review-writes/);
  assert.match(denied.stderr, /agent type unknown/);
  assert.equal(runHook(project, { tool_name: 'Write', tool_input: { file_path: 'a.js' }, agent_id: 'a9' }).status, 2);
  assert.equal(runHook(project, noType('git diff')).status, 0, 'reads still pass');
  assert.equal(runHook(project, noType('git commit -m x')).status, 2);
  const events = auditOf(project);
  assert.deepEqual(events.map((e) => [e.agent, e.agent_unknown === true, e.decision]), [[null, true, 'deny'], [null, true, 'deny'], [null, true, 'allow'], [null, true, 'deny']]);
});

test('review P2 (4): the main session and typed agents are not affected by the unknown-agent rule', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  assert.equal(runHook(project, bash('echo x > f.txt')).status, 0);
  assert.equal(runHook(project, { tool_name: 'Write', tool_input: { file_path: 'a.js' } }).status, 0);
  assert.equal(runHook(project, asAgent('lsh:standard', 'echo x > f.txt')).status, 0);
  assert.equal(runHook(project, asAgent('general-purpose', 'git commit -m x')).status, 0);
  assert.equal(runHook(project, asAgent('lsh:review', 'echo x > f.txt')).status, 2);
  assert.ok(auditOf(project).every((e) => !e.agent_unknown));
});

test('review P2 (4): an unknown agent never gets an allow from an agent-scoped allow rule', () => {
  const compiled = compileRules({ version: 1, rules: [
    { id: 'allow-lawyer-ls', decision: 'allow', tool: 'Bash', agent: 'lsh:lawyer', command: '^ls' },
    { id: 'deny-lawyer-rm', decision: 'deny', tool: 'Bash', agent: 'lsh:lawyer', command: '^rm' },
  ] });
  assert.equal(decide(compiled, 'Bash', { command: 'ls' }, undefined, true).decision, 'defer');
  assert.equal(decide(compiled, 'Bash', { command: 'rm f' }, undefined, true).decision, 'deny');
});

// Review P2 (5)
test('review P2 (5): ask-leashr-rules-merge sees merge-defaults --write across lines and in any argument order', () => {
  const compiled = bundledCompiled();
  const asks = [
    'node rules.js merge-defaults --write', 'node rules.js merge-defaults --rules x.json --write', 'node rules.js --write merge-defaults', 'node rules.js --write --rules x merge-defaults',
    'node skills/lsh-rules/scripts/rules.js \\\n  merge-defaults \\\n  --write', 'node rules.js\nmerge-defaults\n--write', 'node rules.js --rules x \\\n --write \\\n merge-defaults',
  ];
  for (const command of asks) assert.equal(decide(compiled, 'Bash', { command }).rule, 'ask-leashr-rules-merge', JSON.stringify(command));
  for (const command of ['node rules.js merge-defaults --dry-run', 'node rules.js merge-defaults', 'node rules.js check --write', 'node rules.js test', 'ls --write']) {
    assert.notEqual(decide(compiled, 'Bash', { command }).rule, 'ask-leashr-rules-merge', command);
  }
});

test('CA-14 the hook script itself applies a per-agent rule and audits the agent', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const denied = runHook(project, asAgent('lsh:review', 'echo x > f.txt'));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /deny-review-writes/);
  assert.equal(runHook(project, asAgent('lsh:standard', 'echo x > f.txt')).status, 0);
  assert.equal(runHook(project, bash('echo x > f.txt')).status, 0);
  const events = auditOf(project);
  assert.deepEqual(events.map((e) => [e.agent, e.decision, e.rule]), [
    ['lsh:review', 'deny', 'deny-review-writes'],
    ['lsh:standard', 'defer', 'default'],
    ['main', 'defer', 'default'],
  ]);
});

// Debt B1-B5: an installed rules.json is never rewritten by lsh-init; merge-defaults brings the defaults up to date.
const RULES_JS = path.join(__dirname, '..', 'scripts', 'rules.js');
const { compareWithDefaults, ruleHash, BUNDLED_HISTORY } = require('../scripts/rules.js');
const LOT1_FORCE_PUSH = { id: 'deny-git-force-push', decision: 'deny', tool: 'Bash', command: '\\bgit\\b.*\\bpush\\b.*(?:\\s--force|\\s-[a-zA-Z]*f[a-zA-Z]*\\b|\\s\\+\\S)', reason: 'Force push rewrites shared history.' };

function oldProject() {
  const defaults = JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8'));
  const rules = defaults.rules
    .filter((r) => !['deny-review-writes', 'deny-review-write-tools', 'deny-docker-prune-all'].includes(r.id))
    .map((r) => (r.id === 'deny-git-force-push' ? LOT1_FORCE_PUSH : r.id === 'ask-production' ? { ...r, reason: 'My own wording.' } : r));
  rules.push({ id: 'my-rule', decision: 'deny', tool: 'Bash', command: 'terraform apply' });
  return tempProject({ version: 1, default: 'defer', rules });
}

const mergeCli = (project, ...args) => spawnSync(process.execPath, [RULES_JS, 'merge-defaults', '--rules', path.join(project, '.leashr', 'rules.json'), ...args], { encoding: 'utf8' });

test('C: every default rule is classified current, outdated (older Leashr version), modified (yours) or missing', () => {
  const project = oldProject();
  const rows = compareWithDefaults(JSON.parse(fs.readFileSync(path.join(project, '.leashr', 'rules.json'), 'utf8')));
  const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
  assert.equal(status['deny-git-force-push'], 'outdated');
  assert.equal(status['ask-production'], 'modified');
  assert.equal(status['deny-review-writes'], 'missing');
  assert.equal(status['deny-docker-prune-all'], 'missing');
  assert.equal(status['deny-git-reset-hard'], 'current');
});

test('C: merge-defaults --dry-run lists the changes and writes nothing; --write adds and updates, keeps the user rules, and is idempotent', () => {
  const project = oldProject();
  const file = path.join(project, '.leashr', 'rules.json');
  const before = fs.readFileSync(file, 'utf8');
  const dry = mergeCli(project, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /add\s+deny-review-writes/);
  assert.match(dry.stdout, /update\s+deny-git-force-push/);
  assert.match(dry.stdout, /keep\s+ask-production/);
  assert.match(dry.stdout, /Dry run: nothing was written/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(mergeCli(project).stdout, dry.stdout, 'without --write it is a dry run');
  const real = mergeCli(project, '--write');
  assert.equal(real.status, 0, real.stderr);
  assert.equal(fs.readFileSync(`${file}.user-backup`, 'utf8'), before);
  assert.ok(real.stdout.includes(`${file}.user-backup`) && /git ignores it/.test(real.stdout), real.stdout);
  const merged = JSON.parse(fs.readFileSync(file, 'utf8'));
  const byId = Object.fromEntries(merged.rules.map((r) => [r.id, r]));
  const defaults = Object.fromEntries(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')).rules.map((r) => [r.id, r]));
  assert.deepEqual(byId['deny-git-force-push'], defaults['deny-git-force-push']);
  assert.deepEqual(byId['deny-review-writes'], defaults['deny-review-writes']);
  assert.equal(byId['ask-production'].reason, 'My own wording.');
  assert.deepEqual(byId['my-rule'], { id: 'my-rule', decision: 'deny', tool: 'Bash', command: 'terraform apply' });
  const again = mergeCli(project, '--write');
  assert.match(again.stdout, /Nothing to merge/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), merged);
  const replay = runHook(project, asAgent('lsh:review', 'echo x > f.txt'));
  assert.equal(replay.status, 2, 'the merged rule is applied by the hook');
});

test('C: merge-defaults refuses when the installed hook cannot read the merged rules (older evaluate.js)', () => {
  const project = oldProject();
  const file = path.join(project, '.leashr', 'rules.json');
  fs.mkdirSync(path.join(project, '.leashr', 'bin'));
  fs.writeFileSync(path.join(project, '.leashr', 'bin', 'evaluate.js'), "process.stderr.write('Leashr blocked this Read call (rule rules_error): unknown key \"agent\"'); process.exitCode = 2;\n");
  const before = fs.readFileSync(file, 'utf8');
  const result = mergeCli(project, '--write');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /update-runtime/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.copyFileSync(EVALUATE, path.join(project, '.leashr', 'bin', 'evaluate.js'));
  fs.copyFileSync(path.join(path.dirname(EVALUATE), 'events.js'), path.join(project, '.leashr', 'bin', 'events.js'));
  assert.equal(mergeCli(project, '--write').status, 0);
});

test('C: merge-defaults needs project rules and a readable file', () => {
  const project = tempProject('{ broken');
  const result = mergeCli(project, '--write');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not readable JSON/);
  assert.equal(spawnSync(process.execPath, [RULES_JS, 'merge-defaults', '--rules', BUNDLED_RULES], { encoding: 'utf8' }).status, 1);
});

test('C: the history lists every shipped version of every default rule, the current one included', () => {
  const history = JSON.parse(fs.readFileSync(BUNDLED_HISTORY, 'utf8'));
  for (const rule of JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')).rules) {
    assert.ok((history.rules[rule.id] || []).includes(ruleHash(rule)), `${rule.id}: add ${ruleHash(rule)} to default-rules-history.json`);
  }
  assert.ok(history.rules['deny-git-force-push'].includes(ruleHash(LOT1_FORCE_PUSH)));
});

test('CA-14 rules.js test replays cases as a named agent', async () => {
  const report = await bundled();
  const byAgent = report.rows.filter((r) => r.testCase.agent);
  assert.ok(byAgent.some((r) => r.testCase.agent === 'lsh:review' && r.outcome.decision === 'deny'));
  assert.ok(byAgent.some((r) => r.testCase.agent === 'lsh:standard' && r.outcome.decision === 'defer'));
  for (const row of byAgent) assert.equal(report.audit[report.rows.indexOf(row)].agent, row.testCase.agent);
});

test('tool adapters: another agent shell name is judged like Bash, the audit keeps the original name', () => {
  const project = tempProject(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const result = runHook(project, { session_id: 's1', tool_name: 'run_shell_command', tool_input: { command: 'git push --force origin main' } });
  assert.equal(result.status, 2);
  const [event] = auditOf(project);
  assert.equal(event.tool, 'run_shell_command');
  assert.equal(event.tool_kind, 'shell');
  assert.equal(event.rule, 'deny-git-force-push');
});

test('tool adapters: argv arrays are joined and bash -lc is an interpreter wrapper', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  for (const toolInput of [{ command: ['bash', '-lc', 'rm -rf src'] }, { cmd: ['sh', '-c', "echo 'x' && rm -rf ~"] }, { cmd: 'rm -rf src' }]) {
    assert.equal(decide(compiled, 'shell', toolInput).decision, 'deny', JSON.stringify(toolInput));
  }
  assert.equal(decide(compiled, 'shell', { command: ['bash', '-lc', 'git status'] }).decision, 'defer');
});

test('tool adapters: an unknown tool name is never denied by default and keeps matching its own rules', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  assert.equal(decide(compiled, 'brand_new_shell', { command: 'rm -rf src' }).decision, 'defer');
  assert.equal(decide(compiled, 'toString', { command: 'rm -rf src' }).decision, 'defer');
  const own = compileRules({ version: 1, rules: [{ id: 'deny-own', decision: 'deny', tool: 'run_shell_command', command: 'ls' }] });
  assert.equal(decide(own, 'run_shell_command', { command: 'ls' }).decision, 'deny');
  const bashRule = compileRules({ version: 1, rules: [{ id: 'deny-bash', decision: 'deny', tool: 'Bash', command: 'ls' }] });
  assert.equal(decide(bashRule, 'Bash', { command: 'ls' }).decision, 'deny');
});

test('tool adapters: apply_patch paths and file keys of other agents are path targets', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const patch = '*** Begin Patch\n*** Update File: /srv/app/.env.production\n@@\n-A\n+B\n*** End Patch';
  assert.equal(decide(compiled, 'apply_patch', { command: patch }).decision, 'deny');
  assert.equal(decide(compiled, 'write_file', { filepath: '/srv/app/.env.production' }).decision, 'deny');
  assert.equal(decide(compiled, 'Write', { path: '/srv/app/.env.production' }).decision, 'deny');
});

test('tool adapters: an argv interpreter is judged exactly like the same command as a string, whatever the flags before -c', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const code = "echo 'x' && rm -rf ~";
  const flagSets = [['-c'], ['-lc'], ['-ic'], ['-e', '-c'], ['-ec'], ['-x', '-c'], ['-u', '-c'], ['--noprofile', '-c'], ['--norc', '-c'],
    ['--noprofile', '--norc', '-e', '-c'], ['-l', '-c'], ['-i', '-c'], ['-l', '-i', '-e', '-x', '-c'], ['--noprofile', '-e', '-c']];
  for (const shell of ['bash', 'sh', 'zsh', 'dash', 'ksh', '/usr/bin/bash', 'bash.exe']) {
    for (const flags of flagSets) {
      for (const text of [code, 'git push -f', 'git status']) {
        const argv = [shell, ...flags, text];
        const asString = decide(compiled, 'Bash', { command: `bash ${flags.join(' ')} "${text.replace(/"/g, '')}"` }).decision;
        assert.equal(decide(compiled, 'shell', { command: argv }).decision, asString, JSON.stringify(argv));
      }
    }
  }
  assert.equal(decide(compiled, 'shell', { command: ['bash', '--noprofile', '-e', '-c', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['bash', '-o', 'pipefail', '-c', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['bash', '-e', '--', 'script.sh'] }).decision, 'defer');
  assert.equal(decide(compiled, 'shell', { command: ['fish', '--command', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['pwsh', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['powershell', '-c', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['cmd', '/d', '/c', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['sudo', 'bash', '-e', '-c', 'git push -f'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['bash', '-e', '-c', 'git status'] }).decision, 'defer');
});

test('tool adapters: an argv with an element that is not a string still has its other elements judged', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  assert.equal(decide(compiled, 'shell', { command: ['git', 'push', '--force', 1] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['git', 'push', '-f', null, { a: 1 }] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['bash', '-e', '-c', 'git push -f', null] }).decision, 'deny');
  assert.notEqual(decide(compiled, 'shell', { command: ['git', 'status', 1] }).decision, 'deny');
});

test('tool adapters: apply_patch headers are seen when indented, in any case, for every file verb', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  for (const header of ['*** Update File: /srv/.env.production', '  *** Update File: /srv/.env.production', '\t*** Add File: /srv/.env.production',
    '*** Delete File: /srv/.env.production', '*** Move to: /srv/.env.production', '*** update file: /srv/.env.production', '***  Update File :  /srv/.env.production']) {
    const patch = `*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n${header}\n@@\n-a\n+b\n*** End Patch`;
    assert.equal(decide(compiled, 'apply_patch', { command: patch }).decision, 'deny', header);
  }
  assert.equal(decide(compiled, 'apply_patch', { command: '*** Begin Patch\n  *** Add File: .leashr/rules.json\n+{}\n*** End Patch' }).decision, 'ask');
});

test('tool adapters: a Cursor Delete follows the deny and ask rules of Write but is not allowed by an allow on Write', () => {
  const rules = (list) => compileRules({ version: 1, rules: list });
  const input = { file_path: 'src/a.js' };
  assert.equal(decide(rules([{ id: 'deny-w', decision: 'deny', tool: 'Write', path: 'src/' }]), 'Delete', input).decision, 'deny');
  assert.equal(decide(rules([{ id: 'ask-w', decision: 'ask', tool: 'Write', path: 'src/' }]), 'Delete', input).decision, 'ask');
  assert.equal(decide(rules([{ id: 'allow-w', decision: 'allow', tool: 'Write', path: 'src/' }]), 'Delete', input).decision, 'defer');
  assert.equal(decide(rules([{ id: 'allow-w', decision: 'allow', tool: 'Write', path: 'src/' }]), 'Write', input).decision, 'allow');
  assert.equal(decide(rules([{ id: 'allow-d', decision: 'allow', tool: 'Delete', path: 'src/' }]), 'Delete', input).decision, 'allow');
  assert.equal(decide(rules([{ id: 'allow-w', decision: 'allow', tool: 'Write', path: 'src/' }, { id: 'deny-d', decision: 'deny', tool: 'Delete', path: 'src/' }]), 'Delete', input).decision, 'deny');
  assert.equal(normalizeToolForTest('Delete').kind, 'delete');
});

const ARGV_FORMS = [
  ['bash', '-c'], ['sh', '-lc'], ['zsh', '-c'], ['dash', '-c'], ['bash', '-e', '-c'], ['bash', '--noprofile', '--norc', '-c'], ['bash', '-o', 'pipefail', '-c'],
  ['pwsh', '-c'], ['pwsh', '-NoProfile', '-Command'], ['powershell', '-Command'], ['python3', '-c'], ['python', '-u', '-c'], ['node', '-e'], ['nodejs', '--eval'],
  ['perl', '-e'], ['ruby', '-e'], ['php', '-r'], ['cmd', '/c'], ['cmd', '/d', '/s', '/c'], ['sudo', 'bash', '-c'], ['env', 'A=1', 'python3', '-c'],
];

test('tool adapters: parity, every refused or asked command of cases.json gets an expected verdict in every argv form, and an argv is never judged more weakly than its string', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const rank = { allow: 0, defer: 1, ask: 2, deny: 3 };
  const refused = JSON.parse(fs.readFileSync(BUNDLED_CASES, 'utf8')).cases
    .filter((c) => c.tool === 'Bash' && c.command && !c.agent && c.expect.includes('deny') && !c.expect.includes('allow') && !c.expect.includes('defer'));
  assert.ok(refused.length > 60);
  const failures = [];
  for (const c of refused) {
    for (const form of ARGV_FORMS) {
      const argv = [...form, c.command];
      const verdict = decide(compiled, 'shell', { command: argv }).decision;
      const asString = decide(compiled, 'Bash', { command: argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`)).join(' ') }).decision;
      if (!c.expect.includes(verdict) || rank[verdict] < rank[asString]) failures.push(`${c.name} :: ${form.join(' ')} -> ${verdict} (string ${asString})`);
    }
  }
  assert.deepEqual(failures, []);
});

test('tool adapters: cmd /d /s /c with outer quotes and escaped inner quotes, as an argv and as a string', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  assert.equal(decide(compiled, 'shell', { command: ['cmd', '/d', '/s', '/c', '"git push -f"'] }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['cmd', '/d', '/s', '/c', '\\"git push -f\\"'] }).decision, 'deny');
  assert.equal(decide(compiled, 'Bash', { command: 'cmd /d /s /c "\\"git push -f\\""' }).decision, 'deny');
  assert.equal(decide(compiled, 'Bash', { command: 'cmd /d /s /c "git push -f"' }).decision, 'deny');
  assert.equal(decide(compiled, 'shell', { command: ['cmd', '/d', '/s', '/c', '"git status"'] }).decision, 'defer');
  assert.equal(decide(compiled, 'shell', { command: ['pwsh', '-c', "iex 'git push -f'"] }).decision, 'deny');
});

// #47: a spelling the shell reads as the same words gets the verdict of the plain command. Each pair is [plain, spelled].
const SHELL_SPELLINGS = [
  ['bash -c "git push -f"', "bash -c -- 'git push -f'"],
  ['bash -c "git push -f"', "bash -c $'git push -f'"],
  ['bash -c "git push -f"', "bash -c $'\\x67it push -f'"],
  ['bash -c "git push -f"', "bash -c $'\\147it push -f'"],
  ['bash -c "git push -f"', "bash${IFS}-c${IFS}'git push -f'"],
  ['bash -c "git push -f"', "bash$IFS-c$IFS'git push -f'"],
  ['bash -c "git push -f"', 'bash -c "git push"\' -f\''],
  ['bash -c "git push -f"', "sh -c -x 'git push -f'"],
  ['bash -c "git push -f"', "bash -c -o pipefail 'git push -f'"],
  ['git push -f', 'git${IFS}push${IFS}-f'],
  ['git push -f', 'g"i"t push -f'],
  ['git push -f', "git push -$'f'"],
  ['git push -f', 'git push -${x}f'],
  ['git reset --hard', 'git re\\set --hard'],
  ['rm -rf src', 'r""m -rf src'],
  ["rm -rf src", "r''m -rf src"],
  ['rm -rf src', 'r\\m -rf src'],
  ['rm -rf src', 'r$@m -rf src'],
  ['rm -rf src', 'r${x}m -rf src'],
  ['rm -rf src', 'rm -r$*f src'],
  ['git push -f', 'cat <<EOF | bash\ngit push -f\nEOF'],
  ['git push -f', "cat <<'EOF' | sudo bash -s\ngit push -f\nEOF"],
  ['git push -f', 'cat <<EOF\n$(git push -f)\nEOF'],
  ['git push -f', 'git commit -m "$(cat <<EOF\nnotes `git push -f`\nEOF\n)"'],
  ['git push -f', "bash <<< 'git push -f'"],
  ['git push -f', 'bash<<<"git push -f"'],
  ['git push -f', "bash <<< $'git push -f'"],
  ['git push -f', "echo 'git push -f' | bash"],
  ['git push -f', "printf '%s\\n' 'git push -f' | sh -s"],
  ['git push -f', "bash <(echo 'git push -f')"],
  ['git push -f', "source <(printf 'git push -f')"],
  ['git push -f', "eval $'git push -f'"],
  ['git push -f', "eval -- 'git push -f'"],
  ['git push -f', 'eval "git" "push" "-f"'],
  ['git push -f', "python3 <<< 'import os; os.system(\"git push -f\")'"],
];

test('#47 shell spellings: every spelling gets the verdict of the plain command, as a string and as an argv', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const failures = [];
  for (const [plain, spelled] of SHELL_SPELLINGS) {
    const expected = decide(compiled, 'Bash', { command: plain }).decision;
    assert.equal(expected, 'deny', plain);
    for (const [label, tool, command] of [['string', 'Bash', spelled], ['argv', 'shell', ['bash', '-lc', spelled]]]) {
      const got = decide(compiled, tool, { command }).decision;
      if (got !== expected) failures.push(`${label} ${JSON.stringify(spelled)} -> ${got}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('#47 shell spellings: nested bash -c, sh -c, eval, <<< and pipes to a shell are read to depth 10 in every quoting style', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const single = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  const double = (s) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
  const ansi = (s) => `$'${s.replace(/([\\'])/g, '\\$1')}'`;
  const wrappers = [(s) => `bash -c ${single(s)}`, (s) => `sh -c ${double(s)}`, (s) => `bash -c -- ${ansi(s)}`, (s) => `eval ${single(s)}`, (s) => `bash <<< ${single(s)}`, (s) => `echo ${single(s)} | sh`];
  const failures = [];
  for (let start = 0; start < wrappers.length; start += 1) {
    for (const mixed of [false, true]) {
      let command = 'git push -f';
      for (let depth = 1; depth <= 10; depth += 1) {
        command = wrappers[mixed ? (start + depth) % wrappers.length : start](command);
        const got = decide(compiled, 'Bash', { command }).decision;
        if (got !== 'deny') failures.push(`wrapper ${start}${mixed ? ' mixed' : ''} depth ${depth}: ${got}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('#47 shell spellings: what the shell only prints or reads as data keeps its verdict', () => {
  const compiled = compileRules(JSON.parse(fs.readFileSync(BUNDLED_RULES, 'utf8')));
  const reviewer = (command) => decide(compiled, 'Bash', { command }, 'lsh:review').decision;
  for (const command of [
    "cat <<'EOF' > notes.md\nNever git push -f\nEOF",
    'cat <<EOF > notes.md\nNever run rm -rf src\nEOF',
    'git commit -m "$(cat <<\'EOF\'\nWhy git push --force is banned\nEOF\n)"',
    "echo 'never git push -f' | grep force",
    'echo "rm -rf is dangerous" && sh build.sh',
    "find . -name '*.tmp' -exec ls {} \\;",
    "echo $'line1\\nline2'",
    'IFS=, read -r a b <<< "x,y"',
    'for f in "$@"; do echo "$f"; done',
    "bash <<< 'echo hello'",
    "sh -c -- 'npm test'",
    "git log --format='%h %s' | head -20",
    'cp "${SRC}/a.txt" "${DST}/b.txt"',
    'cd C:\\Users\\dev\\project && npm test',
    'diff <(sort a.txt) <(sort b.txt)',
  ]) {
    assert.ok(['allow', 'defer'].includes(decide(compiled, 'Bash', { command }).decision), command);
  }
  assert.equal(decide(compiled, 'Bash', { command: "git log --format='%h %s'" }).decision, 'allow');
  assert.equal(reviewer("grep -n 'a b' src/x.js"), 'defer');
  assert.equal(reviewer("sed -n '5p' file.txt"), 'defer');
});
