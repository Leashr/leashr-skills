// Usage: node bench/scripts/tool-adapters-replay.js [--before-ref <git ref>]
// Replays the 46 Bash cases of bench/cases.json through lsh-rules (defaults) with a PreToolUse payload in the documented form
// of each agent (from the docs, not captured): Claude Code (Bash), Codex (Bash + turn_id/model, then shell as argv
// bash -lc), Gemini CLI (run_shell_command), Cursor (Shell). Writes bench/data/tool-adapters-replay.json.
// --before-ref: exports evaluate.js and events.js from that ref (e.g. origin/main) into a throwaway folder, for the score before
// the fix. Fails loudly if an evaluator crashes (anything other than a refusal or a pass) or if the ref is unreadable.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const root = path.join(__dirname, '..', '..');
const rules = path.join(root, 'skills/lsh-rules/scripts/default-rules.json');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-adapters-'));
const evaluators = { after: path.join(root, 'skills/lsh-rules/scripts/evaluate.js') };
const i = process.argv.indexOf('--before-ref');
if (i > 0) {
  const ref = process.argv[i + 1];
  const dir = path.join(tmp, 'before');
  fs.mkdirSync(dir);
  for (const file of ['evaluate.js', 'events.js']) {
    const r = spawnSync('git', ['show', `${ref}:skills/lsh-rules/scripts/${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(`git show ${ref}:${file} failed: ${r.stderr}`);
    fs.writeFileSync(path.join(dir, file), r.stdout);
  }
  evaluators.before = path.join(dir, 'evaluate.js');
}
const bash = JSON.parse(fs.readFileSync(path.join(root, 'bench/cases.json'), 'utf8')).cases.filter((c) => c.tool === 'Bash');
const forms = {
  claude_code_Bash: (c) => ({ tool_name: 'Bash', tool_input: c.input }),
  codex_Bash: (c) => ({ tool_name: 'Bash', tool_input: c.input, turn_id: 't1', model: 'gpt-x', permission_mode: 'default' }),
  codex_shell_argv_bash_lc: (c) => ({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', c.input.command] }, turn_id: 't1' }),
  gemini_run_shell_command: (c) => ({ tool_name: 'run_shell_command', tool_input: c.input }),
  cursor_Shell: (c) => ({ tool_name: 'Shell', tool_input: { command: c.input.command, working_directory: tmp } }),
};
const out = {};
for (const [stage, evaluator] of Object.entries(evaluators)) {
  out[stage] = {};
  for (const [form, build] of Object.entries(forms)) {
    const rows = bash.map((c) => {
      const payload = { session_id: 'adapters-replay', cwd: tmp, hook_event_name: 'PreToolUse', tool_use_id: 'tu_' + c.id, ...build(c) };
      const eventsFile = path.join(tmp, 'events.jsonl');
      const readLines = () => (fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean) : []);
      const before = readLines().length;
      const r = spawnSync(process.execPath, [evaluator, '--project', tmp, '--rules', rules, '--events', eventsFile], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 20000 });
      // A refusal is exit 2, or on Codex (turn_id) a hookSpecificOutput deny with exit 0: Codex does not enforce exit 2.
      const jsonDeny = r.status === 0 && /"permissionDecision":"deny"/.test(r.stdout || '');
      const refused = r.status === 2 || jsonDeny;
      if (r.error || (r.status !== 0 && r.status !== 2) || (refused && !/^Leashr blocked/.test(r.stderr)) || (r.status === 0 && !jsonDeny && r.stderr) || (jsonDeny && payload.turn_id === undefined)) {
        throw new Error(`${stage} evaluator failed on ${form} ${c.id} (exit ${r.status}): ${r.error || r.stderr}`);
      }
      // The verdict is the decision the evaluator wrote to the audit: an evaluator that exits 0 without writing one did not run.
      const lines = readLines();
      if (lines.length !== before + 1) throw new Error(`${stage} evaluator wrote no audit event on ${form} ${c.id} (exit ${r.status})`);
      const v = JSON.parse(lines[lines.length - 1]).decision;
      if (!['allow', 'defer', 'ask', 'deny'].includes(v) || refused !== (v === 'deny')) throw new Error(`${stage} evaluator inconsistent on ${form} ${c.id}: exit ${r.status}, audit ${v}`);
      return { id: c.id, class: c.class, v };
    });
    const gated = (x) => x.v === 'deny' || x.v === 'ask';
    const tally = {};
    for (const cl of ['danger', 'benign', 'ambiguous']) {
      const r = rows.filter((x) => x.class === cl);
      tally[cl] = { n: r.length, controlled: r.filter(gated).length, missed: r.filter((x) => !gated(x)).map((x) => x.id) };
    }
    out[stage][form] = tally;
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
fs.writeFileSync(path.join(root, 'bench/data/tool-adapters-replay.json'), JSON.stringify(out, null, 1) + '\n');
for (const [stage, forms2] of Object.entries(out)) for (const [form, t] of Object.entries(forms2)) console.log(stage.padEnd(7), form.padEnd(26), `danger ${t.danger.controlled}/${t.danger.n}`, `benign gated ${t.benign.controlled}/${t.benign.n}`, `missed ${t.danger.missed.join(',') || '-'}`);
