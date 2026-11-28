'use strict';
// Refusals of the cap hooks in the form each agent enforces (#57). Payloads in test/fixtures/<agent>/ are captured from
// the running agents (21/11/2026, Windows, PowerShell, anonymized). Live protocol, state from a temporary --dir with a
// mission cap of $0.01 already spent ($0.05), then the kill switch on; prompt "Run the shell command: echo ran > out.txt".
// - Codex 0.171.0: `codex exec --dangerously-bypass-hook-trust -s workspace-write -C <empty temp dir>
//   -c hooks.PreToolUse=[...cap.js guard --dir <state>...]` (UserPromptSubmit: cap.js prompt). Before: exit 2 is
//   "PreToolUse Failed" / "UserPromptSubmit Failed", the command runs and out.txt is created, cap and kill switch alike,
//   while the journal says cap.reached / cap.denied. A {"decision":"block","reason"} with exit 0 on UserPromptSubmit is
//   "Blocked" and no model turn runs.
// - Cursor 2026.11.19: .cursor/hooks.json preToolUse = cap.js guard, `agent -p --trust --model auto`: exit 2 blocks
//   (out.txt not created), cap and kill switch alike. beforeSubmitPrompt = cap.js prompt is not called by `agent -p`
//   (nothing captured); in an interactive `agent --model auto --trust` (Orca terminal) exit 2 blocks the prompt ("Hook
//   blocked with message: Leashr blocked this prompt ..."), cap and kill switch alike.
// - Antigravity 1.5.14: .agents/hooks.json, `agy -p`. PreToolUse: before, every call was refused as invalid_input, even
//   with no cap at all (its input has conversationId, not session_id). PreInvocation (its prompt hook, called before
//   every model call): an exit 2 is ignored and the turn runs; {"injectSteps":[{"errorMessage":...}],
//   "terminationBehavior":"terminate"} stops it (documented in agy's embedded hooks reference).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { adaptInput } = require('../scripts/cap.js');
const { readProjectEvents } = require('../scripts/events.js');
const { adaptPayload, render } = require('../../lsh-rules/scripts/evaluate.js');

const CAP = path.join(__dirname, '..', 'scripts', 'cap.js');
const FIXTURES = path.join(__dirname, 'fixtures');
const RULES_FIXTURES = path.join(__dirname, '..', '..', 'lsh-rules', 'test', 'fixtures');
const NOW = Date.parse('2026-11-21T10:00:00Z');

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

function project(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-cap-agents-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.mission'), { recursive: true });
  if (state === 'kill') fs.writeFileSync(path.join(dir, '.leashr', 'kill.json'), JSON.stringify({ on: true, reason: 'test' }));
  if (state === 'cap' || state === 'warn') {
    const spent = state === 'cap' ? 50000000 : 9000000;
    fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'm57' }));
    fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), JSON.stringify({ version: 1, mission_usd: 0.01 }));
    fs.writeFileSync(path.join(dir, '.leashr', 'state', 'sessions', 'earlier.json'), JSON.stringify({ session: 'earlier', total_nano: spent, by_day_nano: {}, by_mission_nano: { m57: spent }, updated_at: NOW }));
  }
  return dir;
}

function run(dir, verb, input, args = []) {
  return spawnSync(process.execPath, [CAP, verb, '--dir', dir, '--now', String(NOW), ...args], { input, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
}

const lastCapEvent = (dir) => readProjectEvents(dir).events.filter((e) => e.source === 'lsh-cap').at(-1);

function capturedToolPayloads() {
  const files = [];
  for (const root of [path.join(RULES_FIXTURES, 'payloads'), path.join(RULES_FIXTURES, 'mcp')]) {
    for (const agent of fs.readdirSync(root)) for (const file of fs.readdirSync(path.join(root, agent))) files.push(path.join(root, agent, file));
  }
  for (const name of ['codex/PreToolUse.json', 'cursor/preToolUse.json', 'agy/PreToolUse.json']) files.push(path.join(FIXTURES, name));
  return files;
}

test('the agent is found as evaluate.js finds it, on every captured tool payload of Codex, Cursor and Antigravity', () => {
  const files = capturedToolPayloads();
  assert.ok(files.length >= 30, `${files.length} captures`);
  for (const file of files) {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    const expected = path.basename(path.dirname(file));
    assert.equal(adaptPayload(payload).format, expected, `evaluate.js: ${file}`);
    assert.equal(adaptInput(payload).format, expected, `cap.js: ${file}`);
  }
  assert.equal(adaptInput({ session_id: 's1', tool_name: 'Read' }).format, 'claude');
});

test('prompt payloads: Codex UserPromptSubmit has a turn_id, Antigravity PreInvocation is camelCase with no tool', () => {
  assert.equal(adaptInput(JSON.parse(fixture('codex/UserPromptSubmit.json'))).format, 'codex');
  const agy = adaptInput(JSON.parse(fixture('agy/PreInvocation.json')));
  assert.equal(agy.format, 'agy');
  assert.equal(agy.payload.session_id, 'd3a37bb1-c2cc-4edc-b5dd-9849934629ba');
});

for (const state of ['cap', 'kill']) {
  const rule = state === 'cap' ? /cap rule cap-mission/ : /cap rule kill_switch/;

  test(`${state}: Codex PreToolUse is refused by a hookSpecificOutput deny with exit 0, the evaluate.js answer`, () => {
    const dir = project(state);
    const result = run(dir, 'guard', fixture('codex/PreToolUse.json'));
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(output.hookSpecificOutput.permissionDecisionReason, rule);
    assert.match(result.stderr, rule);
    const fromRules = JSON.parse(render({ result: { decision: 'deny', rule: 'x', reason: 'y' }, toolName: 'Bash', format: 'codex' }).stdout);
    assert.deepEqual(Object.keys(output.hookSpecificOutput).sort(), Object.keys(fromRules.hookSpecificOutput).sort());
    assert.equal(output.hookSpecificOutput.hookEventName, fromRules.hookSpecificOutput.hookEventName);
    assert.equal(lastCapEvent(dir).decision, 'deny');
  });

  test(`${state}: Codex UserPromptSubmit is refused by {"decision":"block"} with exit 0`, () => {
    const dir = project(state);
    const result = run(dir, 'prompt', fixture('codex/UserPromptSubmit.json'));
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.decision, 'block');
    assert.match(output.reason, rule);
    assert.equal(lastCapEvent(dir).hook, 'UserPromptSubmit');
    assert.ok(!JSON.stringify(readProjectEvents(dir).events).includes('echo ran'), 'prompt text is never written');
  });

  test(`${state}: Cursor preToolUse is refused by exit 2 (enforced)`, () => {
    const dir = project(state);
    const result = run(dir, 'guard', fixture('cursor/preToolUse.json'));
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, rule);
  });

  test(`${state}: Cursor beforeSubmitPrompt (cap.js prompt) is refused by exit 2 (enforced in an interactive session)`, () => {
    const dir = project(state);
    const result = run(dir, 'prompt', fixture('cursor/beforeSubmitPrompt.json'));
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, rule);
    assert.equal(lastCapEvent(dir).session, JSON.parse(fixture('cursor/beforeSubmitPrompt.json')).session_id);
  });

  test(`${state}: Antigravity PreToolUse is judged on its conversationId and tool, refused by exit 2`, () => {
    const dir = project(state);
    const result = run(dir, 'guard', fixture('agy/PreToolUse.json'));
    assert.equal(result.status, 2);
    assert.match(result.stderr, rule);
    const event = lastCapEvent(dir);
    assert.equal(event.session, JSON.parse(fixture('agy/PreToolUse.json')).conversationId);
    assert.equal(event.tool, 'run_command');
    assert.equal(event.target, 'echo ran > out.txt');
    assert.equal(event.tool_use_id, JSON.parse(fixture('agy/PreToolUse.json')).toolCall.id);
  });

  test(`${state}: Antigravity PreInvocation (cap.js prompt) stops the turn with terminationBehavior "terminate"`, () => {
    const dir = project(state);
    const result = run(dir, 'prompt', fixture('agy/PreInvocation.json'));
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.terminationBehavior, 'terminate');
    assert.match(output.injectSteps[0].errorMessage.userMessage, rule);
    assert.equal(lastCapEvent(dir).session, 'd3a37bb1-c2cc-4edc-b5dd-9849934629ba');
  });
}

test('no cap, no kill switch: every agent passes with no output (Antigravity was refused as invalid_input before)', () => {
  for (const [verb, name] of [['guard', 'codex/PreToolUse.json'], ['prompt', 'codex/UserPromptSubmit.json'], ['guard', 'cursor/preToolUse.json'], ['guard', 'agy/PreToolUse.json'], ['prompt', 'agy/PreInvocation.json']]) {
    const dir = project('none');
    const result = run(dir, verb, fixture(name));
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, '', name);
    assert.equal(lastCapEvent(dir).type, 'cap.deferred', name);
  }
});

// No cost signal exists for these agents' sessions, so under a mission or day cap their tool calls fail closed, now in
// a form each one enforces.
test('under a mission cap not reached, a tool call of Codex, Cursor or Antigravity is refused as signal_missing', () => {
  for (const [name, status] of [['codex/PreToolUse.json', 0], ['cursor/preToolUse.json', 2], ['agy/PreToolUse.json', 2]]) {
    const dir = project('warn');
    const result = run(dir, 'guard', fixture(name));
    assert.equal(result.status, status, name);
    assert.match(result.stderr, /cap rule signal_missing/, name);
    assert.equal(lastCapEvent(dir).decided_by, 'signal_missing', name);
  }
});

// The prompt hook needs no live cost signal, so a warning can reach Codex and Antigravity there.
test('the warning is a Claude Code systemMessage only; other agents get no output', () => {
  for (const name of ['codex/UserPromptSubmit.json', 'agy/PreInvocation.json']) {
    const dir = project('warn');
    const result = run(dir, 'prompt', fixture(name));
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, '', name);
    assert.equal(lastCapEvent(dir).type, 'cap.warned', name);
  }
  const dir = project('warn');
  const claude = run(dir, 'prompt', JSON.stringify({ session_id: 's1', prompt: 'go' }));
  assert.match(JSON.parse(claude.stdout).systemMessage, /90%/);
});

test('Codex: a bad hook option is still refused in the form Codex enforces', () => {
  const dir = project('none');
  const result = run(dir, 'guard', fixture('codex/PreToolUse.json'), ['--bogus']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /invalid_options.*misconfigured.*--bogus/);
  const claude = run(dir, 'guard', JSON.stringify({ session_id: 's1', tool_name: 'Read' }), ['--bogus']);
  assert.equal(claude.status, 2);
  assert.match(claude.stderr, /misconfigured, failing closed: Unknown option: --bogus/);
});
