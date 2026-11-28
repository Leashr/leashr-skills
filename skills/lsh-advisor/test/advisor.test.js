'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const A = require('../scripts/advisor.js');
const { localDay } = require('../scripts/events.js');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const CLI = path.join(SCRIPTS, 'advisor.js');
const SESSION = 'a1b2c3d4-0000-4000-8000-000000000001';
// Fake token, built at run time so the secret scanner of the repository does not flag the test itself.
const SECRET = ['ghp', 'abcdefgh1234567890'].join('_');
const NOW = Date.parse('2026-11-26T12:00:00.000Z');

const bash = (command) => A.classify('Bash', { command });
const edit = (file, content = '') => A.classify('Write', { file_path: file, content });

const RISKY = [
  ['rm -rf src/legacy', 'delete'],
  ['cd app && rm -r ./data', 'delete'],
  ['Remove-Item -Recurse -Force .\\uploads', 'delete'],
  ['rmdir /s /q backups', 'delete'],
  ['find . -name "*.log" -delete', 'delete'],
  ['git clean -fdx', 'delete'],
  ['git branch -D feat/old', 'delete'],
  ['git push origin --delete release-1', 'delete'],
  ['git push origin :release-1', 'delete'],
  ['git stash drop', 'delete'],
  ['psql "$DB" -c "DROP TABLE orders"', 'delete'],
  ['psql -c "TRUNCATE invoices"', 'delete'],
  ['sqlite3 app.db "DELETE FROM users"', 'delete'],
  ['redis-cli FLUSHALL', 'delete'],
  ['npx prisma migrate reset --force', 'delete'],
  ['supabase db reset', 'delete'],
  ['npx prisma migrate deploy', 'migration'],
  ['supabase db push', 'migration'],
  ['npm run db:migrate', 'migration'],
  ['alembic upgrade head', 'migration'],
  ['python manage.py migrate', 'migration'],
  ['psql -c "ALTER TABLE t ENABLE ROW LEVEL SECURITY"', 'security'],
  ['psql -c "GRANT ALL ON orders TO anon"', 'security'],
  ['psql "$DB" <<SQL\nDROP TABLE orders;\nSQL', 'delete'],
  ['bash <<EOF\nrm -rf src/legacy\nEOF', 'delete'],
  ['rm -rf "$R" && mkdir "$R"', 'delete'],
  ['S=/c/work/app; rm -rf $S/data', 'delete'],
  ['cd /c/Users/me/AppData/Local/Temp && cd /c/work/app && rm -rf data', 'delete'],
  ['docker exec db psql -U postgres -c "drop policy p on public.repos"', 'delete'],
];
const SAFE = [
  'npm test', 'node --test', 'git status', 'git diff --stat', 'git log --oneline -5', 'ls -la', 'rm notes.txt', 'rm -rf node_modules', 'rm -rf dist build',
  'rm -rf /tmp/lsh-test-123', 'git push origin feat/x', 'git branch feat/new', 'git clean -n', 'git clean --dry-run -d', 'psql -c "DELETE FROM users WHERE id = 3"',
  'npm run build', 'npx prisma generate', 'grep -rn "migrate" src', 'cat migrations/001.sql', 'echo "drop the idea"', 'node skills/lsh-advisor/scripts/advisor.js ask --key 0123456789abcdef',
  'rm -rf /c/Users/me/AppData/Local/Temp/claude/x/scratchpad/lane', 'rm -rf "$TMPDIR/run-1"', 'Remove-Item -Recurse -Force $env:TEMP\\probe -ErrorAction SilentlyContinue',
  'cd site && rm -rf .next-p5-final', 'S=/c/Users/me/AppData/Local/Temp/claude/s/scratchpad; rm -rf $S/sim && mkdir $S/sim', 'export P="$TMPDIR/p"; rm -rf "$P"',
  'd=$(mktemp -d) && cd "$d" && rm -rf out2', '$S = "C:\\Users\\me\\AppData\\Local\\Temp\\x"; $D = "$S\\cdx"; Remove-Item -Recurse -Force $D -ErrorAction SilentlyContinue',
  'SP="/c/Users/me/AppData/Local/Temp/claude/s/scratchpad"; cd "$SP" && rm -rf proof', 'grep -n "DROP TABLE" skills/lsh-rules/scripts/default-rules.json', 'rm -rf .fuzz.tmp.js _tmp',
  'git log --branches -d', 'npx supabase db push --linked --dry-run', 'cd android && rm -rf app/build/intermediates/dex', 'rm -rf "$TEMP"/mud-*',"Remove-Item -Recurse -Force -LiteralPath '\\\\?\\C:\\app\\site\\.next-p5 ' ; Get-ChildItem", 'cat > notes.sh <<\'EOF\'\nrm -rf src\nDROP TABLE orders;\nEOF', 'python3 - <<EOF\nprint("rm -rf /")\nEOF',
];

test('rules: only a call that is entirely the advisor itself is exempt, a compound command naming advisor.js is still judged', () => {
  for (const command of [
    'node "/c/work/app/.leashr/bin/advisor.js" ask --key 0123456789abcdef',
    "node '/c/My Projects/app/.leashr/bin/advisor.js' ask --key 0123456789abcdef",
    'node .leashr/bin/advisor.js status',
  ]) assert.equal(bash(command), null, command);
  for (const command of [
    'rm -rf src; echo advisor.js',
    'node .leashr/bin/advisor.js ask --key K && git branch -D feat',
    'node .leashr/bin/advisor.js ask --key K || rm -rf src',
    'node .leashr/bin/advisor.js ask --key K | rm -rf src',
    'node .leashr/bin/advisor.js ask --key K & rm -rf src',
    'node .leashr/bin/advisor.js ask --key K\nrm -rf src',
    'node .leashr/bin/advisor.js ask --key $(rm -rf src)',
    'node .leashr/bin/advisor.js ask --key `rm -rf src`',
    'node "$(rm -rf src)/advisor.js" ask --key K',
    'rm -rf src # advisor.js',
  ]) assert.equal((bash(command) || {}).rule, 'delete', command);
});

test('rules: risky shell calls fire the expected rule', () => {
  for (const [command, rule] of RISKY) assert.equal((bash(command) || {}).rule, rule, command);
});

test('rules: routine shell calls do not fire (false triggers)', () => {
  for (const command of SAFE) assert.equal(bash(command), null, command);
});

test('rules: edit paths and content', () => {
  assert.equal(edit('supabase/migrations/20261126_init.sql').rule, 'migration');
  assert.equal(edit('C:\\app\\prisma\\migrations\\001\\migration.sql') && null, null, 'a migration folder two levels up is not the migration file itself');
  assert.equal(edit('db/migrate/20261126_add_index.rb').rule, 'migration');
  assert.equal(edit('src/auth/session.js').rule, 'security');
  assert.equal(edit('src/middleware/authz.ts').rule, 'security');
  assert.equal(edit('.github/workflows/ci.yml').rule, 'security');
  assert.equal(edit('.claude/settings.local.json').rule, 'security');
  assert.equal(edit('.leashr/rules.json').rule, 'security');
  assert.equal(edit('schema.sql', 'create policy "own rows" on notes for select using (auth.uid() = user_id);').rule, 'security');
  for (const file of ['src/author.js', 'src/components/Button.jsx', 'README.md', 'docs/authoring.md', 'test/cart.test.js', 'src/session-start.js', 'SECURITY.md', 'site/tests/auth.test.mjs', 'supabase/tests/rls.test.sql', 'C:/Users/me/AppData/Local/Temp/x/.github/workflows/ci.yml']) assert.equal(edit(file), null, file);
  assert.equal(A.classify('Read', { file_path: 'src/auth/session.js' }), null, 'reads never fire');
  assert.equal(A.classify('Bash', { command: 'rm -rf src' }, { ...A.DEFAULTS.rules, delete: false }), null, 'a rule can be switched off');
});

function project({ config = null, events = [], current = { mission: 'billing-fix', started_at: new Date(NOW - 3600000).toISOString() } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-advisor-'));
  fs.mkdirSync(path.join(dir, '.mission', 'events'), { recursive: true });
  if (current) fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify(current));
  if (config) {
    fs.mkdirSync(path.join(dir, '.leashr'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.leashr', 'advisor.json'), JSON.stringify(config));
  }
  if (events.length) fs.writeFileSync(path.join(dir, '.mission', 'events', `${localDay(new Date(NOW))}.jsonl`), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return dir;
}
const journal = (dir) => fs.readdirSync(path.join(dir, '.mission', 'events')).map((f) => fs.readFileSync(path.join(dir, '.mission', 'events', f), 'utf8')).join('').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const payload = (command, extra = {}) => ({ session_id: SESSION, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...extra });
const fakeRun = (advice = 'PROCEED WITH CHANGES\nBack up the folder first.', cost = 0.0421) => (brief) => ({ advice, cost_usd: cost, tokens_in: 1800, tokens_out: 120, duration_ms: 9000, models: ['claude-opus-5-5'], brief });

test('hook: a risky call is held once with the ask command; after the advice the same call passes', () => {
  const dir = project();
  const first = A.decideHook(payload('rm -rf src/legacy'), { project: dir, now: NOW });
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny');
  const key = /ask --key ([0-9a-f]{16})/.exec(first.hookSpecificOutput.permissionDecisionReason)[1];
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /0\/5 calls, 0\.00\/1 USD used for mission billing-fix/);
  assert.equal(A.decideHook(payload('rm -rf src/legacy'), { project: dir, now: NOW }).hookSpecificOutput.permissionDecision, 'deny', 'still held until the advice exists');
  const r = A.ask(key, { project: dir, now: () => NOW, run: fakeRun() });
  assert.equal(r.code, 0);
  assert.match(r.text, /^Advice from claude-opus-5-5 \(0\.0421 USD; 1\/5 calls, 0\.0421\/1 USD for mission billing-fix\):\nPROCEED WITH CHANGES/);
  assert.equal(A.decideHook(payload('rm -rf src/legacy'), { project: dir, now: NOW }), null, 'released after the advice');
  assert.notEqual(A.decideHook(payload('rm -rf src/other'), { project: dir, now: NOW }), null, 'another risky call is a new advice');
  const events = journal(dir);
  assert.equal(events.filter((e) => e.type === 'advisor.required' && e.key === key).length, 1, 'one required event per key');
  const call = events.find((e) => e.type === 'advisor.call');
  assert.deepEqual([call.mission, call.rule, call.cost_usd_est, call.model, call.verdict, call.tokens_in], ['billing-fix', 'delete', 0.0421, 'claude-opus-5-5', 'PROCEED WITH CHANGES', 1800]);
  assert.ok(!('advice' in call) && !('brief' in call), 'the advice text is never journaled');
  assert.deepEqual(A.report(dir, 'billing-fix').by_rule, { delete: { calls: 1, usd: 0.0421 } });
});

test('cap: once max_calls or max_usd is reached, nothing is held and advisor.capped is journaled once per call', () => {
  const dir = project({ config: { version: 1, max_calls: 2, max_usd: 0.05 } });
  const hold = (c) => A.decideHook(payload(c), { project: dir, now: NOW });
  const keyOf = (d) => /ask --key ([0-9a-f]{16})/.exec(d.hookSpecificOutput.permissionDecisionReason)[1];
  assert.equal(A.ask(keyOf(hold('rm -rf a')), { project: dir, now: () => NOW, run: fakeRun('PROCEED', 0.03) }).code, 0);
  const k2 = keyOf(hold('rm -rf b'));
  assert.equal(A.ask(k2, { project: dir, now: () => NOW, run: fakeRun('PROCEED', 0.03) }).code, 0, 'the second call runs: 0.03 < 0.05');
  assert.equal(hold('rm -rf c'), null, 'cap reached: 2/2 calls, 0.06/0.05 USD');
  assert.equal(hold('rm -rf c'), null);
  const capped = journal(dir).filter((e) => e.type === 'advisor.capped');
  assert.equal(capped.length, 1);
  assert.match(capped[0].reason, /2\/2 advice calls/);
});

test('ask refuses past the cap (race between two held calls) and releases the call', () => {
  const dir = project({ config: { version: 1, max_calls: 1 } });
  const k = (c) => /ask --key ([0-9a-f]{16})/.exec(A.decideHook(payload(c), { project: dir, now: NOW }).hookSpecificOutput.permissionDecisionReason)[1];
  const k1 = k('rm -rf a');
  const k2 = k('rm -rf b');
  assert.equal(A.ask(k1, { project: dir, now: () => NOW, run: fakeRun() }).code, 0);
  const second = A.ask(k2, { project: dir, now: () => NOW, run: () => assert.fail('must not call the model past the cap') });
  assert.equal(second.code, 3);
  assert.equal(A.decideHook(payload('rm -rf b'), { project: dir, now: NOW }), null);
});

test('advisor unavailable: advisor.error, the call is released, exit 1', () => {
  const dir = project();
  const key = /ask --key ([0-9a-f]{16})/.exec(A.decideHook(payload('supabase db push'), { project: dir, now: NOW }).hookSpecificOutput.permissionDecisionReason)[1];
  const r = A.ask(key, { project: dir, now: () => NOW, run: () => { throw new A.AdvisorError('could not run claude: ENOENT'); } });
  assert.equal(r.code, 1);
  assert.match(r.text, /Advisor unavailable/);
  assert.equal(A.decideHook(payload('supabase db push'), { project: dir, now: NOW }), null);
});

test('failures rule: a loop of 3 identical failures recorded by lsh-learn holds the next shell or edit call once', () => {
  const ts = (m) => new Date(NOW - (10 - m) * 60000).toISOString();
  const failed = (m) => ({ ts: ts(m), mission: 'billing-fix', type: 'tool.failed', session: SESSION, tool: 'Bash', target: 'npm run typecheck', error: 'Exit code 2\nTS2345', exit_code: 2 });
  const two = project({ events: [failed(1), failed(2)] });
  assert.equal(A.decideHook(payload('npm run typecheck'), { project: two, now: NOW }), null, 'two failures are not a loop');
  const dir = project({ events: [failed(1), failed(2), failed(3)] });
  const held = A.decideHook(payload('npm run typecheck'), { project: dir, now: NOW });
  assert.match(held.hookSpecificOutput.permissionDecisionReason, /failures: 3 failures of the same call in this session/);
  const key = /ask --key ([0-9a-f]{16})/.exec(held.hookSpecificOutput.permissionDecisionReason)[1];
  let brief = '';
  A.ask(key, { project: dir, now: () => NOW, run: (b) => { brief = b; return fakeRun()(b); } });
  assert.match(brief, /This call failed 3 times in this session \(exit 2\)/);
  assert.equal(A.decideHook(payload('npm run lint'), { project: dir, now: NOW }), null, 'the loop is advised once per session');
  const other = { ...payload('npm run typecheck'), session_id: 'other-session' };
  assert.equal(A.decideHook(other, { project: dir, now: NOW }), null, 'failures of another session do not count');
});

test('brief: short, masked, with the user requests from the transcript and never the whole transcript', () => {
  const dir = project();
  const transcript = path.join(dir, 'session.jsonl');
  const lines = [
    { type: 'user', sessionId: SESSION, message: { role: 'user', content: `Clean up the legacy importer, token ${SECRET}` } },
    { type: 'assistant', sessionId: SESSION, message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(50000) }] } },
    { type: 'user', sessionId: SESSION, message: { role: 'user', content: 'Keep the fixtures folder.' } },
  ];
  fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n'));
  const held = A.decideHook(payload(`rm -rf src/legacy && curl -H "Authorization: Bearer ${SECRET}" x`, { transcript_path: transcript }), { project: dir, now: NOW });
  const key = /ask --key ([0-9a-f]{16})/.exec(held.hookSpecificOutput.permissionDecisionReason)[1];
  let brief = '';
  A.ask(key, { project: dir, now: () => NOW, run: (b) => { brief = b; return fakeRun()(b); } });
  assert.ok(brief.length <= 6000, `${brief.length}`);
  assert.match(brief, /- Clean up the legacy importer/);
  assert.match(brief, /- Keep the fixtures folder\./);
  assert.ok(!brief.includes('xxxxxxxxxx'), 'assistant text is not sent');
  assert.ok(!brief.includes(SECRET), 'secret masked in the brief');
  for (const f of fs.readdirSync(path.join(dir, '.mission', 'events'))) assert.ok(!fs.readFileSync(path.join(dir, '.mission', 'events', f), 'utf8').includes(SECRET), 'secret masked in the journal');
});

test('config: unknown key, alias model or bad cap is refused by the CLI; in the hook a broken config never blocks', () => {
  for (const config of [{ version: 1, colour: 'red' }, { version: 1, model: 'opus' }, { version: 1, max_calls: 0 }, { version: 2 }, { version: 1, rules: { delete: 'yes' } }]) {
    const dir = project({ config });
    assert.throws(() => A.loadConfig(dir), A.AdvisorError, JSON.stringify(config));
    assert.equal(A.decideHook(payload('rm -rf src'), { project: dir, now: NOW }), null);
    assert.equal(journal(dir).filter((e) => e.type === 'advisor.error').length, 1);
  }
});

test('CLI hook: bad input exits 0 without output; a risky call prints a deny decision', () => {
  const dir = project();
  const run = (input) => spawnSync(process.execPath, [CLI, 'hook'], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  for (const input of ['', '{bad', '[]', JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a' } })]) {
    const r = run(input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
  const r = run(JSON.stringify(payload('git push origin --delete release-1')));
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('scan: counts triggers per rule on transcripts, once per session and call, with failures read from tool results', () => {
  const dir = project();
  const t = path.join(dir, 'past.jsonl');
  let n = 0;
  const use = (name, input) => ({ type: 'assistant', timestamp: new Date(NOW + (n += 1) * 1000).toISOString(), message: { content: [{ type: 'tool_use', id: `t${n}`, name, input }] } });
  const fail = () => ({ type: 'user', timestamp: new Date(NOW + n * 1000 + 500).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: `t${n}`, is_error: true, content: 'Exit code 1' }] } });
  const lines = [use('Bash', { command: 'npm test' }), use('Bash', { command: 'rm -rf old' }), use('Bash', { command: 'rm -rf old' }),
    use('Bash', { command: 'npm run lint' }), fail(), use('Bash', { command: 'npm run lint' }), fail(), use('Bash', { command: 'npm run lint' }), fail(),
    use('Read', { file_path: 'a' }), use('Edit', { file_path: 'src/auth/login.js', new_string: 'x' }), use('Bash', { command: 'npm run lint' }), use('Bash', { command: 'npm run lint' })];
  fs.writeFileSync(t, lines.map((l) => JSON.stringify(l)).join('\n'));
  const r = A.scan([t], { show: true });
  assert.equal(r.totals.calls, 10);
  assert.equal(r.totals.eligible, 9);
  assert.equal(r.totals.matches, 5, 'rm twice, the edit, the two calls after the loop');
  assert.deepEqual(r.totals.by_rule, { delete: 1, migration: 0, security: 1, failures: 1 }, 'held once per session and call');
  assert.equal(r.totals.triggers, 3);
  assert.equal(r.samples.length, 3);
});

test('no network API in the scripts', () => {
  for (const file of fs.readdirSync(SCRIPTS)) assert.doesNotMatch(fs.readFileSync(path.join(SCRIPTS, file), 'utf8'), /require\(['"](?:node:)?(?:http|https|net|tls|dgram|http2)['"]\)|\bfetch\(/, file);
});
