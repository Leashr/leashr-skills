'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ctx = require('../scripts/context.js');
const { localDay } = require('../scripts/events.js');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const CLI = path.join(SCRIPTS, 'context.js');
// Fake token, built at run time so the secret scanner of the repository does not flag the test itself.
const SECRET = ['ghp', 'abcdefgh1234567890'].join('_');
const SESSION = 'b1f4c2d0-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const at = (minute) => new Date(NOW - (60 - minute) * 60000).toISOString();

let n = 0;
const line = (type, content, extra = {}) => ({ type, uuid: `uuid-${String(++n).padStart(3, '0')}`, sessionId: SESSION, timestamp: at(n), message: { role: type, content }, ...extra });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, isError = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error: isError });

function fixtureLines() {
  n = 0;
  return [
    { type: 'queue-operation', operation: 'enqueue', sessionId: SESSION },
    line('user', `Fix the billing rounding bug. Never touch migrations/. Staging token is ${SECRET}`),
    line('assistant', [{ type: 'text', text: 'I will run the tests first.' }], { message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'I will run the tests first.' }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 20 } } }),
    line('assistant', [use('t1', 'Bash', { command: 'npm test' })]),
    line('user', [result('t1', 'Exit code 1\nFAIL billing.test.js\nexpected 10.01', true)]),
    line('assistant', [use('t2', 'Bash', { command: 'npm test' })]),
    line('user', [result('t2', 'Exit code 1\nFAIL billing.test.js\nexpected 10.01', true)]),
    line('assistant', [use('t3', 'Read', { file_path: 'src/big.js' })]),
    line('user', [result('t3', 'x'.repeat(30000))]),
    line('assistant', [use('t4', 'Edit', { file_path: 'src/billing.js', old_string: 'round(', new_string: 'roundHalfEven(' })]),
    line('user', [result('t4', 'The file src/billing.js has been updated.')]),
    line('assistant', [{ type: 'text', text: 'Decision: round half-even, because the ledger export requires it.' }]),
    line('assistant', [use('t5', 'Bash', { command: 'node --test' })]),
    line('user', [result('t5', [{ type: 'text', text: 'pass 12\nfail 0' }])]),
    line('user', [{ type: 'text', text: 'Base directory for this skill: /x' }], { isMeta: true }),
    line('user', '<command-name>/lsh-context</command-name>'),
    line('user', 'Now also update the changelog, it is still open.'),
    line('assistant', [{ type: 'text', text: 'sub-agent work' }], { isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub-agent' }], usage: { input_tokens: 99999, output_tokens: 1 } } }),
    { type: 'system', subtype: 'compact_boundary', uuid: 'uuid-cb', sessionId: SESSION, timestamp: at(40) },
    line('assistant', [{ type: 'text', text: 'Done.' }], { message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 50 } } }),
  ];
}

function setup({ events = [], current = { mission: 'billing-fix', started_at: at(0) } } = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-context-'));
  const transcript = path.join(project, 'session.jsonl');
  fs.writeFileSync(transcript, `${fixtureLines().map((l) => JSON.stringify(l)).join('\n')}\nnot json\n`);
  if (current) {
    fs.mkdirSync(path.join(project, '.mission'), { recursive: true });
    fs.writeFileSync(path.join(project, '.mission', 'current.json'), JSON.stringify(current));
  }
  if (events.length) {
    const file = path.join(project, '.mission', 'events', `${localDay(new Date(NOW))}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  }
  return { project, transcript };
}

const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...opts });
const raw = (file) => fs.readFileSync(file, 'utf8');
const journalText = (project) => {
  const dir = path.join(project, '.mission', 'events');
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => raw(path.join(dir, f))).join('') : '';
};

test('CA-07 extract: valid state, every element has a source, nothing invented', () => {
  const { project, transcript } = setup({
    events: [
      { ts: at(5), mission: 'billing-fix', type: 'guard.denied', session: SESSION, rule: 'deny-git-force-push', tool: 'Bash', target: 'git push --force' },
      { ts: at(6), mission: 'billing-fix', type: 'guard.denied', session: 'other-session', rule: 'x', tool: 'Bash', target: 'y' },
      { ts: at(7), mission: 'billing-fix', type: 'cost.request', session: SESSION, request_id: 'r1', cost_usd_est: 0.25 },
    ],
  });
  const state = ctx.extractState(project, transcript, { now: NOW });
  assert.deepEqual(ctx.checkState(state), []);
  assert.equal(state.session, SESSION);
  assert.equal(state.mission, 'billing-fix');
  const toolInputs = fixtureLines().flatMap((l) => (Array.isArray(l.message && l.message.content) ? l.message.content : [])).filter((b) => b.type === 'tool_use').map((b) => JSON.stringify(b.input));
  for (const f of state.files_touched) assert.ok(toolInputs.some((i) => i.includes(f.path)), f.path);
  for (const c of state.commands_failed) assert.ok(toolInputs.some((i) => i.includes(c.command)), c.command);
  assert.deepEqual(state.files_touched.map((f) => [f.path, f.operations]), [['src/billing.js', ['Edit']]]);
  assert.deepEqual(state.commands_failed.map((c) => [c.command, c.count, c.exit_code]), [['npm test', 2, 1]]);
  assert.deepEqual(state.proofs.map((p) => p.command), ['node --test']);
  assert.deepEqual(state.requests.map((r) => r.text.slice(0, 20)), ['Fix the billing roun', 'Now also update the ']);
  assert.deepEqual(state.denied.map((d) => d.rule), ['deny-git-force-push']);
  assert.deepEqual(state.cost, { usd: 0.25, requests: 1, source: 'journal:cost.request' });
  for (const key of ['requests', 'files_touched', 'commands_failed', 'proofs', 'denied']) for (const item of state[key]) assert.ok(item.source, `${key} source`);
});

test('check rejects a broken state and names each problem (CLI exit 1)', () => {
  const { project } = setup();
  const file = path.join(project, 'bad.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, requests: [{ text: 'x' }], decisions: [{ text: 'd' }] }));
  const r = run(['check', file]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /version must be 1/);
  assert.match(r.stderr, /requests\[0\] has no source/);
  assert.match(r.stderr, /decisions\[0\]\.evidence missing/);
});

test('CA-11 report: last call total equals the usage sum of the last main-chain assistant message; biggest results first', () => {
  const { project, transcript } = setup();
  const report = ctx.contextReport(project, transcript, { now: NOW });
  const lastMain = fixtureLines().filter((l) => l.type === 'assistant' && !l.isSidechain && l.message.usage).pop().message.usage;
  assert.equal(report.last_call.total, Object.values(lastMain).reduce((a, b) => a + b, 0));
  assert.equal(report.last_call.total, 2155);
  assert.equal(report.compactions, 1);
  assert.equal(report.biggest[0].tool, 'Read');
  assert.equal(report.biggest[0].bytes, 30000);
  assert.equal(report.biggest[0].big, true);
  assert.equal(report.unparsable, 1);
  const text = ctx.formatReport(report);
  assert.match(text, /Last call \(claude-haiku-5-5\): 2155 tokens/);
  assert.match(text, /30000 bytes {2}Read .*BIG/);
});

test('CA-14 handoff: an invented evidence is refused and nothing is written; a real one is accepted and verifies', () => {
  const { project, transcript } = setup();
  const drafts = path.join(project, 'draft.json');
  fs.writeFileSync(drafts, JSON.stringify({ decisions: [{ text: 'Round half-even', evidence: 'we will use banker rounding everywhere' }] }));
  const refused = run(['handoff', '--dir', project, '--transcript', transcript, '--decisions', drafts]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /decisions\[0\]: evidence not found in the transcript/);
  assert.ok(!fs.existsSync(path.join(project, '.mission', 'handoffs')));

  fs.writeFileSync(drafts, JSON.stringify({
    decisions: [{ text: 'Round half-even', evidence: 'round half-even, because the ledger export requires it' }],
    open_tasks: [{ text: 'Update the changelog', evidence: 'Now also update the changelog' }],
  }));
  const ok = run(['handoff', '--dir', project, '--transcript', transcript, '--decisions', drafts, '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  const { file } = JSON.parse(ok.stdout);
  const handoff = JSON.parse(raw(file));
  assert.equal(handoff.decisions.length, 1);
  assert.match(handoff.text, /## Open tasks\n- Update the changelog/);
  assert.equal(run(['verify', file]).status, 0);

  handoff.decisions.push({ text: 'Invented', evidence: 'nobody ever said this' });
  fs.writeFileSync(file, JSON.stringify(handoff));
  const tampered = run(['verify', file]);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /decisions\[1\]: evidence not found/);
});

test('CA-15 render: at most max_chars, whole items only, objective kept first', () => {
  const { project, transcript } = setup();
  const state = ctx.extractState(project, transcript, { now: NOW });
  state.commands_failed = Array.from({ length: 400 }, (_, i) => ({ command: `npm run step-${i}`, count: 1, exit_code: 1, last_error: 'boom', source: `u${i}` }));
  for (const maxChars of [500, 2000, ctx.HANDOFF_MAX_CHARS]) {
    const text = ctx.renderHandoff(state, { maxChars });
    assert.ok(text.length <= maxChars, `${text.length} > ${maxChars}`);
    assert.match(text, /## Objective/);
    for (const l of text.split('\n').filter((x) => x.startsWith('- `npm run step-'))) assert.match(l, /^- `npm run step-\d+` failed 1x \(exit 1\): boom$/);
    assert.match(text, /item\(s\) left out to stay under/);
  }
});

test('CA-18 no network API in the scripts; handoffs are git-ignored; a planted secret reaches no output', () => {
  for (const file of fs.readdirSync(SCRIPTS)) {
    const text = raw(path.join(SCRIPTS, file));
    assert.doesNotMatch(text, /require\(['"](?:node:)?(?:http|https|net|tls|dgram|http2)['"]\)|\bfetch\(/, file);
  }
  const { project, transcript } = setup();
  const drafts = path.join(project, 'draft.json');
  fs.writeFileSync(drafts, JSON.stringify({ decisions: [{ text: `Use token ${SECRET} for staging`, evidence: `Staging token is ${SECRET}` }] }));
  const r = run(['handoff', '--dir', project, '--transcript', transcript, '--decisions', drafts, '--note', `remember ${SECRET}`, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const { file } = JSON.parse(r.stdout);
  assert.ok(!raw(file).includes(SECRET), 'handoff file');
  assert.ok(!journalText(project).includes(SECRET), 'journal');
  assert.equal(run(['verify', file]).status, 0, 'a masked evidence still verifies');
  for (const args of [['report'], ['report', '--json'], ['extract'], ['resume']]) {
    const out = run([...args, '--dir', project, '--transcript', transcript]);
    assert.ok(!(out.stdout + out.stderr).includes(SECRET), args.join(' '));
  }
  assert.equal(raw(path.join(project, '.mission', 'handoffs', '.gitignore')), '*\n');
  const git = spawnSync('git', ['init', '-q'], { cwd: project });
  if (git.status === 0) assert.equal(spawnSync('git', ['check-ignore', '-q', file], { cwd: project }).status, 0);
});

test('handoff without decisions (no model call) and the journal event carries no content', () => {
  const { project, transcript } = setup();
  const r = run(['handoff', '--dir', project, '--transcript', transcript, '--json', '--now', new Date(NOW).toISOString()]);
  assert.equal(r.status, 0, r.stderr);
  const event = journalText(project).trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.type === 'context.handoff');
  assert.equal(event.mission, 'billing-fix');
  assert.equal(event.commands_failed, 1);
  assert.equal(event.decisions, 0);
  assert.ok(!('text' in event) && !('requests' in event));
});

test('resume: latest handoff of the current mission, once; other mission and old handoffs are not loaded', () => {
  const { project, transcript } = setup();
  const iso = (ms) => new Date(ms).toISOString();
  assert.equal(run(['handoff', '--dir', project, '--transcript', transcript, '--now', iso(NOW - 7200000), '--note', 'older']).status, 0);
  assert.equal(run(['handoff', '--dir', project, '--transcript', transcript, '--now', iso(NOW), '--note', 'newest']).status, 0);
  const first = run(['resume', '--dir', project, '--now', iso(NOW + 60000)]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Note: newest/);
  assert.doesNotMatch(first.stdout, /already loaded/);
  assert.match(run(['resume', '--dir', project, '--now', iso(NOW + 120000)]).stdout, /already loaded once/);

  const other = run(['resume', '--dir', project, '--mission', 'another']);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /no handoff for mission another/);
  const old = run(['resume', '--dir', project, '--now', iso(NOW + 30 * 3600000)]);
  assert.equal(old.status, 1);
  assert.match(old.stderr, /h old \(limit 24 h\); not loaded/);
  const types = journalText(project).trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepEqual(types.filter((t) => t === 'context.resume').length, 2);
});

test('the transcript is found in Claude Code projects folder of the project (most recent first)', () => {
  const { project } = setup();
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-context-config-'));
  const dir = ctx.projectTranscriptDir(project, { CLAUDE_CONFIG_DIR: config });
  assert.match(path.basename(dir), /^[A-Za-z0-9-]+$/);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'old.jsonl'), '');
  fs.utimesSync(path.join(dir, 'old.jsonl'), new Date(Date.now() - 600000), new Date(Date.now() - 600000));
  fs.writeFileSync(path.join(dir, 'new.jsonl'), '');
  assert.equal(path.basename(ctx.findTranscript(project, {}, { CLAUDE_CONFIG_DIR: config })), 'new.jsonl');
  assert.equal(path.basename(ctx.findTranscript(project, { session: 'old' }, { CLAUDE_CONFIG_DIR: config })), 'old.jsonl');
  assert.throws(() => ctx.findTranscript(project, { session: 'nope' }, { CLAUDE_CONFIG_DIR: config }), /no transcript for session nope/);
  const none = run(['report', '--dir', project], { env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(config, 'empty') } });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no transcript found/);
});

test('a one-word quote is refused: an evidence is a whole phrase', () => {
  const { project, transcript } = setup();
  const drafts = path.join(project, 'draft.json');
  fs.writeFileSync(drafts, JSON.stringify({ decisions: [{ text: 'Tests matter', evidence: 'test' }] }));
  const r = run(['handoff', '--dir', project, '--transcript', transcript, '--decisions', drafts]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /evidence shorter than 15 characters/);
});

test('a long note stays inside --max-chars', () => {
  const { project, transcript } = setup();
  const r = run(['handoff', '--dir', project, '--transcript', transcript, '--max-chars', '500', '--note', 'n'.repeat(1500), '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(raw(JSON.parse(r.stdout).file)).text.length <= 500);
});

test('a mission that is not a slug is refused before any file name is built', () => {
  const { project, transcript } = setup({ current: { mission: '../../escape' } });
  const r = run(['handoff', '--dir', project, '--transcript', transcript]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a valid slug/);
  assert.ok(!fs.existsSync(path.join(project, '..', 'escape')));
  assert.ok(!fs.existsSync(path.join(project, '.mission', 'handoffs')));
});

test('resume skips an unreadable handoff file and says so', () => {
  const { project, transcript } = setup();
  assert.equal(run(['handoff', '--dir', project, '--transcript', transcript]).status, 0);
  fs.writeFileSync(path.join(project, '.mission', 'handoffs', 'broken.json'), '{half');
  const r = run(['resume', '--dir', project]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Unreadable handoff file\(s\) skipped: broken\.json/);
  assert.match(r.stdout, /# Handoff billing-fix/);
});

test('bad arguments exit 1', () => {
  for (const args of [['bogus'], ['report', '--top', '0'], ['handoff', '--max-chars', '100'], ['check'], ['report', '--now', 'x'], ['report', '--wat']]) {
    assert.equal(run(args).status, 1, args.join(' '));
  }
});

const hook = (name, input, opts = {}) => run(['hook', name, ...(opts.args || [])], { input: typeof input === 'string' ? input : JSON.stringify(input), env: { ...process.env, CLAUDE_PROJECT_DIR: opts.project || '' } });

test('CA-09 pre-compact: guard against a reply-only summary, user instructions first, dead ends and requests, at most 9,000 characters, secret masked', () => {
  const { project, transcript } = setup();
  const r = hook('pre-compact', { session_id: SESSION, transcript_path: transcript, cwd: project, hook_event_name: 'PreCompact', trigger: 'manual', custom_instructions: 'Focus on the billing module' }, { project });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.ok(out.startsWith("The user's own instructions for this summary come first: Focus on the billing module"));
  assert.match(out, /Do not answer the last message/);
  assert.match(out, /- `npm test` failed 2x \(exit 1\)/);
  assert.match(out, /- Fix the billing rounding bug\. Never touch migrations\//);
  assert.match(out, /- src\/billing\.js \(Edit\)/);
  assert.ok(!out.includes(SECRET), 'secret masked');
  const state = ctx.extractState(project, transcript, { now: NOW });
  state.requests = Array.from({ length: 40 }, (_, i) => ({ text: `request ${i} ${'r'.repeat(1500)}`, source: `u${i}` }));
  const big = ctx.preCompactText(state, 'c'.repeat(20000));
  assert.ok(big.length <= ctx.PRECOMPACT_MAX, `${big.length}`);
  for (const l of big.split('\n').filter((x) => x.startsWith('- request '))) assert.match(l, /^- request \d+ r{1500}$/, 'whole items only');
});

test('CA-08 hooks never block: broken input, missing transcript, unknown hook all exit 0 without output', () => {
  const { project } = setup();
  fs.mkdirSync(path.join(project, '.mission', 'events'), { recursive: true });
  for (const [name, input] of [['pre-compact', '{not json'], ['pre-compact', { transcript_path: path.join(project, 'no-such-dir', 'nope.jsonl'), cwd: project }], ['post-compact', '[]'], ['session-start', { source: 'compact', cwd: project }], ['unknown-hook', {}]]) {
    const r = hook(name, input, { project });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.stdout, '', name);
  }
  const errors = journalText(project).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'context.error');
  assert.equal(errors.length, 1, 'the missing transcript of pre-compact is logged');
  assert.equal(errors[0].hook, 'pre-compact');
});

test('pre-compact on a fork not written yet reads the most recent transcript of the same folder', () => {
  const { project, transcript } = setup();
  const r = hook('pre-compact', { transcript_path: path.join(path.dirname(transcript), 'fork-not-written.jsonl'), cwd: project, trigger: 'manual' }, { project });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /- `npm test` failed 2x/);
});

test('CA-10 post-compact: context.compact with tokens from the boundary, size and hash of the summary, never its text', () => {
  const { project, transcript } = setup();
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: SESSION, compactMetadata: { trigger: 'manual', preTokens: 48000, postTokens: 5000, durationMs: 12000 } })}\n`);
  const summary = 'Summary:\n1. Primary Request: the WOMBAT-7731 code word must be kept';
  const r = hook('post-compact', { session_id: SESSION, transcript_path: transcript, cwd: project, trigger: 'manual', compact_summary: summary }, { project });
  assert.equal(r.status, 0, r.stderr);
  const event = journalText(project).trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.type === 'context.compact');
  assert.deepEqual([event.mission, event.trigger, event.pre_tokens, event.post_tokens, event.duration_ms, event.summary_chars, event.summary_has_sections], ['billing-fix', 'manual', 48000, 5000, 12000, summary.length, true]);
  assert.match(event.summary_sha256, /^[0-9a-f]{64}$/);
  assert.ok(!journalText(project).includes('WOMBAT-7731'));
});

test('session-start after compact: short reminder of dead ends as additionalContext; nothing when there is none', () => {
  const { project, transcript } = setup();
  const r = hook('session-start', { session_id: SESSION, transcript_path: transcript, cwd: project, source: 'compact' }, { project });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'SessionStart');
  assert.match(out.additionalContext, /mission billing-fix/);
  assert.match(out.additionalContext, /- `npm test` \(exit 1\)/);
  const clean = path.join(project, 'clean.jsonl');
  fs.writeFileSync(clean, `${JSON.stringify({ type: 'user', uuid: 'u1', sessionId: SESSION, message: { role: 'user', content: 'hello there' } })}\n`);
  assert.equal(hook('session-start', { transcript_path: clean, cwd: project, source: 'compact' }, { project }).stdout, '');
  assert.equal(hook('session-start', { transcript_path: transcript, cwd: project, source: 'startup' }, { project }).stdout, '', 'no auto-resume without the option');
});

test('CA-16 auto-resume at /clear: the handoff is injected once; an old handoff gives a notice; off without --auto-resume', () => {
  const { project, transcript } = setup();
  assert.equal(run(['handoff', '--dir', project, '--transcript', transcript, '--note', 'pick up the changelog']).status, 0);
  const input = { session_id: 'new-session', cwd: project, source: 'clear' };
  assert.equal(hook('session-start', input, { project }).stdout, '', 'off by default');
  const first = hook('session-start', input, { project, args: ['--auto-resume'] });
  assert.equal(first.status, 0, first.stderr);
  const text = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /^Leashr handoff of the previous session/);
  assert.match(text, /Note: pick up the changelog/);
  assert.ok(text.length <= 10000);
  assert.equal(hook('session-start', input, { project, args: ['--auto-resume'] }).stdout, '', 'loaded once only');
  assert.equal(run(['resume', '--dir', project]).status, 0, '/lsh-resume still loads it on demand');

  const handoffs = path.join(project, '.mission', 'handoffs');
  const file = path.join(handoffs, fs.readdirSync(handoffs).find((f) => f.endsWith('.json')));
  const h = JSON.parse(raw(file));
  h.consumed_at = null;
  h.created = new Date(Date.now() - 48 * 3600000).toISOString();
  fs.writeFileSync(file, JSON.stringify(h));
  const old = hook('session-start', input, { project, args: ['--auto-resume'] });
  assert.match(JSON.parse(old.stdout).hookSpecificOutput.additionalContext, /no handoff loaded \(.*h old \(limit 24 h\)/);
});
