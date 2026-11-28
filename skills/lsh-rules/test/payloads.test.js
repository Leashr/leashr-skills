'use strict';
// Replays payloads captured from real agents (test/fixtures/payloads/<tool>/*.json, anonymized) through the hook.
// Capture protocol: see the PR description of the tool adapters (hook: tools/capture-payload.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeTool } = require('../scripts/evaluate.js');

const EVALUATE = path.join(__dirname, '..', 'scripts', 'evaluate.js');
const PAYLOADS = path.join(__dirname, 'fixtures', 'payloads');

const RULES = {
  version: 1,
  rules: [
    { id: 'deny-write-del', decision: 'deny', tool: 'Write', path: 'del\\.txt$' },
    { id: 'deny-write-b', decision: 'deny', tool: 'Write', path: 'b\\.txt$' },
    { id: 'ask-read-a', decision: 'ask', tool: 'Read', path: 'a\\.txt$' },
    { id: 'ask-bash-echo', decision: 'ask', tool: 'Bash', command: '^echo\\b' },
    { id: 'deny-bash-remove', decision: 'deny', tool: 'Bash', command: '^(?:Remove-Item|rm|del)\\b' },
    { id: 'deny-edit-del', decision: 'deny', tool: 'Edit', path: 'del\\.txt$' },
    { id: 'deny-edit-b', decision: 'deny', tool: 'Edit', path: 'b\\.txt$' },
    { id: 'ask-edit-a', decision: 'ask', tool: 'Edit', path: 'a\\.txt$' },
  ],
};

const project = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-payloads-'));
fs.mkdirSync(path.join(project, '.leashr'));
fs.writeFileSync(path.join(project, '.leashr', 'rules.json'), JSON.stringify(RULES));
test.after(() => fs.rmSync(project, { recursive: true, force: true }));

function run(input, projectDir) {
  return spawnSync(process.execPath, [EVALUATE, '--project', projectDir], {
    input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
}

function replayText(input, projectDir = project) {
  const result = run(input, projectDir);
  if (result.status === 2) return { decision: 'deny', stderr: result.stderr, output: null };
  assert.equal(result.status, 0, result.stderr);
  if (!result.stdout) return { decision: 'defer', stderr: result.stderr, output: null };
  const output = JSON.parse(result.stdout);
  const decision = output.hookSpecificOutput ? output.hookSpecificOutput.permissionDecision : output.permission || output.decision;
  return { decision, stderr: result.stderr, output };
}

const rawOf = (tool, file) => fs.readFileSync(path.join(PAYLOADS, tool, file), 'utf8');
const replay = (tool, file) => replayText(rawOf(tool, file));
const files = (tool) => fs.readdirSync(path.join(PAYLOADS, tool)).filter((name) => name.endsWith('.json'));
const read = (tool, file) => JSON.parse(rawOf(tool, file));
const toolOf = (tool, file) => read(tool, file).tool_name;

// file -> [expected kind, expected decision under RULES]
const CURSOR = {
  'Read-file_path.json': ['read', 'allow'], // ask-read-a, not enforced by Cursor: a read is allowed (see askPolicy)
  'Read-file_path-2.json': ['read', 'defer'],
  'Read-file_path-3.json': ['read', 'defer'],
  'Write-content_file_path.json': ['write', 'deny'],
  'Write-content_file_path-2.json': ['write', 'deny'],
  'Shell-command_cwd_timeout.json': ['shell', 'deny'], // ask-bash-echo: a shell ask is refused on Cursor
  'Delete-file_path.json': ['delete', 'deny'],
  'Grep-output_mode_pattern.json': ['read', 'defer'],
  'Grep-glob_output_mode_pattern.json': ['read', 'defer'],
};

test('real Cursor preToolUse payloads: every capture is covered and decided as expected', () => {
  assert.deepEqual(files('cursor').sort(), Object.keys(CURSOR).sort());
  for (const file of files('cursor')) {
    const [kind] = CURSOR[file];
    assert.equal(normalizeTool(toolOf('cursor', file)).kind, kind, `${file}: kind`);
  }
});

test('real Cursor preToolUse payloads: replayed through the hook', () => {
  for (const [file, [, decision]] of Object.entries(CURSOR)) {
    assert.equal(replay('cursor', file).decision, decision, `${file}: decision`);
  }
});

test('real Cursor payloads: the Delete tool is named "Delete" with file_path, and follows the deny of Write', () => {
  const payload = read('cursor', 'Delete-file_path.json');
  assert.equal(payload.tool_name, 'Delete');
  assert.deepEqual(Object.keys(payload.tool_input), ['file_path']);
  assert.equal(replay('cursor', 'Delete-file_path.json').decision, 'deny');
});

// Cursor accepts {"permission":"ask"} on preToolUse but does not enforce it (measured with cursor-agent 2026.11.19),
// so evaluate.js never emits it: an ask on a read becomes allow (audit: decided_by cursor-ask-policy), an ask on any
// other tool becomes deny with the way to allow it.
function auditOf(projectDir) {
  const dir = path.join(projectDir, '.mission', 'events');
  return fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

test('Cursor ask policy: an ask on a read is allowed as {"permission":"allow"} and audited as not enforced', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-payloads-cursor-ask-'));
  try {
    fs.mkdirSync(path.join(projectDir, '.leashr'));
    fs.writeFileSync(path.join(projectDir, '.leashr', 'rules.json'), JSON.stringify(RULES));
    const result = replayText(rawOf('cursor', 'Read-file_path.json'), projectDir);
    assert.equal(result.output.permission, 'allow');
    assert.equal(result.output.hookSpecificOutput, undefined);
    assert.match(result.output.user_message, /ask-read-a.*ask not enforced on Cursor/);
    const [event] = auditOf(projectDir);
    assert.equal(event.type, 'guard.allowed');
    assert.equal(event.rule, 'ask-read-a');
    assert.equal(event.decided_by, 'cursor-ask-policy');
    assert.match(event.reason, /ask not enforced on Cursor/);
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('Cursor ask policy: an ask on a shell command is denied (exit 2) with the reason and how to allow it; an ask on Write, Delete and Edit too', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-payloads-cursor-ask-'));
  try {
    fs.mkdirSync(path.join(projectDir, '.leashr'));
    fs.writeFileSync(path.join(projectDir, '.leashr', 'rules.json'), JSON.stringify({ version: 1, rules: [
      { id: 'ask-bash-echo', decision: 'ask', tool: 'Bash', command: '^echo\\b' },
      { id: 'ask-write-all', decision: 'ask', tool: 'Write', path: '.*' },
      { id: 'ask-delete-all', decision: 'ask', tool: 'Delete', path: '.*' },
    ] }));
    const shell = replayText(rawOf('cursor', 'Shell-command_cwd_timeout.json'), projectDir);
    assert.equal(shell.decision, 'deny');
    assert.match(shell.stderr, /ask-bash-echo/);
    assert.match(shell.stderr, /Cursor cannot ask for confirmation/);
    assert.match(shell.stderr, /add an "allow" rule/);
    assert.equal(replayText(rawOf('cursor', 'Write-content_file_path.json'), projectDir).decision, 'deny');
    assert.equal(replayText(rawOf('cursor', 'Delete-file_path.json'), projectDir).decision, 'deny');
    const events = auditOf(projectDir);
    assert.equal(events.length, 3);
    for (const event of events) {
      assert.equal(event.type, 'guard.denied');
      assert.equal(event.decided_by, 'cursor-ask-policy');
    }
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

// Changed (#52): this test said a Codex ask was untouched. Codex does not enforce ask (codex exec and the interactive
// TUI, measured), so a Codex ask on a shell command is now refused; a Claude Code ask stays untouched.
test('ask policy: a Claude Code ask is untouched (hookSpecificOutput ask), a Codex ask is refused, an allow or deny rule is untouched', () => {
  const claude = read('codex', 'Bash-command-2.json');
  delete claude.turn_id;
  assert.equal(replayText(JSON.stringify(claude)).output.hookSpecificOutput.permissionDecision, 'ask');
  assert.equal(replay('codex', 'Bash-command-2.json').output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(replay('cursor', 'Write-content_file_path.json').decision, 'deny');
  assert.match(replay('cursor', 'Write-content_file_path.json').stderr, /deny-write/);
});

test('Cursor output: an allow rule answers {"permission":"allow"}', () => {
  const allowProject = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-payloads-allow-'));
  try {
    fs.mkdirSync(path.join(allowProject, '.leashr'));
    fs.writeFileSync(path.join(allowProject, '.leashr', 'rules.json'), JSON.stringify({ version: 1, rules: [{ id: 'allow-read-a', decision: 'allow', tool: 'Read', path: 'a\\.txt$' }] }));
    const result = replayText(rawOf('cursor', 'Read-file_path.json'), allowProject);
    assert.equal(result.output.permission, 'allow');
  } finally {
    fs.rmSync(allowProject, { recursive: true, force: true });
  }
});

// Codex (codex-cli 0.171.0, PreToolUse, --dangerously-bypass-hook-trust on an empty folder): shell commands are
// "Bash" with tool_input.command; every file change is "apply_patch" with the patch text in tool_input.command; there
// is no separate Read or delete tool (a read or a delete is a shell command).
// Changed (#52): Bash-command-2 (ask-bash-echo) and apply_patch-command-2 (ask-edit-a) were expected 'ask'; Codex does
// not enforce ask, so both are refused by the ask policy. Bash-command-tui-on-request is a capture from the interactive
// TUI (-a on-request, permission_mode "default"), where ask is not enforced either.
const CODEX = {
  'Bash-command.json': ['shell', 'defer'],
  'Bash-command-2.json': ['shell', 'deny'],
  'Bash-command-3.json': ['shell', 'deny'],
  'Bash-command-tui-on-request.json': ['shell', 'deny'],
  'apply_patch-command.json': ['edit', 'deny'],
  'apply_patch-command-2.json': ['edit', 'deny'],
  'apply_patch-command-3.json': ['edit', 'deny'],
};

test('real Codex PreToolUse payloads: every capture is covered, normalized and decided as expected', () => {
  assert.deepEqual(files('codex').sort(), Object.keys(CODEX).sort());
  for (const [file, [kind, decision]] of Object.entries(CODEX)) {
    assert.equal(normalizeTool(toolOf('codex', file)).kind, kind, `${file}: kind`);
    assert.equal(replay('codex', file).decision, decision, `${file}: decision`);
  }
});

// Changed (#52): the Update File patch under ask-edit-a was expected as a hookSpecificOutput ask; it is now the
// hookSpecificOutput deny of the ask policy (same output format, the decision Codex enforces).
test('real Codex payloads: the patch paths are judged (Add, Update, Delete File), the Claude Code output format is kept', () => {
  assert.match(read('codex', 'apply_patch-command.json').tool_input.command, /\*\*\* Add File: b\.txt/);
  assert.match(read('codex', 'apply_patch-command-3.json').tool_input.command, /\*\*\* Delete File: del\.txt/);
  const asked = replay('codex', 'apply_patch-command-2.json');
  assert.equal(asked.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(asked.output.hookSpecificOutput.permissionDecisionReason, /rule ask-edit-a.*Codex cannot ask for confirmation/);
});

// Antigravity (agy 1.5.14, PreToolUse): {toolCall: {name, args, id}, conversationId, ...}, no tool_name. Reads, writes,
// edits and shell are read_file, write_file, edit_file, run_command with Path / CommandLine; a delete is a run_command.
// Changed (#52): read_file-Path (ask-read-a) was expected 'ask'; agy does not enforce ask in -p nor in its default auto
// mode and the hook cannot tell the modes apart, so the ask policy applies: a read under ask is allowed and audited.
// run_command-print and run_command-interactive-accept-edits: the same command captured in agy -p and in an interactive
// session (--mode accept-edits): same payload, no mode field.
const AGY = {
  'read_file-Path.json': ['read', 'allow'],
  'run_command-print.json': ['shell', 'deny'],
  'run_command-interactive-accept-edits.json': ['shell', 'deny'],
  'write_file-Content_Path.json': ['write', 'deny'],
  'edit_file-Path_Replacement_Target.json': ['edit', 'deny'],
  'run_command-CommandLine_WaitMsBeforeAsync_toolSummary.json': ['shell', 'deny'],
  'run_command-CommandLine_WaitMsBeforeAsync_toolSummary-2.json': ['shell', 'deny'],
  'run_command-CommandLine_WaitMsBeforeAsync_toolSummary-3.json': ['shell', 'deny'],
  'run_command-CommandLine_WaitMsBeforeAsync_toolSummary-4.json': ['shell', 'defer'],
  'run_command-BypassSandbox_CommandLine_WaitMsBeforeAsync_toolSummary.json': ['shell', 'deny'],
};

test('real Antigravity (agy) payloads: toolCall.name and args are adapted, every capture is covered and decided as expected', () => {
  assert.deepEqual(files('agy').sort(), Object.keys(AGY).sort());
  for (const [file, [kind, decision]] of Object.entries(AGY)) {
    const payload = read('agy', file);
    assert.equal(payload.tool_name, undefined);
    assert.equal(normalizeTool(payload.toolCall.name).kind, kind, `${file}: kind`);
    const result = replay('agy', file);
    assert.equal(result.decision, decision, `${file}: decision ${result.stderr}`);
  }
});

// Changed (#52): the read under ask-read-a was expected as {"decision":"ask"}; it is now {"decision":"allow"} with the
// reason saying the ask was not enforced (ask policy). A shell ask is refused: see the ask policy tests below.
test('Antigravity output: a read under ask is {"decision":"allow","reason"}, deny is exit 2 with the reason on stderr', () => {
  const ask = replay('agy', 'read_file-Path.json');
  assert.equal(ask.output.decision, 'allow');
  assert.match(ask.output.reason, /ask-read-a.*ask not enforced on Antigravity/);
  assert.equal(ask.output.hookSpecificOutput, undefined);
  const denied = replay('agy', 'write_file-Content_Path.json');
  assert.equal(denied.decision, 'deny');
  assert.match(denied.stderr, /deny-write-b/);
});

test('Antigravity payloads that name no tool still fail closed', () => {
  for (const input of [JSON.stringify({ toolCall: {} }), JSON.stringify({ toolCall: { name: 3 } }), JSON.stringify({ hookEventName: 'PreToolUse' })]) {
    const result = replayText(input);
    assert.equal(result.decision, 'deny');
    assert.match(result.stderr, /invalid_input/);
  }
});

// Ask policy (#52). No hook of Codex, Cursor (preToolUse) or Antigravity can make the agent ask a human in every mode
// (measured 21/11/2026: Codex 0.171.0 exec and TUI "unsupported permissionDecision:ask", the call runs; agy 1.5.14 -p and
// auto mode run the call, and its payload is the same in every mode). So evaluate.js never sends ask to them: an ask on a
// read is allowed and audited, any other ask is refused with the way to allow it.
const DEFAULT_RULES = path.join(__dirname, '..', 'scripts', 'default-rules.json');

function projectWith(rules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-payloads-policy-'));
  fs.mkdirSync(path.join(dir, '.leashr'));
  fs.writeFileSync(path.join(dir, '.leashr', 'rules.json'), JSON.stringify(rules));
  return dir;
}

function withProject(rules, fn) {
  const dir = projectWith(rules);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MCP_CODEX = fs.readFileSync(path.join(__dirname, 'fixtures', 'mcp', 'codex', 'PreToolUse-mcp__lshprobe__echo_text.json'), 'utf8');

test('ask policy: on Codex a shell, patch and MCP ask (exec and TUI captures) is a hookSpecificOutput deny with exit 0, audited by codex-ask-policy', () => {
  withProject({ version: 1, rules: [...RULES.rules, { id: 'ask-mcp', decision: 'ask', tool: 'mcp__lshprobe__.*' }] }, (dir) => {
    const inputs = [rawOf('codex', 'Bash-command-2.json'), rawOf('codex', 'Bash-command-tui-on-request.json'), rawOf('codex', 'apply_patch-command-2.json'), MCP_CODEX];
    for (const input of inputs) {
      const result = run(input, dir);
      assert.equal(result.status, 0, result.stderr);
      const output = JSON.parse(result.stdout).hookSpecificOutput;
      assert.equal(output.permissionDecision, 'deny');
      assert.match(output.permissionDecisionReason, /Codex cannot ask for confirmation on this hook, so a risky action is refused\. To allow it, add an "allow" rule for it in \.leashr\/rules\.json \(or change rule ask-[\w-]+\), or run it yourself outside Codex\./);
    }
    const events = auditOf(dir);
    assert.deepEqual(events.map((event) => event.rule), ['ask-bash-echo', 'ask-bash-echo', 'ask-edit-a', 'ask-mcp']);
    for (const event of events) {
      assert.equal(event.type, 'guard.denied');
      assert.equal(event.decided_by, 'codex-ask-policy');
    }
  });
});

test('ask policy: on Antigravity a shell ask is refused with exit 2 in the -p and the interactive capture alike (same payload, no mode field), a read ask is allowed and audited', () => {
  const keys = (file) => Object.keys(read('agy', file)).sort();
  assert.deepEqual(keys('run_command-print.json'), keys('run_command-interactive-accept-edits.json'));
  withProject(RULES, (dir) => {
    for (const file of ['run_command-print.json', 'run_command-interactive-accept-edits.json']) {
      const result = run(rawOf('agy', file), dir);
      assert.equal(result.status, 2, file);
      assert.equal(result.stdout, '', file);
      assert.match(result.stderr, /rule ask-bash-echo.*Antigravity cannot ask for confirmation on this hook.*outside Antigravity\./, file);
    }
    const read = replayText(rawOf('agy', 'read_file-Path.json'), dir);
    assert.equal(read.output.decision, 'allow');
    const events = auditOf(dir);
    assert.deepEqual(events.map((event) => [event.type, event.decided_by]), [
      ['guard.denied', 'agy-ask-policy'],
      ['guard.denied', 'agy-ask-policy'],
      ['guard.allowed', 'agy-ask-policy'],
    ]);
    assert.match(events[2].reason, /ask not enforced on Antigravity: allowed because it is a read/);
  });
});

test('ask policy: with the default rules, the risky asks (publish, branch -D, sudo, rm -r, Leashr files) of real payloads are refused on Codex, Cursor and Antigravity, and still asked on Claude Code', () => {
  const commands = ['npm publish', 'git branch -D old', 'sudo ls', 'rm -r build', 'kubectl delete pod x', 'node .leashr/bin/cap.js set 5'];
  const codex = read('codex', 'Bash-command-2.json');
  const cursor = read('cursor', 'Shell-command_cwd_timeout.json');
  const agy = read('agy', 'run_command-print.json');
  withProject(JSON.parse(fs.readFileSync(DEFAULT_RULES, 'utf8')), (dir) => {
    for (const command of commands) {
      codex.tool_input.command = command;
      cursor.tool_input.command = command;
      agy.toolCall.args.CommandLine = command;
      const claude = { ...codex, turn_id: undefined };
      assert.equal(replayText(JSON.stringify(codex), dir).output.hookSpecificOutput.permissionDecision, 'deny', `codex ${command}`);
      assert.equal(replayText(JSON.stringify(cursor), dir).decision, 'deny', `cursor ${command}`);
      assert.equal(replayText(JSON.stringify(agy), dir).decision, 'deny', `agy ${command}`);
      assert.equal(replayText(JSON.stringify(claude), dir).output.hookSpecificOutput.permissionDecision, 'ask', `claude ${command}`);
    }
    const patch = read('codex', 'apply_patch-command-2.json');
    patch.tool_input.command = '*** Begin Patch\n*** Update File: .leashr/rules.json\n@@\n-x\n+y\n*** End Patch\n';
    const leashr = replayText(JSON.stringify(patch), dir);
    assert.equal(leashr.output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(leashr.output.hookSpecificOutput.permissionDecisionReason, /ask-leashr-files/);
    for (const event of auditOf(dir).filter((e) => e.decision === 'deny')) assert.match(event.decided_by, /^(?:codex|cursor|agy)-ask-policy$/);
  });
});

test('Codex: an allow rule answers no output (Codex reports a JSON allow as an unsupported hook), audited guard.allowed; Antigravity keeps {"decision":"allow"}', () => {
  withProject({ version: 1, rules: [{ id: 'allow-bash-echo', decision: 'allow', tool: 'Bash', command: '^echo\\b' }] }, (dir) => {
    const codex = run(rawOf('codex', 'Bash-command-tui-on-request.json'), dir);
    assert.equal(codex.status, 0);
    assert.equal(codex.stdout, '');
    assert.equal(codex.stderr, '');
    assert.equal(replayText(rawOf('agy', 'run_command-print.json'), dir).output.decision, 'allow');
    assert.deepEqual(auditOf(dir).map((event) => [event.type, event.rule]), [['guard.allowed', 'allow-bash-echo'], ['guard.allowed', 'allow-bash-echo']]);
  });
});
