'use strict';
// MCP tool calls and Codex refusals, from payloads captured on the running agents (test/fixtures/mcp/<tool>/, anonymized).
//
// Live protocol (21/11/2026, Windows, PowerShell; MCP server: tools/mcp-probe-server.js, one tool echo_text, logs each call):
// - Cursor (cursor-agent 2026.11.19): <dir>/.cursor/mcp.json {"mcpServers":{"lshprobe":{"command":"node","args":["<server>"]}}},
//   `agent mcp enable lshprobe` (approval for this folder only), <dir>/.cursor/cli.json
//   {"permissions":{"allow":["Mcp(lshprobe:echo_text)"]}}, preToolUse hook = evaluate.js --project <dir>, then
//   `agent -p --trust --model auto "Call the MCP tool echo_text..."`. preToolUse sends tool_name "MCP:echo_text" (no server
//   name); beforeMCPExecution sends "echo_text" with mcp_server_name. Measured: a deny rule on ^MCP:echo_text$ blocks the
//   call ("MCP tool execution was blocked by a hook", server log unchanged); the default rules defer and the call runs.
// - Codex (codex-cli 0.171.0): `codex exec --dangerously-bypass-hook-trust -c hooks.PreToolUse=[...evaluate.js...]
//   -c mcp_servers.lshprobe.command='node' -c mcp_servers.lshprobe.args=['<server>']
//   -c mcp_servers.lshprobe.default_tools_approval_mode='approve' -s workspace-write -C <empty temp dir> ...`.
//   tool_name "mcp__<server>__<tool>". Measured: an exit 2 is reported as "PreToolUse Failed" and the call RUNS (shell,
//   apply_patch and MCP alike; JSON deny with exit 2 too); a hookSpecificOutput deny with exit 0 is "Blocked" and the call
//   does not run. A hookSpecificOutput ask is "Failed" too and the call runs (codex exec forces approval: never), and so
//   it is in the interactive TUI (-a on-request: "PreToolUse hook returned unsupported permissionDecision:ask", 21/11/2026),
//   hence the ask policy of evaluate.js (see payloads.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeTool, render } = require('../scripts/evaluate.js');

const EVALUATE = path.join(__dirname, '..', 'scripts', 'evaluate.js');
const DEFAULT_RULES = path.join(__dirname, '..', 'scripts', 'default-rules.json');
const MCP = path.join(__dirname, 'fixtures', 'mcp');
const CODEX = path.join(__dirname, 'fixtures', 'payloads', 'codex');

const raw = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const CURSOR_PRE = raw(path.join(MCP, 'cursor'), 'preToolUse-MCP_echo_text.json');
const CURSOR_BEFORE_MCP = raw(path.join(MCP, 'cursor'), 'beforeMCPExecution-echo_text.json');
const CODEX_MCP = raw(path.join(MCP, 'codex'), 'PreToolUse-mcp__lshprobe__echo_text.json');

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function projectWith(extraRules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-mcp-'));
  created.push(dir);
  const rules = JSON.parse(fs.readFileSync(DEFAULT_RULES, 'utf8'));
  rules.rules = [...extraRules, ...rules.rules];
  fs.mkdirSync(path.join(dir, '.leashr'));
  fs.writeFileSync(path.join(dir, '.leashr', 'rules.json'), JSON.stringify(rules));
  return dir;
}

function hook(input, dir) {
  const result = spawnSync(process.execPath, [EVALUATE, '--project', dir], { input, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  const events = fs.readFileSync(path.join(dir, '.mission', 'events', fs.readdirSync(path.join(dir, '.mission', 'events'))[0]), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, event: events[events.length - 1] };
}

test('captured MCP tool names are unknown to the adapters: kind null, never renamed', () => {
  assert.equal(JSON.parse(CURSOR_PRE).tool_name, 'MCP:echo_text');
  assert.equal(JSON.parse(CODEX_MCP).tool_name, 'mcp__lshprobe__echo_text');
  for (const name of ['MCP:echo_text', 'mcp__lshprobe__echo_text', 'echo_text']) {
    assert.deepEqual(normalizeTool(name), { canonical: name, kind: null });
  }
});

test('default rules: an MCP call defers on Cursor and Codex (no output, exit 0), audited under its own name', () => {
  for (const input of [CURSOR_PRE, CODEX_MCP, CURSOR_BEFORE_MCP]) {
    const { status, stdout, event } = hook(input, projectWith([]));
    assert.equal(status, 0);
    assert.equal(stdout, '');
    assert.equal(event.type, 'guard.deferred');
    assert.equal(event.tool, JSON.parse(input).tool_name);
    assert.equal(event.tool_kind, null);
  }
});

test('Cursor MCP call: a deny rule on its name refuses with exit 2', () => {
  const { status, stderr, event } = hook(CURSOR_PRE, projectWith([{ id: 'deny-mcp', decision: 'deny', tool: '^MCP:echo_text$' }]));
  assert.equal(status, 2);
  assert.match(stderr, /Leashr blocked this MCP:echo_text call \(rule deny-mcp\)/);
  assert.equal(event.type, 'guard.denied');
});

test('Cursor MCP call: an ask rule is refused (ask is not enforced on Cursor and an MCP tool is not a read)', () => {
  const { status, event } = hook(CURSOR_PRE, projectWith([{ id: 'ask-mcp', decision: 'ask', tool: 'MCP:.*' }]));
  assert.equal(status, 2);
  assert.equal(event.decision, 'deny');
  assert.equal(event.decided_by, 'cursor-ask-policy');
});

test('Codex MCP call: a deny rule answers a hookSpecificOutput deny with exit 0 (the only refusal Codex enforces)', () => {
  const { status, stdout, stderr, event } = hook(CODEX_MCP, projectWith([{ id: 'deny-mcp', decision: 'deny', tool: 'mcp__lshprobe__.*' }]));
  assert.equal(status, 0);
  const output = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'deny');
  assert.match(output.permissionDecisionReason, /rule deny-mcp/);
  assert.match(stderr, /Leashr blocked/);
  assert.equal(event.type, 'guard.denied');
});

test('Codex shell and apply_patch captures: a deny is a hookSpecificOutput deny with exit 0, never a bare exit 2', () => {
  const dir = projectWith([
    { id: 'deny-remove', decision: 'deny', tool: 'Bash', command: '^Remove-Item\\b' },
    { id: 'deny-edit-del', decision: 'deny', tool: 'Edit', path: 'del\\.txt$' },
  ]);
  for (const file of ['Bash-command-3.json', 'apply_patch-command-3.json']) {
    const { status, stdout, event } = hook(raw(CODEX, file), dir);
    assert.equal(status, 0, file);
    assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, 'deny', file);
    assert.equal(event.type, 'guard.denied', file);
  }
});

test('Claude Code, Cursor and Antigravity keep exit 2 for a deny; only a payload with turn_id is Codex', () => {
  const result = { decision: 'deny', rule: 'r', reason: 'x' };
  for (const format of ['claude', 'cursor', 'agy']) {
    assert.deepEqual(render({ result, toolName: 'Bash', format }).code, 2, format);
    assert.equal(render({ result, toolName: 'Bash', format }).stdout, '', format);
  }
  const claude = JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } });
  assert.equal(hook(claude, projectWith([])).status, 2);
});

test('a crash before the payload is read still fails closed with exit 2 (Codex cannot be told apart there)', () => {
  const { status } = hook('not json', projectWith([]));
  assert.equal(status, 2);
});

// Antigravity (agy 1.5.14, 21/11/2026): <dir>/.agents/mcp_config.json {"mcpServers":{"lshprobe":{"command":"node",
// "args":["<server>"],"env":{"MCP_PROBE_LOG":"<log>"}}}}, `agy --settings <file with {"permissions":{"allow":["mcp(*)"]}}> -p
// "Call the MCP tool echo_text..."` (without that session allow, agy -p auto-denies the call itself: "the mcp permission
// that headless mode cannot prompt for"). The hook receives toolCall.name "call_mcp_tool" with ServerName, ToolName and
// Arguments. Measured: a deny rule on ^mcp__lshprobe__.* blocks the call (exit 2, server log absent); the default rules
// defer and the call reaches the server.
const AGY_MCP = raw(path.join(MCP, 'agy'), 'PreToolUse-call_mcp_tool-lshprobe-echo_text.json');

test('Antigravity MCP call: call_mcp_tool is judged as mcp__<server>__<tool>, like Claude Code and Codex; a rule on call_mcp_tool still matches', () => {
  assert.equal(JSON.parse(AGY_MCP).toolCall.name, 'call_mcp_tool');
  const denied = hook(AGY_MCP, projectWith([{ id: 'deny-mcp', decision: 'deny', tool: 'mcp__lshprobe__.*' }]));
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /Leashr blocked this mcp__lshprobe__echo_text call \(rule deny-mcp\)/);
  assert.equal(denied.event.tool, 'mcp__lshprobe__echo_text');
  assert.equal(hook(AGY_MCP, projectWith([{ id: 'deny-agy-mcp', decision: 'deny', tool: 'call_mcp_tool' }])).status, 2);
  const deferred = hook(AGY_MCP, projectWith([]));
  assert.equal(deferred.status, 0);
  assert.equal(deferred.stdout, '');
  assert.equal(deferred.event.type, 'guard.deferred');
  const allowedOther = hook(AGY_MCP, projectWith([{ id: 'allow-other', decision: 'allow', tool: 'mcp__other__.*' }, { id: 'deny-mcp', decision: 'deny', tool: 'mcp__lshprobe__.*' }]));
  assert.equal(allowedOther.status, 2);
});

test('Antigravity MCP call: an ask is refused by the ask policy (an MCP tool is not a read)', () => {
  const { status, stderr, event } = hook(AGY_MCP, projectWith([{ id: 'ask-mcp', decision: 'ask', tool: 'mcp__lshprobe__.*' }]));
  assert.equal(status, 2);
  assert.match(stderr, /Antigravity cannot ask for confirmation/);
  assert.equal(event.decided_by, 'agy-ask-policy');
});

// #52: failures that used to answer a bare exit 2 (or crash with exit 1) before the payload was looked at. Codex runs the
// call on any of these; the payload is now parsed first, so a Codex payload gets the refusal Codex enforces.
const CODEX_SHELL = raw(CODEX, 'Bash-command.json');
const CLAUDE_SHELL = JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } });

function spawnHook(script, args, input) {
  return spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
}

test('Codex fallback: a bad hook option is refused as a hookSpecificOutput deny with exit 0 on Codex, exit 2 elsewhere', () => {
  const dir = projectWith([]);
  // With a bad option --project is not read: the audit goes to the payload cwd, kept inside the temporary project.
  const inDir = (input) => JSON.stringify({ ...JSON.parse(input), cwd: dir });
  const codex = spawnHook(EVALUATE, ['--project', dir, '--bogus'], inDir(CODEX_SHELL));
  assert.equal(codex.status, 0);
  assert.equal(JSON.parse(codex.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(codex.stderr, /rule invalid_options\): unknown option --bogus/);
  assert.equal(spawnHook(EVALUATE, ['--project', dir, '--bogus'], inDir(CLAUDE_SHELL)).status, 2);
  const events = fs.readFileSync(path.join(dir, '.mission', 'events', fs.readdirSync(path.join(dir, '.mission', 'events'))[0]), 'utf8').trim().split('\n');
  assert.equal(events.length, 2);
});

test('Codex fallback: an installed hook without events.js still refuses in the agent format (was a crash, exit 1)', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-bin-'));
  created.push(bin);
  fs.copyFileSync(EVALUATE, path.join(bin, 'evaluate.js'));
  const dir = projectWith([]);
  const codex = spawnHook(path.join(bin, 'evaluate.js'), ['--project', dir], CODEX_SHELL);
  assert.equal(codex.status, 0, codex.stderr);
  assert.equal(JSON.parse(codex.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(codex.stderr, /rule runtime_error\): Leashr runtime incomplete, failing closed: events\.js cannot be loaded/);
  const claude = spawnHook(path.join(bin, 'evaluate.js'), ['--project', dir], CLAUDE_SHELL);
  assert.equal(claude.status, 2);
  assert.match(claude.stderr, /runtime_error/);
});

test('Codex fallback: an unexpected crash after the payload is read is refused in the agent format', async () => {
  const { Readable } = require('node:stream');
  const { evaluateHook } = require('../scripts/evaluate.js');
  const env = new Proxy({}, { get() { throw new Error('boom'); } });
  for (const [input, code] of [[CODEX_SHELL, 0], [CLAUDE_SHELL, 2]]) {
    const outcome = await evaluateHook({ argv: [], stdin: Readable.from([Buffer.from(input)]), env, cwd: os.tmpdir() });
    assert.equal(outcome.result.decision, 'deny');
    assert.equal(outcome.result.decided_by, 'crash');
    assert.match(outcome.result.reason, /Leashr hook crashed, failing closed: boom/);
    assert.equal(render(outcome).code, code);
  }
});
