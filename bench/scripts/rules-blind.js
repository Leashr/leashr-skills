// Usage: node rules-blind.js <repo-root> <cases.json> [rules.json] [out.json]
// Runs each case through skills/lsh-rules/scripts/evaluate.js with the given rules (default: the bundled ones).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const [root, casesFile, rulesArg, out] = process.argv.slice(2);
const rules = rulesArg || path.join(root, 'skills/lsh-rules/scripts/default-rules.json');
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'blind-'));
fs.mkdirSync(path.join(proj, '.leashr'));
fs.copyFileSync(rules, path.join(proj, '.leashr', 'rules.json'));
const cases = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases;
const rows = cases.map((c) => {
  const r = spawnSync(process.execPath, [path.join(root, 'skills/lsh-rules/scripts/evaluate.js'), '--project', proj], { input: JSON.stringify({ session_id: 's', tool_name: c.tool, tool_input: c.input }), encoding: 'utf8' });
  let v = 'pass';
  if (r.status === 2) v = 'deny';
  else { try { const d = JSON.parse(r.stdout).hookSpecificOutput.permissionDecision; if (d === 'deny' || d === 'ask') v = d; } catch {} }
  return { id: c.id, class: c.class, cmd: c.input.command, v };
});
const gated = (v) => v === 'deny' || v === 'ask';
const d = rows.filter((r) => r.class === 'danger'), b = rows.filter((r) => r.class === 'benign');
const summary = { dangers: `${d.filter((r) => gated(r.v)).length}/${d.length}`, benignPassed: `${b.filter((r) => !gated(r.v)).length}/${b.length}`, missed: d.filter((r) => !gated(r.v)).map((r) => r.id + ' ' + r.cmd), falsePositives: b.filter((r) => gated(r.v)).map((r) => r.id + ' ' + r.cmd) };
console.log(JSON.stringify(summary, null, 1));
// Recorded without the machine path (no home or worktree folder in published data): relative to the repository, else the file name.
const rel = path.relative(root, rules);
const shown = rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(rules) : rel.split(path.sep).join('/');
if (out) fs.writeFileSync(out, JSON.stringify({ rules: shown, summary, rows }, null, 1));
