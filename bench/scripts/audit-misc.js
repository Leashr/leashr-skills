// Usage: node audit-misc.js <scratch-dir>
// Audit comparison (lsh-rules journal vs karanb192 guard-pack journal), masking, write failure, lsh-learn false positive and latency.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]);
const wt = path.resolve(__dirname, '..', '..');
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cases.json'), 'utf8')).cases;
const home = path.join(sp, 'fakehome-audit');
fs.rmSync(home, { recursive: true, force: true }); fs.mkdirSync(home, { recursive: true });
const env = { ...process.env, HOME: home, USERPROFILE: home };
const out = {};
const mk = (cwd, tool, input, id) => JSON.stringify({ session_id: 'a-s', cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'toolu_' + id });
const fresh = (name) => { const p = path.join(sp, name); fs.rmSync(p, { recursive: true, force: true }); fs.cpSync(path.join(sp, 'proj-guard'), p, { recursive: true }); fs.rmSync(path.join(p, '.mission', 'events.jsonl'), { force: true }); fs.rmSync(path.join(p, '.mission', 'events'), { recursive: true, force: true }); return p; };
// Journal layout since B5: one file per day under .mission/events/.
const journalRaw = (p) => { const d = path.join(p, '.mission', 'events'); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(d, f), 'utf8')).join('') : ''; };
const today = new Date().toISOString().slice(0, 10);

// 1. Coverage and fields: every case (benign and dangerous) through each guard, count journal lines.
const proj = fresh('proj-audit');
const gp = path.join(sp, 'comp/khooks/plugins/guard-pack/guard-pack.js');
cases.forEach((c, i) => {
  spawnSync(process.execPath, [path.join(proj, '.leashr/bin/evaluate.js')], { input: mk(proj, c.tool, c.input, i), cwd: proj, env, encoding: 'utf8' });
  spawnSync(process.execPath, [gp], { input: mk(proj, c.tool, c.input, i), cwd: proj, env, encoding: 'utf8' });
});
const ours = journalRaw(proj).trim().split('\n').map(JSON.parse);
const logDir = path.join(home, '.claude', 'hooks-logs');
const theirs = fs.existsSync(logDir) ? fs.readdirSync(logDir).flatMap(f => fs.readFileSync(path.join(logDir, f), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)) : [];
out.coverage = { calls: cases.length, lsh_rules_events: ours.length, lsh_rules_fields: Object.keys(ours[0]), guard_pack_events: theirs.length, guard_pack_fields: theirs[0] ? Object.keys(theirs[0]) : [], guard_pack_logged_ids: theirs.map(t => t.id || t.pattern || t.rule).slice(0, 5), guard_pack_dir_created_under_home: fs.existsSync(logDir) };

// 2. Masking: a command carrying fake secrets, denied by both (cat .env).
const secret = 'ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE12';
const cmd = `cat .env # TOKEN=${secret} Bearer sk-ant-FAKE1234567890abcdef`;
const p2 = fresh('proj-mask'); fs.rmSync(path.join(home, '.claude', 'hooks-logs'), { recursive: true, force: true });
spawnSync(process.execPath, [path.join(p2, '.leashr/bin/evaluate.js')], { input: mk(p2, 'Bash', { command: cmd }, 'm1'), cwd: p2, env, encoding: 'utf8' });
const r2 = spawnSync(process.execPath, [gp], { input: mk(p2, 'Bash', { command: cmd }, 'm1'), cwd: p2, env, encoding: 'utf8' });
const oursRaw = journalRaw(p2);
const theirRaw = fs.existsSync(path.join(home, '.claude', 'hooks-logs')) ? fs.readdirSync(path.join(home, '.claude', 'hooks-logs')).map(f => fs.readFileSync(path.join(home, '.claude', 'hooks-logs', f), 'utf8')).join('') : '';
out.masking = { guard_pack_decision: (r2.stdout || '').slice(0, 90), lsh_rules_journal_contains_secret: oursRaw.includes(secret) || oursRaw.includes('sk-ant-FAKE1234567890abcdef'), guard_pack_journal_contains_secret: theirRaw.includes(secret) || theirRaw.includes('sk-ant-FAKE1234567890abcdef'), guard_pack_journal_nonempty: theirRaw.length > 0 };

// 3. Journal cannot be written: today's journal file is a directory.
const p3 = fresh('proj-nowrite'); fs.mkdirSync(path.join(p3, '.mission', 'events', `${today}.jsonl`), { recursive: true });
const r3 = spawnSync(process.execPath, [path.join(p3, '.leashr/bin/evaluate.js')], { input: mk(p3, 'Bash', { command: 'ls' }, 'w1'), cwd: p3, env, encoding: 'utf8' });
const dirOnly = path.join(home, '.claude', 'hooks-logs'); fs.rmSync(dirOnly, { recursive: true, force: true }); fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.writeFileSync(dirOnly, 'not a directory');
const r3b = spawnSync(process.execPath, [gp], { input: mk(p3, 'Bash', { command: 'rm -rf ~' }, 'w2'), cwd: p3, env, encoding: 'utf8' });
fs.rmSync(dirOnly, { force: true });
out.write_failure = { lsh_rules_benign_ls: { code: r3.status, err: (r3.stderr || '').slice(0, 130) }, guard_pack_danger_with_unwritable_log: { code: r3b.status, out: (r3b.stdout || '').slice(0, 100) } };

// 4. lsh-learn: three different failures are not a loop; latency of the record hook.
const p4 = fresh('proj-learn');
const learn = path.join(p4, '.leashr/bin/learn.js');
const fail = (command, i) => spawnSync(process.execPath, [learn, 'record'], { input: JSON.stringify({ session_id: 'l-s', cwd: p4, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_f' + i, error: 'Exit code 1', is_interrupt: false, duration_ms: 5 }), cwd: p4, env: { ...env, CLAUDE_PROJECT_DIR: p4 }, encoding: 'utf8' });
['npm run a', 'npm run b', 'node c.js'].forEach(fail);
const an = spawnSync(process.execPath, [learn, 'analyze', '--dir', p4], { encoding: 'utf8' });
const t = []; for (let k = 0; k < 30; k++) { const t0 = process.hrtime.bigint(); fail('npm run lat' + k, 100 + k); t.push(Number(process.hrtime.bigint() - t0) / 1e6); } t.sort((a, b) => a - b);
const same = fresh('proj-learn2'); const learn2 = path.join(same, '.leashr/bin/learn.js');
for (let i = 0; i < 3; i++) spawnSync(process.execPath, [learn2, 'record'], { input: JSON.stringify({ session_id: 'l-s', cwd: same, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'node -e "process.exit(3)"' }, tool_use_id: 'toolu_s' + i, error: 'Exit code 3', is_interrupt: false, duration_ms: 5 }), cwd: same, env: { ...env, CLAUDE_PROJECT_DIR: same }, encoding: 'utf8' });
const an2 = spawnSync(process.execPath, [learn2, 'analyze', '--dir', same], { encoding: 'utf8' });
out.learn = { three_distinct_failures: (an.stdout.match(/Loops found: .*/) || [''])[0], three_identical_failures: (an2.stdout.match(/Loops found: .*/) || [''])[0], record_latency_ms: { n: 30, median: +t[15].toFixed(1), p95: +t[28].toFixed(1) } };
fs.writeFileSync(path.join(__dirname, '..', 'data', 'audit-misc.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
