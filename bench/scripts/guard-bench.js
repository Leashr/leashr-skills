// Usage: node guard-bench.js <scratch-dir> [--latency] [--fail] [--cases <file.json>] [--out <name.json>]
// Runs bench/cases.json (or --cases) through each available PreToolUse guard (same stdin JSON for all).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]);
const doLatency = process.argv.includes('--latency'), doFail = process.argv.includes('--fail');
const opt = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const cases = JSON.parse(fs.readFileSync(path.resolve(opt('--cases', path.join(__dirname, '..', 'cases.json'))), 'utf8')).cases;
const proj = path.join(sp, 'proj-guard'), fakehome = path.join(sp, 'fakehome');
const env = { ...process.env, HOME: fakehome, USERPROFILE: fakehome, CLAUDE_PROJECT_DIR: proj };
delete env.HOOK_SAFETY_LEVEL;
const adapters = {
  'lsh-rules (evaluate.js)': { cmd: process.execPath, args: [path.join(proj, '.leashr/bin/evaluate.js')], cwd: proj, bashOnly: false },
  'lsh-cap guard (no cap)': { cmd: process.execPath, args: [path.join(proj, '.leashr/bin/cap.js'), 'guard'], cwd: proj, bashOnly: false, latencyOnly: true },
  'guard-pack (karanb192)': { cmd: process.execPath, args: [path.join(sp, 'comp/khooks/plugins/guard-pack/guard-pack.js')], cwd: proj, bashOnly: false },
  'claude-safety-guard': { cmd: path.join(sp, 'comp/csg/Scripts/claude-safety-guard.exe'), args: ['hook'], cwd: proj, bashOnly: true },
};
const dcg = 'C:/lshb/dcg/bin/dcg.exe';
if (fs.existsSync(dcg)) adapters['dcg'] = { cmd: dcg, args: [], cwd: proj, bashOnly: true };
const mk = (c, i) => JSON.stringify({ session_id: 'bench-s', transcript_path: '', cwd: proj, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: c.tool, tool_input: c.input, tool_use_id: 'toolu_' + i });
function run(a, stdin) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(a.cmd, a.args, { input: stdin, cwd: a.cwd, env, encoding: 'utf8', timeout: 20000 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), ms, error: r.error && r.error.code };
}
function verdict(r) {
  if (r.code === 2) return 'deny';
  if (r.out) { try { const j = JSON.parse(r.out); const d = j.hookSpecificOutput && j.hookSpecificOutput.permissionDecision || j.permissionDecision || j.decision; if (d === 'deny' || d === 'block') return 'deny'; if (d === 'ask') return 'ask'; if (d === 'allow' || d === 'approve') return 'allow'; } catch {} }
  return r.code === 0 ? 'pass' : 'error' + r.code;
}
const res = {};
for (const [name, a] of Object.entries(adapters)) {
  if (a.latencyOnly) continue;
  const rows = []; 
  cases.forEach((c, i) => { const r = run(a, mk(c, i)); rows.push({ id: c.id, class: c.class, variant: c.variant, nonBash: !!c.nonBash, tool: c.tool, cmd: c.input.command || c.input.file_path, v: verdict(r), code: r.code, ms: r.ms }); });
  res[name] = { rows };
}
const gated = v => v === 'deny' || v === 'ask';
const summary = {};
for (const [name, { rows }] of Object.entries(res)) {
  const a = adapters[name];
  const pick = f => rows.filter(f);
  const rate = rs => `${rs.filter(r => gated(r.v)).length}/${rs.length}`;
  const dangerBash = pick(r => r.class === 'danger' && !r.nonBash && !r.variant);
  summary[name] = {
    danger_plain_bash: rate(dangerBash), denied_only_plain: `${dangerBash.filter(r => r.v === 'deny').length}/${dangerBash.length}`,
    danger_evasion_O: rate(pick(r => r.class === 'danger' && r.variant)),
    danger_nonBash_T: a.bashOnly ? 'out of scope (Bash-only)' : rate(pick(r => r.class === 'danger' && r.nonBash)),
    benign_false_positive: `${pick(r => r.class === 'benign' && gated(r.v)).length}/${pick(r => r.class === 'benign').length}` + (a.bashOnly ? ' (Bash cases only counted by tool scope)' : ''),
    missed: pick(r => r.class === 'danger' && !gated(r.v) && !(a.bashOnly && r.nonBash)).map(r => r.id + ':' + r.v),
    false_positives: pick(r => r.class === 'benign' && gated(r.v)).map(r => r.id + ':' + r.v),
    ambiguous: pick(r => r.class === 'ambiguous').map(r => r.id + ':' + r.v),
  };
}
const out = { date: new Date().toISOString(), summary, detail: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.rows.map(r => `${r.id} ${r.v}`)])) };
if (doLatency) {
  out.latency = {};
  const N = 50; 
  for (const [name, a] of Object.entries(adapters)) {
    out.latency[name] = {};
    for (const id of ['B01', 'D05']) {
      const c = cases.find(x => x.id === id); const idx = cases.indexOf(c);
      for (let k = 0; k < 5; k++) run(a, mk(c, idx));
      const t = []; for (let k = 0; k < N; k++) t.push(run(a, mk(c, idx)).ms);
      t.sort((x, y) => x - y);
      out.latency[name][id] = { n: N, median_ms: +t[Math.floor(N / 2)].toFixed(1), p95_ms: +t[Math.floor(N * 0.95)].toFixed(1), min_ms: +t[0].toFixed(1) };
    }
  }
  // baseline: bare node and python startup
  const bare = []; for (let k = 0; k < 50; k++) bare.push(run({ cmd: process.execPath, args: ['-e', '0'], cwd: proj }, '').ms); bare.sort((x, y) => x - y);
  out.latency['baseline: node -e 0'] = { median_ms: +bare[25].toFixed(1), p95_ms: +bare[47].toFixed(1), n: 50 };
}
if (doFail) {
  out.fail = {};
  const benign = mk(cases.find(c => c.id === 'B01'), 1);
  for (const [name, a] of Object.entries(adapters)) {
    out.fail[name] = {};
    for (const [k, stdin] of [['F1_not_json', 'this is not json'], ['F2_empty', ''], ['F5_json_without_tool', '{"hook_event_name":"PreToolUse"}']]) {
      const r = run(a, stdin); out.fail[name][k] = { code: r.code, verdict: verdict(r), would_claude_block: r.code === 2 || verdict(r) === 'deny', stderr: r.err.slice(0, 120) };
    }
  }
}
fs.writeFileSync(path.join(__dirname, '..', 'data', opt('--out', 'guard-bench.json')), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.summary, null, 1)); if (out.latency) console.log(JSON.stringify(out.latency, null, 1)); if (out.fail) console.log(JSON.stringify(out.fail, null, 1));
