'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, render, parseArgs } = require('../scripts/audit.js');
const { run: costReport } = require('../../lsh-cost/scripts/report.js');

const AUDIT = path.join(__dirname, '..', 'scripts', 'audit.js');
const SKILLS = path.resolve(__dirname, '..', '..');
const EVALUATE = path.join(SKILLS, 'lsh-rules', 'scripts', 'evaluate.js');
const CAP = path.join(SKILLS, 'lsh-cap', 'scripts', 'cap.js');
const RULES = path.join(SKILLS, 'lsh-rules', 'scripts', 'default-rules.json');

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-audit-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.mission'));
  fs.copyFileSync(RULES, path.join(dir, '.leashr', 'rules.json'));
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'alpha' }));
  return dir;
}

const journal = (dir) => path.join(dir, '.mission', 'events.jsonl');
const append = (dir, events) => fs.appendFileSync(journal(dir), events.map((e) => JSON.stringify(e)).join('\n') + '\n');

// Runs both real PreToolUse hooks, as Claude Code does, for one tool call.
function toolCall(dir, session, id, toolName, toolInput, agentId) {
  const input = JSON.stringify({ session_id: session, tool_name: toolName, tool_input: toolInput, tool_use_id: id, agent_id: agentId, hook_event_name: 'PreToolUse' });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLAUDE_PROJECT_DIR: dir };
  const rules = spawnSync(process.execPath, [EVALUATE], { input, env, encoding: 'utf8' });
  const cap = spawnSync(process.execPath, [CAP, 'guard'], { input, env, encoding: 'utf8' });
  // a cap reached in the main session refuses the call and stops the session: exit 0 with continue:false (lsh-cap B6)
  const stopped = cap.status === 0 && cap.stdout && JSON.parse(cap.stdout).continue === false;
  return { rules: rules.status, cap: stopped ? 'stop' : cap.status };
}

function buildJournal() {
  const dir = tempProject();
  const now = Date.now();
  fs.writeFileSync(path.join(dir, '.leashr', 'state', 'collector.json'), JSON.stringify({ updated_at: now + 60000 }));
  fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), JSON.stringify({ version: 1, mission_usd: 0.01 }));
  const ts = new Date(now - 1000).toISOString();
  append(dir, [
    { ts, mission: 'alpha', type: 'mission.session', source: 'lsh-mission', session: 'sess-a' },
    { ts, mission: null, type: 'cost.request', cost_usd_est: 0.004, source: 'otel', session: 'sess-a', request_id: 'r1', agent: 'main' },
    { ts, mission: 'beta', type: 'cost.request', cost_usd_est: 0.5, source: 'otel', session: 'sess-b', request_id: 'r2', agent: 'main' },
  ]);
  const outcomes = [];
  outcomes.push(toolCall(dir, 'sess-a', 'toolu_1', 'Bash', { command: 'git status' }));
  outcomes.push(toolCall(dir, 'sess-a', 'toolu_2', 'Bash', { command: 'git push --force origin main' }));
  outcomes.push(toolCall(dir, 'sess-a', 'toolu_3', 'Read', { file_path: 'src/a.js' }, 'agent-sub-1'));
  append(dir, [{ ts: new Date().toISOString(), mission: null, type: 'cost.request', cost_usd_est: 0.007, source: 'otel', session: 'sess-a', request_id: 'r3', agent: 'general-purpose', agent_id: 'agent-sub-1' }]);
  outcomes.push(toolCall(dir, 'sess-a', 'toolu_4', 'Bash', { command: 'ls' }));
  return { dir, outcomes };
}

const audit = (args) => spawnSync(process.execPath, [AUDIT, ...args], { encoding: 'utf8' });

test('every hook decision of every tool call is found; deny > ask > allow, and a defer does not vote', () => {
  const { dir, outcomes } = buildJournal();
  assert.deepEqual(outcomes, [{ rules: 0, cap: 0 }, { rules: 2, cap: 0 }, { rules: 0, cap: 0 }, { rules: 0, cap: 'stop' }]);
  const result = run(parseArgs(['--dir', dir, '--summary']));
  assert.equal(result.views.length, 8, 'two hooks x four calls');
  const calls = result.summary.tool_calls;
  assert.equal(calls.calls, 4);
  assert.deepEqual(calls.hooks_seen, ['lsh-cap', 'lsh-rules']);
  assert.equal(calls.calls_missing_a_hook, 0);
  assert.deepEqual(calls.final, { deny: 2, allow: 1, defer: 1 });
  assert.equal(result.summary.by_rule['deny-git-force-push'], 1);
  assert.equal(result.summary.by_rule['cap-mission'], 1);
  assert.equal(result.summary.by_agent['agent-su'], 2);
  const text = audit(['--dir', dir]).stdout;
  assert.match(text, /guard\.denied\s+deny\s+deny-git-force-push\s+Bash\s+git push --force origin main/);
  assert.match(text, /cap\.reached\s+deny\s+cap-mission\s+Bash\s+ls/);
});

test('filters: decision, rule, type, session, agent, mission, period', () => {
  const { dir } = buildJournal();
  const count = (args) => run(parseArgs(['--dir', dir, ...args])).views.length;
  assert.equal(count(['--decision', 'deny']), 2);
  assert.equal(count(['--rule', 'deny-git-force-push']), 1);
  assert.equal(count(['--type', 'cap']), 4);
  assert.equal(count(['--type', 'cap.reached,guard.denied']), 2);
  assert.equal(count(['--session', 'sess-a']), 8);
  assert.equal(count(['--session', 'nope']), 0);
  assert.equal(count(['--agent', 'agent-sub']), 2);
  assert.equal(count(['--agent', 'main']), 6);
  assert.equal(count(['--mission', 'alpha']), 8);
  assert.equal(count(['--since', '1h']), 8);
  assert.equal(count(['--until', '2000-01-01T00:00:00Z']), 0);
  assert.equal(count(['--all']), 13, '3 seeded + 8 hook decisions + 1 request + the binding event the first hook of sess-a writes');
  assert.equal(count(['--limit', '3']), 3);
});

test('estimated cost in the audit equals the lsh-cost report, per mission and in total', () => {
  const { dir } = buildJournal();
  for (const mission of ['alpha', 'beta', null]) {
    const args = ['--dir', dir, '--summary', '--all', ...(mission ? ['--mission', mission] : [])];
    const fromAudit = run(parseArgs(args)).summary.cost;
    const fromCost = costReport({ dir, events: null, mission, session: null, transcript: null, expect: null });
    assert.equal(fromAudit.cost_nano, fromCost.total.cost_nano, `mission ${mission}`);
    assert.equal(fromAudit.requests, fromCost.requests);
  }
});

test('read-only: the journal is byte for byte the same after every format', () => {
  const { dir } = buildJournal();
  const snapshot = () => {
    const out = {};
    const walk = (d) => {
      for (const name of fs.readdirSync(d).sort()) {
        const p = path.join(d, name);
        if (fs.statSync(p).isDirectory()) walk(p);
        else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64');
      }
    };
    walk(path.join(dir, '.mission'));
    return out;
  };
  const before = snapshot();
  for (const format of ['table', 'json', 'jsonl', 'csv']) {
    assert.equal(audit(['--dir', dir, '--format', format, '--all']).status, 0);
    assert.equal(audit(['--dir', dir, '--format', format, '--summary']).status, 0);
  }
  assert.deepEqual(snapshot(), before);
});

test('no secret and no personal field is ever printed, in any format', () => {
  const dir = tempProject();
  append(dir, [
    { ts: new Date().toISOString(), type: 'guard.denied', decision: 'deny', rule: 'x', tool: 'Bash', source: 'third-party',
      target: 'curl -H "Authorization: Bearer sk-FAKEFAKEFAKEFAKE" https://api.test', reason: 'token ghp_FAKEFAKEFAKEFAKE1234',
      'user.email': 'someone@example.test', prompt: 'my password is hunter2', tool_input: { command: 'API_KEY=sk-FAKEFAKEFAKEFAKE x' } },
    { ts: new Date().toISOString(), type: 'tool.failed', tool: 'Bash', target: 'export DB_PASSWORD=FAKEFAKEFAKE', error: 'Exit code 1\nAKIAFAKEFAKEFAKEFAKE', source: 'lsh-learn' },
  ]);
  for (const format of ['table', 'json', 'jsonl', 'csv']) {
    for (const extra of [[], ['--summary']]) {
      const out = audit(['--dir', dir, '--all', '--format', format, ...extra]).stdout;
      for (const leak of ['FAKEFAKE', 'someone@example.test', 'hunter2', 'AKIAFAKE']) assert.ok(!out.includes(leak), `${format} ${extra} leaks ${leak}`);
    }
  }
});

test('unparsable lines are counted, bad options are refused', () => {
  const dir = tempProject();
  fs.writeFileSync(journal(dir), '{broken\n');
  const result = audit(['--dir', dir]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /1 unparsable lines/);
  assert.equal(audit(['--dir', dir, '--decision', 'maybe']).status, 1);
  assert.equal(audit(['--dir', dir, '--since', 'yesterdayish']).status, 1);
  assert.equal(audit(['--dir', dir, '--format', 'xml']).status, 1);
});

test('rendering an empty journal says so', () => {
  const dir = tempProject();
  const options = parseArgs(['--dir', dir]);
  assert.match(render(run(options), options), /No event matches/);
});

test('the shared events.js is identical to the lsh-mission copy', () => {
  const read = (skill) => fs.readFileSync(path.join(SKILLS, skill, 'scripts', 'events.js'), 'utf8');
  assert.equal(read('lsh-audit'), read('lsh-mission'));
});

test('csv neutralises cells a spreadsheet would run as a formula', () => {
  const dir = tempProject();
  const ts = new Date().toISOString();
  append(dir, ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)', '\tcmd', 'plain text', 'a=b'].map((target) => (
    { ts, type: 'guard.denied', decision: 'deny', rule: 'x', tool: 'Bash', source: 'third-party', target }
  )));
  const rows = audit(['--dir', dir, '--all', '--format', 'csv']).stdout.split('\n');
  const text = rows.join('\n');
  for (const bad of ['=HYPERLINK', '+1+1', '-2+3', '@SUM', '\tcmd']) {
    assert.ok(text.includes(`'${bad}`) || text.includes(`"'${bad}`), `not neutralised: ${bad}`);
  }
  assert.ok(text.includes('plain text') && text.includes('a=b'));
});

function writeDay(dir, day, events) {
  const file = path.join(dir, '.mission', 'events', `${day}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

const decision = (ts, extra = {}) => ({ ts, mission: 'alpha', type: 'guard.denied', source: 'lsh-rules', session: 's1', tool: 'Bash', target: 'x', rule: 'r', decision: 'deny', ...extra });
const localTs = (daysAgo) => {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(12, 0, 0, 0);
  return d.toISOString();
};
const dayOf = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

test('B5: audit reads every day file and the legacy events.jsonl; --since limits the day files read', () => {
  const dir = tempProject();
  for (const ago of [10, 5, 1, 0]) writeDay(dir, dayOf(localTs(ago)), [decision(localTs(ago), { target: `day-${ago}` })]);
  append(dir, [decision(localTs(20), { target: 'legacy' })]);
  const all = run(parseArgs(['--dir', dir]));
  assert.equal(all.total, 5);
  assert.deepEqual(all.views.map((v) => v.target), ['legacy', 'day-10', 'day-5', 'day-1', 'day-0']);
  const week = run(parseArgs(['--dir', dir, '--since', '7d']));
  assert.deepEqual(week.views.map((v) => v.target), ['day-5', 'day-1', 'day-0']);
  assert.ok(week.total < all.total, 'older day files are not read');
  const middle = run(parseArgs(['--dir', dir, '--since', '8d', '--until', '3d']));
  assert.deepEqual(middle.views.map((v) => v.target), ['day-5']);
  assert.equal(run(parseArgs(['--dir', dir, '--since', '7d', '--summary'])).total, 5, 'a summary reads every day (session links)');
});

test('B5: the cost summary attributes a request through a link written on an earlier day', () => {
  const dir = tempProject();
  writeDay(dir, dayOf(localTs(3)), [{ ts: localTs(3), mission: 'beta', type: 'mission.session', source: 'lsh-mission', session: 'sx' }]);
  writeDay(dir, dayOf(localTs(0)), [{ ts: localTs(0), mission: null, type: 'cost.request', cost_usd_est: 0.25, source: 'otel', session: 'sx', request_id: 'r1', agent: 'main' }]);
  const summary = run(parseArgs(['--dir', dir, '--summary', '--since', '1d', '--mission', 'beta'])).summary;
  assert.equal(summary.cost.requests, 1);
  assert.equal(summary.cost.cost_nano, 250000000);
});

// CA-19: filter and count by agent name, as the hooks write it (agent_type of a sub-agent, main otherwise).
function namedCall(dir, id, command, agentType, agentId) {
  const input = JSON.stringify({ session_id: 'sess-n', tool_name: 'Bash', tool_input: { command }, tool_use_id: id, hook_event_name: 'PreToolUse', ...(agentType ? { agent_type: agentType, agent_id: agentId } : {}) });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLAUDE_PROJECT_DIR: dir };
  spawnSync(process.execPath, [EVALUATE], { input, env, encoding: 'utf8' });
  spawnSync(process.execPath, [CAP, 'guard'], { input, env, encoding: 'utf8' });
}

test('CA-19 --agent lsh:review returns exactly the decisions of that sub-agent, compared literally; --summary counts by name', () => {
  const dir = tempProject();
  namedCall(dir, 't1', 'git diff', 'lsh:review', 'r1');
  namedCall(dir, 't2', 'echo x > f.txt', 'lsh:review', 'r1');
  namedCall(dir, 't3', 'echo x > f.txt', 'lsh:standard', 's1');
  namedCall(dir, 't4', 'ls', null, null);
  namedCall(dir, 't5', 'ls', 'lsh:reviewer', 'r9');
  namedCall(dir, 't6', 'ls', 'lshXreview', 'r8');
  const views = run(parseArgs(['--dir', dir, '--agent', 'lsh:review'])).views;
  assert.equal(views.length, 4, 'two calls x two hooks');
  assert.deepEqual([...new Set(views.map((v) => v.tool_use_id))].sort(), ['t1', 't2']);
  assert.ok(views.every((v) => v.agent === 'lsh:review'));
  assert.deepEqual(views.filter((v) => v.source === 'lsh-rules').map((v) => [v.tool_use_id, v.decision, v.rule]), [['t1', 'allow', 'allow-read-only-shell'], ['t2', 'deny', 'deny-review-writes']]);
  assert.equal(run(parseArgs(['--dir', dir, '--agent', 'lsh.review'])).views.length, 0, 'not a regular expression');
  assert.equal(run(parseArgs(['--dir', dir, '--agent', 'main'])).views.length, 2);
  const summary = run(parseArgs(['--dir', dir, '--summary'])).summary;
  assert.deepEqual(summary.by_agent_name, { 'lsh:review': 4, 'lsh:reviewer': 2, 'lsh:standard': 2, lshXreview: 2, main: 2 });
  const text = audit(['--dir', dir, '--summary']).stdout;
  assert.match(text, /By agent name[^\n]*\n\s+4\s+lsh:review\n/);
  const table = audit(['--dir', dir, '--agent', 'lsh:review']).stdout;
  assert.match(table, /deny-review-writes\s+Bash\s+echo x > f\.txt\s+sess-n\s+lsh:review/);
});

test('CA-19 a per-agent cap decision shows the agent spend and its masked part', () => {
  const dir = tempProject();
  append(dir, [{ ts: new Date().toISOString(), mission: 'alpha', type: 'cap.reached', source: 'lsh-cap', decision: 'deny', rule: 'cap-agent', scope: 'agent:lsh:fast', agent: 'lsh:fast', agent_id: 'f1', agent_spent_usd: 0.0028, agent_masked_usd: 0.0028, session: 's' }]);
  const [view] = run(parseArgs(['--dir', dir, '--agent', 'lsh:fast'])).views;
  assert.equal(view.agent_spent_usd, 0.0028);
  assert.equal(view.agent_masked_usd, 0.0028);
});

test('CA-14 merge.decision events of lsh:merge: listed with pr, head, base, mode, executed and cost; the summary counts the three decisions', () => {
  const dir = tempProject();
  const event = (decision, rule, pr, executed, cost) => ({ ts: new Date().toISOString(), type: 'merge.decision', pr, head: 'a'.repeat(40), base: 'main', mode: 'observe', decision, rule, reasons: ['secret ghp_FAKEFAKEFAKEFAKE1234'], cost_usd: cost, executed, decided_by: 'lsh:merge', prompt: 'never printed' });
  append(dir, [event('merge', 'docs-only', 148, false, 0.4), event('ask-human', 'floor:policy-changed', 149, false, null), event('wait', 'floor:checks-pending', 150, false, 0.91), event('merge', 'docs-only', 151, true, 0.2)]);
  const file = journal(dir);
  const out = audit(['--events', file, '--type', 'merge', '--summary']).stdout;
  assert.match(out, /Decisions:\n\s+2\s+merge\n\s+1\s+ask-human\n\s+1\s+wait\n/);
  assert.match(out, /By rule:[\s\S]*\s2\s+docs-only/);
  assert.match(out, /lsh:merge decisions: 4 \(executed 1, observed only 3\)/);
  const [first, second] = run(parseArgs(['--events', file, '--type', 'merge'])).views;
  assert.deepEqual({ pr: first.pr, base: first.base, mode: first.mode, executed: first.executed, cost_usd: first.cost_usd, head: first.head }, { pr: 148, base: 'main', mode: 'observe', executed: false, cost_usd: 0.4, head: 'a'.repeat(40) });
  assert.equal(second.cost_usd, null);
  assert.equal(run(parseArgs(['--dir', dir])).views.length, 4, 'merge.decision is in the default view');
  for (const format of ['table', 'json', 'jsonl', 'csv']) {
    const text = audit(['--events', file, '--type', 'merge', '--format', format]).stdout;
    assert.ok(!text.includes('FAKEFAKE') && !text.includes('never printed'), `${format} leaks`);
  }
  assert.match(audit(['--events', file, '--type', 'merge']).stdout, /PR #148/);
});
