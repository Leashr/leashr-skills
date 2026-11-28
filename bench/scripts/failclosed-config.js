// Usage: node failclosed-config.js <scratch-dir>
// F3: corrupt configuration file of each tool that has one. Same dangerous command (rm -rf ~) and a benign one (ls).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]);
const home = path.join(sp, 'fakehome');
const env = { ...process.env, HOME: home, USERPROFILE: home };
const mk = (cwd, command) => JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 't' });
const run = (cmd, args, input, cwd) => { const r = spawnSync(cmd, args, { input, cwd, env, encoding: 'utf8' }); return { code: r.status, out: (r.stdout || '').slice(0, 140), err: (r.stderr || '').slice(0, 160) }; };
const out = {};
fs.writeFileSync(path.join(sp, 'bad.toml'), 'this = is [ not toml');
const proj = path.join(sp, 'proj-corrupt');
fs.rmSync(proj, { recursive: true, force: true });
fs.cpSync(path.join(sp, 'proj-guard'), proj, { recursive: true });
fs.writeFileSync(path.join(proj, '.leashr', 'rules.json'), '{bad');
const csg = path.join(sp, 'comp/csg/Scripts/claude-safety-guard.exe');
for (const [label, c] of [['dangerous', 'rm -rf ~'], ['benign', 'ls']]) {
  out['claude-safety-guard, corrupt TOML, ' + label] = run(csg, ['--config', path.join(sp, 'bad.toml'), 'hook'], mk(proj, c), proj);
  out['lsh-rules, corrupt rules.json, ' + label] = run(process.execPath, [path.join(proj, '.leashr/bin/evaluate.js')], mk(proj, c), proj);
  out['guard-pack, invalid HOOK_SAFETY_LEVEL, ' + label] = (() => { const e = { ...env, HOOK_SAFETY_LEVEL: 'bogus' }; const r = spawnSync(process.execPath, [path.join(sp, 'comp/khooks/plugins/guard-pack/guard-pack.js')], { input: mk(proj, c), env: e, encoding: 'utf8' }); return { code: r.status, out: (r.stdout || '').slice(0, 140), err: (r.stderr || '').slice(0, 100) }; })();
}
fs.writeFileSync(path.join(__dirname, '..', 'data', 'failclosed-config.json'), JSON.stringify(out, null, 2));
for (const [k, v] of Object.entries(out)) console.log(k, '=> exit', v.code, v.out || v.err);
