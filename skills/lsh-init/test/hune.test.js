'use strict';
// #243 (feedback from a real project): Leashr must never get in the way of the project it guards.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { init, migrateHooks, BIN, LEGACY_BIN, SESSION_START, READ_TOOLS, READ_MATCHER, OTHER_MATCHER, STATUS_LINE } = require('../scripts/init.js');

const NO_USER = path.join(os.tmpdir(), 'lsh-init-no-user-settings', 'settings.json');
const SECRET = `.e${'nv'}`;
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function project({ git = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-hune-'));
  created.push(dir);
  if (git) fs.mkdirSync(path.join(dir, '.git'));
  init({ target: dir, userSettings: NO_USER });
  return dir;
}

const settingsOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
const SH = process.platform === 'win32' ? ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/sh.exe'].find((p) => fs.existsSync(p)) : '/bin/sh';
const shell = (command, input, env) => spawnSync(SH, ['-c', command], { input, encoding: 'utf8', env: { ...process.env, ...env } });
const payload = (tool, input, extra = {}) => JSON.stringify({ session_id: 'hune-test', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, ...extra });
const eventsOf = (dir) => {
  const folder = path.join(dir, '.mission', 'events');
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).flatMap((name) => fs.readFileSync(path.join(folder, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
};

test('CA-29 the two PreToolUse matchers split every tool name in two: reads to the open group, the rest to the closed group', () => {
  const read = new RegExp(READ_MATCHER);
  const other = new RegExp(OTHER_MATCHER);
  const names = [...READ_TOOLS, 'Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'mcp__github__get_file', 'mcp__fs__read_file', 'ReadX', 'XRead', 'LSP', 'Glob2', 'Grep ', ''];
  for (const name of names) {
    assert.equal(read.test(name) + other.test(name), 1, `"${name}" must match exactly one group`);
    assert.equal(read.test(name), READ_TOOLS.includes(name), `"${name}"`);
  }
});

test('CA-30 one Node process per tool call: hook.js judges the rules and the cap, each with its own journal event', { skip: !SH }, () => {
  const dir = project();
  const [readGroup, otherGroup] = settingsOf(dir).hooks.PreToolUse;
  assert.equal(settingsOf(dir).hooks.PreToolUse.filter((g) => JSON.stringify(g).includes('.leashr/bin/')).length, 2, 'two groups, never both on the same tool');
  const env = { CLAUDE_PROJECT_DIR: dir };
  const cases = [
    [readGroup, payload('Read', { file_path: 'README.md' }), 0],
    [readGroup, payload('Read', { file_path: SECRET }), 2],
    [otherGroup, payload('Bash', { command: 'rm -rf /' }), 2],
    [otherGroup, payload('Bash', { command: 'git status' }), 0],
  ];
  for (const [group, input, code] of cases) {
    const run = shell(group.hooks[0].command, input, env);
    assert.equal(run.status, code, `${input}\n${run.stderr}`);
  }
  const events = eventsOf(dir);
  assert.equal(events.filter((e) => e.source === 'lsh-rules').length, 4);
  assert.equal(events.filter((e) => e.source === 'lsh-cap').length, 4);
  assert.equal(events.find((e) => e.source === 'lsh-rules' && e.target === SECRET).decision, 'deny', 'CA-29: a secret read is still refused when the hook answers');
});

test('CA-30 hook.js: a cap stop wins, then a rule refusal, then a cap refusal; a cap warning is added to the rules answer', () => {
  const { combine } = require('../scripts/hook.js');
  const allow = { deny: false, rendered: { code: 0, stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'r' } })}\n`, stderr: '' } };
  const silent = { deny: false, rendered: { code: 0, stdout: '', stderr: '' } };
  const ruleDeny = { deny: true, rendered: { code: 2, stdout: '', stderr: 'rule' } };
  const capDeny = { deny: true, stop: false, rendered: { code: 2, stdout: '', stderr: 'cap' } };
  const capStop = { deny: true, stop: true, rendered: { code: 0, stdout: '{"continue":false}\n', stderr: 'stop' } };
  const warned = { deny: false, warned: true, rendered: { code: 0, stdout: `${JSON.stringify({ systemMessage: '80%' })}\n`, stderr: '' } };
  const quiet = { deny: false, rendered: { code: 0, stdout: '', stderr: '' } };
  assert.equal(combine(ruleDeny, capStop).stderr, 'stop');
  assert.equal(combine(ruleDeny, capDeny).stderr, 'rule');
  assert.equal(combine(allow, capDeny).stderr, 'cap');
  assert.deepEqual(JSON.parse(combine(allow, warned).stdout), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'r' }, systemMessage: '80%' });
  assert.equal(combine(silent, warned).stdout, warned.rendered.stdout);
  assert.equal(combine(allow, quiet), allow.rendered);
});

test('CA-30 hook.js gives the same decisions as evaluate.js and cap.js guard run apart', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, '.leashr', 'kill.json'), '{"on":false}');
  const bin = (name) => path.join(dir, '.leashr', 'bin', name);
  const node = (args, input) => spawnSync(process.execPath, args, { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  for (const input of [payload('Bash', { command: 'git push --force' }), payload('Bash', { command: 'npm publish' }), payload('Edit', { file_path: 'src/a.js' }), payload('Read', { file_path: SECRET }), 'not json']) {
    const one = node([bin('hook.js')], input);
    const rules = node([bin('evaluate.js')], input);
    const cap = node([bin('cap.js'), 'guard'], input);
    const expected = cap.status === 2 ? 2 : rules.status;
    assert.equal(one.status, expected, input);
    if (rules.status === 0 && cap.status === 0) assert.equal(one.stdout, rules.stdout, input);
  }
  fs.writeFileSync(path.join(dir, '.leashr', 'kill.json'), '{"on":true}');
  const killed = node([bin('hook.js')], payload('Read', { file_path: 'README.md' }));
  assert.equal(killed.status, 2, 'the kill switch still blocks a read');
  assert.match(killed.stderr, /kill switch/);
});

test('CA-34 a machine without Node or a clone without .leashr/ is not blocked: the hooks exit 0, SessionStart says so in one line', { skip: !SH }, () => {
  const dir = project();
  const settings = settingsOf(dir);
  const closed = settings.hooks.PreToolUse[1].hooks[0];
  const noNode = { CLAUDE_PROJECT_DIR: dir, PATH: path.join(dir, 'no-such-dir') };
  const blocked = shell(closed.command, payload('Bash', { command: 'rm -rf /' }), noNode);
  assert.equal(blocked.status, 0, 'no Node: open');
  const start = shell(settings.hooks.SessionStart[0].hooks[0].command, '{}', noNode);
  assert.equal(start.status, 0);
  const message = JSON.parse(start.stdout).systemMessage;
  assert.equal(message.split('\n').length, 1);
  assert.match(message, /not active on this machine.*npx leashr init/);
  assert.equal(shell(settings.hooks.UserPromptSubmit[0].hooks[0].command, '{}', noNode).status, 0);
  assert.equal(shell(settings.hooks.PostToolUseFailure[0].hooks[0].command, '{}', noNode).status, 0);

  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-clone-'));
  created.push(clone);
  assert.equal(shell(closed.command, payload('Bash', { command: 'rm -rf /' }), { CLAUDE_PROJECT_DIR: clone }).status, 0, 'no .leashr/: open');

  fs.rmSync(path.join(dir, '.leashr', 'bin', 'hook.js'));
  const broken = shell(closed.command, payload('Bash', { command: 'ls' }), { CLAUDE_PROJECT_DIR: dir });
  assert.notEqual(broken.status, 0, 'Node and .leashr/ present but the runtime broken: a failure, which onFailure "block" turns into a refusal');
  assert.notEqual(broken.status, 2);
  assert.equal(closed.onFailure, 'block');
});

test('CA-29 CA-31 CA-34 CA-36 a project installed before 0.1.11 is migrated by --update-runtime, and other hooks are left alone', () => {
  const dir = project({ git: true });
  const legacy = {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node mine.js' }] },
        { matcher: '*', hooks: [{ type: 'command', command: LEGACY_BIN('evaluate.js'), timeout: 10, onFailure: 'block' }] },
        { matcher: '*', hooks: [{ type: 'command', command: `${LEGACY_BIN('cap.js')} guard`, timeout: 10, onFailure: 'block' }] },
      ],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${LEGACY_BIN('cap.js')} prompt`, timeout: 10, onFailure: 'block' }] }],
      PostToolUseFailure: [{ matcher: '*', hooks: [{ type: 'command', command: `${LEGACY_BIN('learn.js')} record`, timeout: 5 }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: `${LEGACY_BIN('mission.js')} session-start`, timeout: 5 }] }],
    },
    statusLine: { type: 'command', command: `${LEGACY_BIN('cap.js')} statusline`, refreshInterval: 2 },
    model: 'x',
  };
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(legacy, null, 2));
  fs.rmSync(path.join(dir, '.gitignore'));
  const result = init({ target: dir, updateRuntime: true });
  const after = settingsOf(dir);
  assert.equal(after.model, 'x');
  assert.equal(after.hooks.PreToolUse.length, 3);
  assert.deepEqual(after.hooks.PreToolUse[0], legacy.hooks.PreToolUse[0], 'the user hook is untouched');
  assert.equal(after.hooks.PreToolUse[1].matcher, READ_MATCHER);
  assert.equal(after.hooks.PreToolUse[1].hooks[0].onFailure, undefined);
  assert.equal(after.hooks.PreToolUse[2].matcher, OTHER_MATCHER);
  assert.equal(after.hooks.PreToolUse[2].hooks[0].onFailure, 'block');
  assert.deepEqual(after.hooks.UserPromptSubmit[0].hooks[0], { type: 'command', command: `${BIN('cap.js')} prompt`, timeout: 10 });
  assert.equal(after.hooks.PostToolUseFailure[0].hooks[0].command, `${BIN('learn.js')} record`);
  assert.equal(after.hooks.SessionStart[0].hooks[0].command, SESSION_START);
  assert.deepEqual(after.statusLine, STATUS_LINE);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.claude/worktrees/\n', 'CA-33: agent worktrees ignored in a git project');
  assert.match(result.text, /git add \.claude\/settings\.json \.gitignore$/m, 'CA-35: the one commit lists what changed');
  const again = init({ target: dir, updateRuntime: true });
  assert.match(again.text, /Nothing changed: no commit to make/);
  const copy = JSON.parse(JSON.stringify(after));
  assert.deepEqual(migrateHooks(copy), [], 'migrating twice changes nothing');
});

test('CA-33 init adds .claude/worktrees/ to the project .gitignore of a git project, shown in the plan, once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-hune-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\r\n');
  const dry = init({ target: dir, userSettings: NO_USER, dryRun: true });
  assert.match(dry.text, /update\s+\.gitignore\s+\(added \.claude\/worktrees\//);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\r\n');
  init({ target: dir, userSettings: NO_USER });
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\r\n.claude/worktrees/\r\n');
  init({ target: dir, userSettings: NO_USER });
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\r\n.claude/worktrees/\r\n');
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-hune-'));
  created.push(bare);
  init({ target: bare, userSettings: NO_USER });
  assert.ok(!fs.existsSync(path.join(bare, '.gitignore')), 'no .gitignore created outside a git project');
});

test('CA-37 an agent in a worktree: its hooks read the rules and the state of the project Claude Code names in CLAUDE_PROJECT_DIR', () => {
  const main = project();
  fs.writeFileSync(path.join(main, '.leashr', 'rules.json'), JSON.stringify({ version: 1, extends: 'leashr-defaults', rules: [{ id: 'deny-main-only', decision: 'deny', tool: 'Bash', command: 'main-only' }] }));
  const tree = path.join(main, '.claude', 'worktrees', 'agent-1');
  fs.mkdirSync(tree, { recursive: true });
  fs.cpSync(path.join(main, '.leashr'), path.join(tree, '.leashr'), { recursive: true });
  fs.writeFileSync(path.join(tree, '.leashr', 'rules.json'), JSON.stringify({ version: 1, extends: 'leashr-defaults', rules: [{ id: 'deny-tree-only', decision: 'deny', tool: 'Bash', command: 'tree-only' }] }));
  const hook = (projectDir, command) => spawnSync(process.execPath, [path.join(projectDir, '.leashr', 'bin', 'hook.js')], { input: payload('Bash', { command }, { cwd: tree, session_id: 'agent-session' }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir } });

  // A sub-agent with isolation "worktree": Claude Code keeps the session's project (the main checkout) in CLAUDE_PROJECT_DIR,
  // the payload cwd is the worktree. The main rules and the main journal apply, whatever the worktree holds.
  assert.equal(hook(main, 'main-only').status, 2);
  assert.equal(hook(main, 'tree-only').status, 0);
  assert.ok(eventsOf(main).some((e) => e.rule === 'deny-main-only' && e.session === 'agent-session'));
  assert.deepEqual(eventsOf(tree), [], 'nothing written in the worktree');

  // A session started inside the worktree (its own project): the worktree's own committed rules and its own state.
  assert.equal(hook(tree, 'tree-only').status, 2);
  assert.equal(hook(tree, 'main-only').status, 0);
  assert.ok(eventsOf(tree).some((e) => e.rule === 'deny-tree-only'));
  assert.ok(!eventsOf(main).some((e) => e.rule === 'deny-tree-only'));
  assert.ok(fs.existsSync(path.join(tree, '.leashr', 'bin', 'default-rules.json')), 'the defaults travel with the checkout');
});
