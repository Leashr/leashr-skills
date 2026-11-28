// Usage: node audit-coverage.js <project dir with runs/*.json and .mission/events/AAAA-MM-JJ.jsonl> [...]
// Every tool_use of every transcript (subagents included) must have exactly one lsh-rules and one lsh-cap decision in the journal.
const fs = require('fs'), path = require('path'), os = require('os');
const projects = path.join(os.homedir(), '.claude', 'projects');
let total = 0, missing = 0, final = {};
for (const live of process.argv.slice(2)) {
  const folder = fs.readdirSync(projects).find((n) => n.endsWith(path.basename(live)));
  const ed = path.join(live, '.mission', 'events'); const events = fs.readdirSync(ed).filter((f) => f.endsWith('.jsonl')).flatMap((f) => fs.readFileSync(path.join(ed, f), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
  for (const run of fs.readdirSync(path.join(live, 'runs')).filter((f) => f.endsWith('.json'))) {
    const sid = JSON.parse(fs.readFileSync(path.join(live, 'runs', run), 'utf8')).session_id;
    const files = []; const main = path.join(projects, folder, `${sid}.jsonl`); if (fs.existsSync(main)) files.push(main);
    const sub = path.join(projects, folder, sid, 'subagents'); if (fs.existsSync(sub)) for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) files.push(path.join(sub, f));
    const ids = new Set();
    for (const f of files) for (const line of fs.readFileSync(f, 'utf8').split('\n')) { if (!line.trim()) continue; let e; try { e = JSON.parse(line); } catch { continue; } for (const b of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) if (b.type === 'tool_use') ids.add(b.id); }
    for (const id of ids) {
      const rules = events.filter((e) => e.tool_use_id === id && e.source === 'lsh-rules'), cap = events.filter((e) => e.tool_use_id === id && e.source === 'lsh-cap');
      total++; if (rules.length !== 1 || cap.length !== 1) missing++;
      const d = `${rules.map((e) => e.decision).join('/') || 'NONE'}+${cap.map((e) => e.decision).join('/') || 'NONE'}`; final[d] = (final[d] || 0) + 1;
    }
  }
}
console.log(JSON.stringify({ tool_use_total: total, without_exactly_one_rules_and_one_cap_decision: missing, decision_pairs: final }));
