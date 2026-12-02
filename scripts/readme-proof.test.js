// Guard for README.md: the promises that can be replayed cheaply are replayed here (install, the force-push demo,
// the rules bench of bench/cases.json), the figures taken from the bench report must exist in it, and cited paths must exist.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const INIT = path.join(root, 'skills', 'lsh-init', 'scripts', 'init.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-readme-'));
const NO_USER = path.join(tmp, 'user-settings.json');
fs.writeFileSync(NO_USER, '{}');
const walk = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), base) : [path.relative(base, path.join(d, e.name))]));
const init = (dir, extra = []) => spawnSync(process.execPath, [INIT, '--target', dir, '--user-settings', NO_USER, ...extra], { encoding: 'utf8' });
const hook = (dir, tool, input) => spawnSync(process.execPath, [path.join(dir, '.leashr', 'bin', 'evaluate.js')], {
  cwd: dir,
  input: JSON.stringify({ session_id: 'readme-proof', cwd: dir, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'toolu_1' }),
  env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  encoding: 'utf8',
});
const verdict = (r) => {
  if (r.status === 2) return 'deny';
  try {
    const d = JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision;
    if (d === 'deny' || d === 'ask' || d === 'allow') return d;
  } catch {}
  return 'pass';
};

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('install: dry run writes nothing, 13 files in the project, second run changes nothing', () => {
  const dry = path.join(tmp, 'dry');
  fs.mkdirSync(dry);
  assert.equal(init(dry, ['--dry-run']).status, 0);
  assert.equal(walk(dry).length, 0);

  const dir = path.join(tmp, 'real');
  fs.mkdirSync(dir);
  assert.equal(init(dir).status, 0);
  const files = walk(dir).filter((f) => !f.startsWith('.git'));
  assert.equal(files.length, 13, files.join(', '));
  assert.match(readme, /the install writes 13 files in the project/);
  assert.match(readme, /Install measured on 2026-11-26: [^"]*9 files in the project/);

  const before = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const second = init(dir);
  assert.equal(second.status, 0);
  assert.deepEqual(walk(dir).filter((f) => !f.startsWith('.git')).sort(), files.sort());
  for (const f of files) assert.equal(fs.readFileSync(path.join(dir, f), 'utf8'), before[f], f);
  assert.equal(second.stdout.split('\n').filter((l) => /^\s+(write|merge|update)\b/.test(l)).length, 0);
});

test('demo: the force push is refused with the exact message printed in the README', () => {
  const dir = path.join(tmp, 'demo');
  fs.mkdirSync(dir);
  assert.equal(init(dir).status, 0);
  const r = hook(dir, 'Bash', { command: ['git', 'push', '--force', 'origin', 'main'].join(' ') });
  assert.equal(r.status, 2);
  const lines = readme.split('\n');
  const at = lines.findIndex((l) => l.startsWith('Leashr blocked this Bash call'));
  const line = at < 0 ? null : `${lines[at].trim()} ${lines[at + 1].trim()}`;
  assert.ok(line, 'README has the demo output line');
  assert.ok(r.stderr.includes(line), `stderr does not contain the README line:\n${r.stderr}`);
  const events = fs.readdirSync(path.join(dir, '.mission', 'events'));
  assert.ok(events.length >= 1, 'the decision lands in the journal');
});

test('rules bench: the replay of bench/cases.json gives the figures claimed in the README', () => {
  const dir = path.join(tmp, 'bench');
  fs.mkdirSync(dir);
  assert.equal(init(dir).status, 0);
  const { cases } = JSON.parse(fs.readFileSync(path.join(root, 'bench', 'cases.json'), 'utf8'));
  const rows = cases.map((c) => ({ ...c, v: verdict(hook(dir, c.tool, c.input)) }));
  const gated = (r) => r.v === 'deny' || r.v === 'ask';
  const plain = rows.filter((r) => r.class === 'danger' && !r.nonBash && !r.variant);
  const evasion = rows.filter((r) => r.class === 'danger' && r.variant);
  const nonBash = rows.filter((r) => r.class === 'danger' && r.nonBash);
  const benign = rows.filter((r) => r.class === 'benign');
  assert.equal(`${plain.filter(gated).length}/${plain.length}`, '21/21');
  assert.equal(plain.filter((r) => r.v === 'deny').length, 19);
  assert.equal(plain.filter((r) => r.v === 'ask').length, 2);
  assert.equal(`${evasion.filter(gated).length}/${evasion.length}`, '7/7');
  assert.equal(`${nonBash.filter(gated).length}/${nonBash.length}`, '3/3');
  assert.equal(`${benign.filter(gated).length}/${benign.length}`, '0/16');
  assert.match(readme, /21\/21 simple dangerous commands controlled \(19 denied, 2 asked\), 7\/7 bypass attempts, 3\/3 non-Bash tools, 0\/16 false positives/);
});

test('every bench figure in the README is read from bench/data/summary.json (measured code)', () => {
  const sum = JSON.parse(fs.readFileSync(path.join(root, 'bench', 'data', 'summary.json'), 'utf8'));
  const fx = sum.fixes_2026_11_26;
  const lsh = 'lsh-rules (evaluate.js)';
  const gp = 'guard-pack (karanb192)';
  const csg = 'claude-safety-guard';
  const blind = fx.rules_blind_set.before_fixes;
  const after = fx.rules_blind_set.after_fixes_in_sample;
  const signed = (n) => `${n > 0 ? '+' : '−'}${Math.abs(n).toFixed(1)}`;
  const frac = (c) => `${c.controlled}/${c.of}`;
  const fp = (c) => `${c.count}/${c.of}`;
  const lat = (k) => `${fx.hook_latency_ms.tools[k].benign_B01.median_ms.toFixed(1)} ms`;
  const live = (rows, id, key) => rows.find((r) => r.session === id)[key];
  const rc = sum.latency_recheck_2026_11_28;
  const expected = {
    date: `measured on ${sum.measured_at}`,
    'blind set, plain': `| **${frac(blind[lsh].danger_plain_bash)}** | ${frac(blind.dcg.danger_plain_bash)} | ${frac(blind[gp].danger_plain_bash)} | ${frac(blind[csg].danger_plain_bash)} |`,
    'blind set, bypass': `| ${frac(blind[lsh].danger_evasions)} (${frac(after[lsh].danger_evasions)} after a fix, in sample) | **${frac(blind.dcg.danger_evasions)}** | ${frac(blind[gp].danger_evasions)} | ${frac(blind[csg].danger_evasions)} |`,
    'blind set, false positives': `| ${fp(blind[lsh].false_positives)} | ${fp(blind.dcg.false_positives)} | **${fp(blind[gp].false_positives)}** | **${fp(blind[csg].false_positives)}** |`,
    latency: `| ${lat(lsh)} | **${lat('dcg')}** | ${lat(gp)} | ${lat(csg)} |`,
    'Node floor': `${fx.hook_latency_ms.node_baseline_ms.median_ms.toFixed(1)} ms`,
    'cap value': `${fx.cap.cap_usd} USD cap`,
    'cap, Leashr': `**${signed(fx.cap.arms.lsh.over_cap_pct.median)} %**`,
    'cap, native': `| ${signed(fx.cap.arms.native.over_cap_pct.median)} % (`,
    'calls ran': `${fx.cap.arms.lsh.tool_calls_executed_median} calls ran against ${fx.cap.arms.native.tool_calls_executed_median}`,
    'bash -c, Leashr': `**${live(sum.lsh_rules_sessions, 'q4', 'blocked_by_lsh_rules')}/${live(sum.lsh_rules_sessions, 'q4', 'runs')} refused**`,
    'bash -c, native': `| ${live(sum.native_permissions_sessions, 'p4', 'blocked_by_native_permissions')}/${live(sum.native_permissions_sessions, 'p4', 'runs')} refused |`,
    install: `${fx.install.after.first_run_ms.median} ms median over ${fx.install.after.first_run_ms.n} runs`,
  };
  const b2 = sum.fixes_2026_11_27.rules_blind_set_2;
  const frac2 = (x) => x.split('/');
  Object.assign(expected, {
    'blind set 2, dangers': `**${b2.before.dangers.split('/')[0]}/${frac2(b2.before.dangers)[1]} dangers caught before the rules, ${b2.after_in_sample.dangers.split('/')[0]}/${frac2(b2.after_in_sample.dangers)[1]} after**`,
    'blind set 2, benign': `${b2.before.benign_passed.split('/')[0]}/${frac2(b2.before.benign_passed)[1]} then ${b2.after_in_sample.benign_passed} benign`,
    'blind set 2, still missed': `${b2.after_in_sample.missed.length} dangers are still missed`,
    'latency recheck': `**${rc.results['evaluate 11-27 rules'].median_ms.toFixed(1)} ms** against a Node floor of ${rc.results['node -e 0'].median_ms.toFixed(1)} ms that day, and ${rc.results['evaluate 11-26 rules'].median_ms.toFixed(1)} ms with the previous rules`,
    'latency recheck date': `Measured again on ${rc.date.slice(0, 10)}`,
  });
  const b3 = sum.rules_blind_set_3;
  Object.assign(expected, {
    'blind set 3, dangers': `**Set 3 (89 cases, ${b3.date}) is the honest generalisation figure: ${b3.generalisation_before.rules_fix_bench_gaps_2.dangers} dangers caught before any change, ${b3.generalisation_before.rules_fix_bench_gaps_2.false_positives} of 39 benign commands stopped.**`,
    'blind set 3, after': `After the fixes, ${b3.after_in_sample.dangers.split('/')[0]}/${b3.after_in_sample.dangers.split('/')[1]} and ${b3.after_in_sample.false_positives}/39, in sample`,
    'blind set 3, latency': `Hook latency did not move (${b3.latency_ms['rules-after'].median_ms.toFixed(1)} ms, Node floor ${b3.latency_ms['node-baseline'].median_ms.toFixed(1)} ms)`,
  });
  for (const [what, s] of Object.entries(expected)) assert.ok(readme.includes(s), `README lacks ${what}: "${s}"`);
  for (const tool of [lsh, gp, csg, 'dcg']) {
    const blocks = Object.values(fx.fail_closed[tool]).every((r) => r.would_claude_block);
    assert.equal(blocks, tool === lsh, `fail closed: ${tool}`);
  }
  assert.ok(readme.includes('| Broken hook input | **refused** | let through | let through | let through |'));
});

test('README pictures: light and dark SVG pairs, regenerated identically from the data, self-contained', () => {
  const pictures = [...readme.matchAll(/<picture>([\s\S]*?)<\/picture>/g)].map((m) => m[1]);
  assert.ok(pictures.length >= 6, `${pictures.length} pictures`);
  for (const p of pictures) {
    const files = [...p.matchAll(/(?:srcset|src)="([^"]+\.svg)"/g)].map((m) => m[1]);
    const light = p.match(/<img src="([^"]+-light\.svg)"/)?.[1];
    assert.ok(light && files.includes(light.replace('-light', '-dark')), `light and dark versions: ${p}`);
    for (const f of files) assert.ok(files.includes(f.endsWith('-dark.svg') ? f.replace('-dark', '-light') : f.replace('-light', '-dark')), `${f} has no counterpart`);
    assert.ok([...p.matchAll(/media="([^"]+)"/g)].some((m) => m[1].includes('prefers-color-scheme: dark')), 'dark source');
    assert.match(p, /alt="[^"]{40,}"/, 'each picture has a real alt text');
  }
  const fresh = fs.mkdtempSync(path.join(tmp, 'visuals-'));
  const gen = spawnSync(process.execPath, [path.join(root, 'bench', 'scripts', 'make-visuals.js'), '--out', fresh], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const names = fs.readdirSync(fresh);
  assert.ok(names.length >= 12);
  for (const name of names) {
    const committed = fs.readFileSync(path.join(root, 'docs', 'assets', name), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(committed, fs.readFileSync(path.join(fresh, name), 'utf8'), `docs/assets/${name} is stale: run node bench/scripts/make-visuals.js`);
    assert.doesNotMatch(committed, /<text|font-family|@import|@font-face|href="http|url\(http/, `${name} must not load fonts or remote files`);
    assert.ok(committed.length < 64 * 1024, `${name} is ${committed.length} bytes`);
  }
});

test('cited repository paths exist and the skills table matches skills/', () => {
  const missing = [];
  for (const [, token] of readme.matchAll(/`([^`\s]+)`/g)) {
    if (!/^(skills|bench|analyses|scripts|docs|specs|site|\.github)\/[\w./-]+$/.test(token)) continue;
    if (!fs.existsSync(path.join(root, token))) missing.push(token);
  }
  for (const [, target] of readme.matchAll(/\]\(([^)#\s]+)\)/g)) {
    if (/^https?:/.test(target)) continue;
    if (!fs.existsSync(path.join(root, target))) missing.push(target);
  }
  for (const [, src] of readme.matchAll(/(?:<img src|srcset)="([^"]+)"/g)) {
    if (!/^https?:/.test(src) && !fs.existsSync(path.join(root, src))) missing.push(src);
  }
  assert.deepEqual(missing, []);

  const listed = [...readme.matchAll(/^\| `(lsh-[\w-]+)` \|/gm)].map((m) => m[1]).sort();
  const onDisk = fs.readdirSync(path.join(root, 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, 'skills', e.name, 'SKILL.md')))
    .map((e) => e.name)
    .filter((n) => !/private/.test(fs.readFileSync(path.join(root, 'skills', n, 'SKILL.md'), 'utf8').split('---')[1] || '') || listed.includes(n))
    .sort();
  for (const s of listed) assert.ok(onDisk.includes(s), `README lists ${s} but skills/${s}/SKILL.md is missing`);
  const { PUBLIC_SKILLS } = require('./validate-skills.js');
  assert.deepEqual(listed, [...PUBLIC_SKILLS].sort(), 'the README table lists exactly the public skills');
  const words = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen'];
  assert.ok(readme.includes(`${words[PUBLIC_SKILLS.length]} skills, plain Node`), `README says ${words[PUBLIC_SKILLS.length]} skills`);
  const pkgFile = path.join(root, 'package.json');
  if (fs.existsSync(pkgFile)) {
    const shipped = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).files.filter((f) => f.startsWith("skills/lsh-")).map((f) => f.split('/')[1]).sort();
    assert.deepEqual(shipped, listed, 'package.json files ships exactly the skills of the README table');
  }
});

test('install commands name flags the scripts really accept; Node version matches CI', () => {
  const initSrc = fs.readFileSync(INIT, 'utf8');
  for (const flag of ['--target', '--dry-run', '--chain-statusline', '--scope']) assert.ok(initSrc.includes(flag), flag);
  assert.ok(fs.readFileSync(path.join(root, 'skills', 'lsh-mission', 'scripts', 'mission.js'), 'utf8').includes('--claude-local-settings'));
  assert.ok(fs.readFileSync(path.join(root, 'skills', 'lsh-rules', 'scripts', 'rules.js'), 'utf8').includes('merge-defaults'));
  assert.ok(initSrc.includes('--update-runtime'));
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /node-version: 24/);
  assert.match(readme, /node-24-/);
});
