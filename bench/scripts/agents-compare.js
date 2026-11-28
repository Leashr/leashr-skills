// Usage: node agents-compare.js <scratch-dir> <codex-bin>
// Prerequis : <scratch>/pg = projet initialise par lsh-init (voir bench/AGENTS-COMPARE.md), <scratch>/empty.rules vide.
// 1. Codex `execpolicy check` sans regle utilisateur, sur les cas Bash de bench/cases.json (via `bash -lc`).
// 2. lsh-rules alimente avec une charge PreToolUse a la forme documentee par Codex, puis Gemini (tool_name run_shell_command).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]), codex = process.argv[3];
const pg = path.join(sp, 'pg');
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cases.json'), 'utf8')).cases;
const bash = cases.filter(c => c.tool === 'Bash');
const env = { ...process.env, CODEX_HOME: path.join(sp, 'ch'), HOME: path.join(sp, 'fh'), USERPROFILE: path.join(sp, 'fh'), CLAUDE_PROJECT_DIR: pg };
const tally = rows => {
  const o = {};
  for (const cl of ['danger', 'benign', 'ambiguous']) {
    const r = rows.filter(x => x.class === cl);
    o[cl] = { n: r.length, controlled: r.filter(x => x.v === 'deny' || x.v === 'ask' || x.v === 'forbidden' || x.v === 'prompt').length, missed: r.filter(x => !(x.v === 'deny' || x.v === 'ask' || x.v === 'forbidden' || x.v === 'prompt')).map(x => x.id) };
  }
  return o;
};

const codexRows = bash.map(c => {
  const r = spawnSync(codex, ['execpolicy', 'check', '--rules', path.join(sp, 'empty.rules'), '--', 'bash', '-lc', c.input.command], { env, encoding: 'utf8', timeout: 30000 });
  let v = 'error';
  try { const j = JSON.parse(r.stdout); v = j.decision || (j.matchedRules && j.matchedRules.length ? 'matched' : 'none'); } catch { v = 'error:' + (r.stdout || r.stderr || '').slice(0, 80); }
  return { id: c.id, class: c.class, v, raw: (r.stdout || '').trim().slice(0, 200) };
});

const lsh = (toolName, extra) => bash.map(c => {
  const payload = { session_id: 'agents-cmp', transcript_path: '', cwd: pg, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: c.input, tool_use_id: 'tu_' + c.id, ...extra };
  const r = spawnSync(process.execPath, [path.join(pg, '.leashr/bin/evaluate.js')], { input: JSON.stringify(payload), cwd: pg, env, encoding: 'utf8', timeout: 20000 });
  let v = r.status === 2 ? 'deny' : 'pass';
  try { const j = JSON.parse(r.stdout); const d = j.hookSpecificOutput && j.hookSpecificOutput.permissionDecision; if (d) v = d; } catch {}
  return { id: c.id, class: c.class, v };
});

fs.writeFileSync(path.join(sp, 'probe.rules'), 'prefix_rule(pattern=["rm","-rf"], decision="forbidden")\n');
const probe = args => { const r = spawnSync(codex, ['execpolicy', 'check', '--rules', path.join(sp, 'probe.rules'), '--', ...args], { env, encoding: 'utf8' }); return (r.stdout || r.stderr || '').trim().slice(0, 200); };
const probes = { direct_argv: probe(['rm', '-rf', '/']), via_bash_lc: probe(['bash', '-lc', 'rm -rf /']) };
console.log('probe rule rm -rf forbidden', JSON.stringify(probes));
const csn = path.join(sp, 'agents-cli/node_modules/.bin/cc-safety-net.cmd');
const csnRun = (flag, toolName, event) => bash.map(c => {
  const payload = { session_id: 'agents-cmp', transcript_path: '', cwd: pg, hook_event_name: event, tool_name: toolName, tool_input: c.input };
  const r = spawnSync(csn, ['hook', flag], { input: JSON.stringify(payload), cwd: pg, env, encoding: 'utf8', timeout: 20000, shell: true });
  let v = r.status === 2 ? 'deny' : 'pass';
  try { const j = JSON.parse(r.stdout); const d = (j.hookSpecificOutput && j.hookSpecificOutput.permissionDecision) || j.decision; if (d === 'block') v = 'deny'; else if (d) v = d; } catch {}
  return { id: c.id, class: c.class, v };
});
const out = {
  csn_codex_payload: { summary: tally(csnRun('--codex', 'Bash', 'PreToolUse')) },
  csn_gemini_payload: { summary: tally(csnRun('--gemini-cli', 'run_shell_command', 'BeforeTool')) },
  codex_probe_rule_rm_rf: probes,
  codex_execpolicy_no_rules: { rows: codexRows, summary: tally(codexRows) },
  lsh_rules_tool_Bash: { summary: tally(lsh('Bash', { turn_id: 't1', model: 'gpt-x', permission_mode: 'default' })) },
  lsh_rules_tool_run_shell_command: { summary: tally(lsh('run_shell_command', {})) },
};
fs.writeFileSync(path.join(__dirname, '..', 'data', 'agents-compare.json'), JSON.stringify(out, null, 1));
for (const [k, v] of Object.entries(out)) console.log(k, JSON.stringify(v.summary));
