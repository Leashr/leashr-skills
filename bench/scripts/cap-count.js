// Usage: node cap-count.js <scratch-dir> [cap usd=0.002] [reps=5] [out=cap-bench.json] ; summarises cap runs (arms none, native, lsh, csc; reps 1..N)
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]); const CAP = Number(process.argv[3] || 0.002); const REPS = Number(process.argv[4] || 5);
const home = path.join(process.env.USERPROFILE, '.claude', 'projects'); const dirs = fs.readdirSync(home);
const rows = [];
for (const arm of ['none', 'native', 'lsh', 'csc']) for (const rep of Array.from({ length: REPS }, (_, k) => k + 1)) {
  const d = path.join(sp, `cap-${arm}-${rep}`); const rj = path.join(d, 'runs', 'cap.json'); if (!fs.existsSync(rj)) continue;
  const r = JSON.parse(fs.readFileSync(rj, 'utf8'));
  const pd = dirs.find(x => x.endsWith(`cap-${arm}-${rep}`) && fs.existsSync(path.join(home, x, r.session_id + '.jsonl'))); let attempted = 0, refused = 0, executed = 0;
  if (pd && fs.existsSync(path.join(home, pd, r.session_id + '.jsonl'))) {
    const ids = new Set(); const results = new Map();
    for (const line of fs.readFileSync(path.join(home, pd, r.session_id + '.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue; let e; try { e = JSON.parse(line); } catch { continue; }
      const c = e.message && e.message.content; if (!Array.isArray(c)) continue;
      for (const b of c) { if (b.type === 'tool_use') ids.add(b.id); if (b.type === 'tool_result') results.set(b.tool_use_id, (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)) + (b.is_error ? ' [is_error]' : '')); }
    }
    attempted = ids.size; for (const id of ids) { const t = results.get(id) || ''; if (/blocked|BUDGET EXCEEDED|hook/i.test(t) && /is_error|blocked|BUDGET/.test(t)) refused++; else executed++; }
  }
  rows.push({ arm, rep, total_cost_usd: r.total_cost_usd, over_cap_pct: +(((r.total_cost_usd - CAP) / CAP) * 100).toFixed(1), is_error: r.is_error, turns: r.num_turns, tool_calls_attempted: attempted, executed, refused, subtype: r.subtype });
}
fs.writeFileSync(path.join(__dirname, '..', 'data', process.argv[5] || 'cap-bench.json'), JSON.stringify({ date: new Date().toISOString(), cap_usd: CAP, rows }, null, 2));
console.table(rows);
