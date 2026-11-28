// Usage: node scale-bench.js <scratch-dir> [sizes comma list] [runs] [--legacy]
// Latency of the Leashr readers when the journal holds N historical events (synthetic events, real shapes).
// Default layout (after B5): N events spread over past days (1000 per day file in .mission/events/) plus 500 events today.
// --legacy: the layout before B5, everything in one .mission/events.jsonl, all within the last minutes of today.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const LEGACY = process.argv.includes('--legacy');
const positional = process.argv.filter((a) => !a.startsWith('--'));
const sp = path.resolve(positional[2]);
const sizes = (positional[3] || '1000,10000,100000').split(',').map(Number);
const runs = Number(positional[4] || 20);
const TODAY_EVENTS = 500;
const PER_DAY = 1000;
const wt = path.resolve(__dirname, '..', '..');
const src = path.join(sp, 'proj-guard', '.leashr', 'bin');
const { localDay } = require(path.join(wt, 'skills', 'lsh-cap', 'scripts', 'events.js'));
function setup(n) {
  const dir = path.join(sp, 'scale-' + n);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.leashr', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.leashr', 'state'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.mission'), { recursive: true });
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dir, '.leashr', 'bin', f));
  fs.copyFileSync(path.join(sp, 'proj-guard', '.leashr', 'rules.json'), path.join(dir, '.leashr', 'rules.json'));
  fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), JSON.stringify({ version: 1, mission_usd: 100000, day_usd: 100000, stale_seconds: 300 }));
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'alpha', slug: 'alpha', started_at: new Date().toISOString() }));
  const now = Date.now(); const lines = []; const byDay = new Map();
  const total = LEGACY ? n : n + TODAY_EVENTS;
  for (let i = 0; i < total; i++) {
    const historical = !LEGACY && i < n;
    const ts = new Date(historical ? now - (Math.floor((n - i) / PER_DAY) + 1) * 86400000 - (i % PER_DAY) * 1000 : now - (total - i) * 5).toISOString();
    const session = 'sess-' + (i % 200); const r = i % 10;
    let ev;
    if (r < 6) ev = { ts, mission: 'alpha', slug: 'alpha', type: 'cost.request', model: 'claude-haiku-5-5', effort: null, tier: null, tokens_in: 100, tokens_out: 20, cost_usd_est: 0.000123, source: 'otel', tokens_cache_read: 0, tokens_cache_write: 0, agent: 'main', agent_id: null, session, request_id: 'req_' + i };
    else if (r < 8) ev = { ts, mission: 'alpha', type: 'guard.deferred', source: 'lsh-rules', hook: 'PreToolUse', session, tool_use_id: 'toolu_' + i, tool: 'Bash', target: 'git status', rule: null, decision: 'defer', decided_by: 'default', reason: 'no rule matched' };
    else if (r < 9) ev = { ts, mission: 'alpha', type: 'cap.deferred', source: 'lsh-cap', hook: 'PreToolUse', session, tool_use_id: 'toolu_' + i, tool: 'Bash', rule: 'under_cap', decision: 'defer', cost_usd_est: null };
    else ev = { ts, mission: 'alpha', type: 'cost.metric', source: 'otel', metric: 'cost', tokens: null, session, cost_usd_est: 0.000123 };
    const line = JSON.stringify(ev);
    lines.push(line);
    if (!LEGACY) {
      const day = localDay(ts);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(line);
    }
  }
  if (LEGACY) fs.writeFileSync(path.join(dir, '.mission', 'events.jsonl'), lines.join('\n') + '\n');
  else {
    fs.mkdirSync(path.join(dir, '.mission', 'events'), { recursive: true });
    for (const [day, dayLines] of byDay) fs.writeFileSync(path.join(dir, '.mission', 'events', day + '.jsonl'), dayLines.join('\n') + '\n');
  }
  return dir;
}
function journalBytes(dir) {
  if (LEGACY) return fs.statSync(path.join(dir, '.mission', 'events.jsonl')).size;
  const d = path.join(dir, '.mission', 'events');
  return fs.readdirSync(d).reduce((sum, name) => sum + fs.statSync(path.join(d, name)).size, 0);
}
function stats(t) { t.sort((a, b) => a - b); return { n: t.length, median_ms: +t[Math.floor(t.length / 2)].toFixed(1), p95_ms: +t[Math.min(t.length - 1, Math.floor(t.length * 0.95))].toFixed(1), min_ms: +t[0].toFixed(1) }; }
const out = { date: new Date().toISOString(), layout: LEGACY ? 'legacy single file' : 'daily files', runs, results: {} };
for (const n of sizes) {
  const dir = setup(n); const size = journalBytes(dir);
  const hook = JSON.stringify({ session_id: 'sess-1', cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, tool_use_id: 'toolu_x' });
  const bench = (label, cmd, args, input, r = runs) => {
    const t = []; let last; let first = null;
    for (let k = 0; k < r; k++) {
      fs.writeFileSync(path.join(dir, '.leashr', 'state', 'collector.json'), JSON.stringify({ updated_at: Date.now(), pid: 1 }));
      const t0 = process.hrtime.bigint();
      last = spawnSync(cmd, args, { input, cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (k === 0) first = ms;
      t.push(ms);
    }
    out.results[n] = out.results[n] || { file_mb: +(size / 1048576).toFixed(2) };
    out.results[n][label] = { ...stats(t), first_run_ms: +first.toFixed(1), exit: last.status, tail: (last.stderr || last.stdout || '').trim().slice(0, 100) };
  };
  bench('cap.js guard (both caps set)', process.execPath, [path.join(dir, '.leashr/bin/cap.js'), 'guard'], hook);
  bench('evaluate.js (rules, no journal read)', process.execPath, [path.join(dir, '.leashr/bin/evaluate.js')], hook);
  bench('audit.js --summary', process.execPath, [path.join(dir, '.leashr/bin/audit.js'), '--dir', dir, '--summary'], '', Math.min(runs, n >= 100000 ? 5 : runs));
  bench('audit.js --since 1h (listing, period)', process.execPath, [path.join(dir, '.leashr/bin/audit.js'), '--dir', dir, '--since', '1h'], '', Math.min(runs, n >= 100000 ? 5 : runs));
  bench('lsh-cost report.js', process.execPath, [path.join(wt, 'skills/lsh-cost/scripts/report.js'), '--dir', dir], '', Math.min(runs, n >= 100000 ? 5 : runs));
  console.error('done', n, JSON.stringify(out.results[n]));
}
fs.writeFileSync(path.join(__dirname, '..', 'data', LEGACY ? 'scale-bench-legacy-layout.json' : 'scale-bench-daily.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
