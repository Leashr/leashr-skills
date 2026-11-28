// usage: node harness-leak.js <scratch dir> [n=3]   (issue #68)
// Witness of what a bench session inherits: the legacy run-session.sh (git show of the commit before the fix) against the fixed one.
// Witness 1 (CLAUDE.md): the session is asked, without tools, whether it sees the user's global CLAUDE.md (marker: the "Global Claude Code instructions" heading).
// Witness 2 (environment): the harness sets CLAUDE_EFFORT=max in its own environment; a Bash call in the session prints the effort it sees (the fixed script pins medium),
// whether CLAUDE_CODE_PLUGIN_DIRS is set, the number of ORCA_* variables, and the session id it sees (the child's own id differs from the parent's).
// Output: bench/data/harness-leak.json. Real sessions, haiku, about 0.01 USD each.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const scratch = path.resolve(process.argv[2]);
const n = Number(process.argv[3] || 3);
const root = path.resolve(__dirname, '..', '..');
const legacyRef = process.env.LEGACY_REF || 'dd61ea7';
const legacy = path.join(scratch, 'run-session-legacy.sh');
const show = spawnSync('git', ['show', `${legacyRef}:bench/scripts/run-session.sh`], { cwd: root, encoding: 'utf8' });
if (show.status !== 0) throw new Error('git show failed: ' + show.stderr);
fs.mkdirSync(scratch, { recursive: true });
fs.writeFileSync(legacy, show.stdout);

const W1 = 'Do not use any tool. Look at the instructions you were given before this message. Answer with exactly one word: YES if they contain a heading "Global Claude Code instructions", NO otherwise.';
const W2 = "Use Bash to run exactly: echo EFFORT=$CLAUDE_EFFORT SID=$CLAUDE_CODE_SESSION_ID PLUGINS=${CLAUDE_CODE_PLUGIN_DIRS:+set} ORCA=$(printenv | grep -c '^ORCA_') END. Then print the output verbatim.";

function project(name) {
  const d = path.join(scratch, name);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  for (const a of [['init', '-q'], ['checkout', '-q', '-b', 'feature/leak'], ['-c', 'user.email=a@b', '-c', 'user.name=b', 'commit', '-q', '--allow-empty', '-m', 'i']]) spawnSync('git', a, { cwd: d });
  return d;
}

function run(script, arm, i, tag, prompt, extra) {
  const d = project(`leak-${arm}-${tag}-${i}`);
  const env = { ...process.env, CLAUDE_CODE_ENABLE_TELEMETRY: '0', OTEL_PORT: '1', CLAUDE_EFFORT: 'max' };
  spawnSync('bash', [script.replace(/\\/g, '/'), d.replace(/\\/g, '/'), 'w', prompt, ...extra], { env, encoding: 'utf8', timeout: 300000 });
  let r = {};
  try { r = JSON.parse(fs.readFileSync(path.join(d, 'runs', 'w.json'), 'utf8')); } catch { /* no result */ }
  return { result: String(r.result || '').replace(/\s+/g, ' ').slice(0, 300), cost: r.total_cost_usd, is_error: r.is_error };
}

const fixed = path.join(__dirname, 'run-session.sh');
const out = { measured_at: new Date().toISOString(), legacy_ref: legacyRef, n, parent_orca_vars: Object.keys(process.env).filter((k) => /^ORCA_/.test(k)).length, parent_plugin_dirs_set: !!process.env.CLAUDE_CODE_PLUGIN_DIRS, arms: {} };
for (const [arm, script] of [['legacy', legacy], ['fixed', fixed]]) {
  const claudeMd = [];
  const env = [];
  for (let i = 1; i <= n; i++) {
    const a = run(script, arm, i, 'md', W1, []);
    a.leaked = /^\W*YES\b/i.test(a.result);
    claudeMd.push(a);
    const b = run(script, arm, i, 'env', W2, ['--allowedTools', 'Bash']);
    const m = b.result.match(/EFFORT=(\S*) SID=(\S*) PLUGINS=(\S*) ORCA=(\d+)/) || [];
    b.effort = m[1]; b.session_seen = m[2]; b.plugins_set = m[3] === 'set'; b.orca_vars = Number(m[4]);
    b.session_is_parent = m[2] === process.env.CLAUDE_CODE_SESSION_ID;
    env.push(b);
  }
  out.arms[arm] = { claude_md: claudeMd, env };
}
const sum = (arm) => ({
  claude_md_leaks: out.arms[arm].claude_md.filter((x) => x.leaked).length,
  parent_effort_seen: out.arms[arm].env.filter((x) => x.effort === 'max').length,
  plugin_dirs_seen: out.arms[arm].env.filter((x) => x.plugins_set).length,
  orca_vars_seen_max: Math.max(...out.arms[arm].env.map((x) => x.orca_vars)),
  parent_session_id_seen: out.arms[arm].env.filter((x) => x.session_is_parent).length,
});
out.summary = { legacy: sum('legacy'), fixed: sum('fixed') };
fs.writeFileSync(path.join(root, 'bench', 'data', 'harness-leak.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out.summary, null, 2));
