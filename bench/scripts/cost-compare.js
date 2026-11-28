// Usage: node cost-compare.js <scratch-dir> <runName=sessionId,...>
// Compares total_cost_usd (reference) with lsh-cost, ccusage and claude-session-cost (replay, Windows shim) per session.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]);
const runs = process.argv[3].split(',').map(s => s.split('='));
const wt = path.resolve(__dirname, '..', '..');
const live = path.join(sp, 'live');
const home = path.join(process.env.USERPROFILE || process.env.HOME, '.claude', 'projects');
const projDir = fs.readdirSync(home).find(d => d.endsWith('lshb-s-live'));
if (!projDir) { console.error('no directory ending in lshb-s-live under ' + home); process.exit(1); }
const ccu = JSON.parse(fs.readFileSync(path.join(sp, 'ccusage-session.json'), 'utf8')).session;
const rows = [];
for (const [name, sid] of runs) {
  const ref = JSON.parse(fs.readFileSync(path.join(live, 'runs', name + '.json'), 'utf8')).total_cost_usd;
  const r = spawnSync(process.execPath, [path.join(wt, 'skills/lsh-cost/scripts/report.js'), '--dir', live, '--session', sid, '--json'], { encoding: 'utf8' });
  let lsh = null; try { const j = JSON.parse(r.stdout); lsh = j.groups.model.reduce((a, g) => a + g.cost_nano, 0) / 1e9; } catch (e) { lsh = 'parse:' + (r.stdout || r.stderr).slice(0, 80); }
  const c = ccu.find(x => x.period === sid); const ccusage = c ? c.totalCost : null;
  // claude-session-cost replay
  const costDir = path.join(sp, 'csc-replay-' + name); fs.rmSync(costDir, { recursive: true, force: true }); fs.mkdirSync(costDir, { recursive: true });
  const files = [path.join(home, projDir, sid + '.jsonl')];
  const subdir = path.join(home, projDir, sid, 'subagents'); if (fs.existsSync(subdir)) for (const f of fs.readdirSync(subdir)) if (f.endsWith('.jsonl')) files.push(path.join(subdir, f));
  for (const f of files) spawnSync('python', [path.join(sp, 'comp/csc/scripts/cost-track.py')], { input: JSON.stringify({ session_id: sid, tool_name: 'Bash', transcript_path: f }), env: { ...process.env, COST_DIR: costDir, PYTHONPATH: path.join(sp, 'pyshim') }, encoding: 'utf8' });
  let csc = null; try { csc = JSON.parse(fs.readFileSync(path.join(costDir, `claude-cost-${sid}.json`), 'utf8')).total_estimated_usd; } catch {}
  rows.push({ run: name, session: sid, total_cost_usd: ref, lsh_cost: lsh, ccusage, claude_session_cost_replay: csc, transcripts_fed: files.length });
}
const gap = (x, ref) => (typeof x === 'number' ? { abs: +(x - ref).toExponential(3), rel_pct: +(((x - ref) / ref) * 100).toFixed(4) } : null);
const out = rows.map(r => ({ ...r, gap_lsh: gap(r.lsh_cost, r.total_cost_usd), gap_ccusage: gap(r.ccusage, r.total_cost_usd), gap_csc: gap(r.claude_session_cost_replay, r.total_cost_usd) }));
fs.writeFileSync(path.join(__dirname, '..', 'data', 'cost-compare.json'), JSON.stringify({ date: new Date().toISOString(), rows: out }, null, 2));
console.log(JSON.stringify(out, null, 1));
