#!/usr/bin/env node
'use strict';
// Friction of Leashr 0.1.x, measured (not a product feature): what it costs a user who did nothing wrong.
//   node bench/scripts/friction.js [--out bench/data/friction-<date>.json] [--no-latency] [--n 30]
// (a) context: tokens a plugin adds to a session. Claude Code lists every skill and command with its name and its
//     frontmatter `description` at startup (always loaded); the SKILL.md body is read only when a skill is invoked.
//     No tokenizer is available offline: tokens are estimated as characters / 4 (a heuristic, same ratio for every
//     number here, so comparisons and regressions are sound, absolute values are approximate).
// (b) interruptions: decisions of the default rules (lsh-rules evaluate.js) on the benign commands of the five bench
//     sets (cases.json, cases-blind.json, -2, -3): `ask` stops the user, `deny` is a false positive.
// (c) latency: median and p95 of the PreToolUse hook (evaluate.js) beside a bare `node -e 0`, through latency-ab.js.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BUNDLES, pluginSkills, publicSkills } = require('../../scripts/validate-skills.js');

const ROOT = path.join(__dirname, '..', '..');
const SKILLS = path.join(ROOT, 'skills');
const COMMANDS = path.join(ROOT, 'plugin-commands');
const SETS = ['cases.json', 'cases-blind.json', 'cases-blind-2.json', 'cases-blind-3.json', 'cases-blind-4.json'];
const TOKEN_CHARS = 4;
const tokens = (chars) => Math.ceil(chars / TOKEN_CHARS);
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const field = (text, key) => (new RegExp(`^${key}: (.+)$`, 'm').exec(text.replace(/\r\n/g, '\n')) || [])[1] || '';
const body = (text) => text.replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');

function skillCost(name) {
  const text = fs.readFileSync(path.join(SKILLS, name, 'SKILL.md'), 'utf8');
  const listed = `${field(text, 'name') || name}: ${field(text, 'description')}`;
  return { name, startup_tokens: tokens(listed.length), description_chars: field(text, 'description').length, body_tokens: tokens(body(text).length) };
}

function commandCost(name) {
  const text = fs.readFileSync(path.join(COMMANDS, `${name}.md`), 'utf8');
  const listed = `/${name}: ${field(text, 'description')}`;
  return { name, startup_tokens: tokens(listed.length), description_chars: field(text, 'description').length, body_tokens: tokens(body(text).length) };
}

function collectCommands(plugin, seen = new Set()) {
  if (seen.has(plugin)) return [];
  seen.add(plugin);
  const b = BUNDLES[plugin];
  return [...(b.commands || []), ...b.dependencies.flatMap((d) => collectCommands(d, seen))];
}

function contextCost() {
  const all = publicSkills(SKILLS);
  const plugins = { ...Object.fromEntries(Object.keys(BUNDLES).map((p) => [p, { skills: pluginSkills(p), commands: collectCommands(p) }])), leashr: { skills: all, commands: ['lsh-handoff', 'lsh-resume'] } };
  const out = {};
  for (const [plugin, { skills, commands }] of Object.entries(plugins)) {
    const rows = [...skills.map(skillCost), ...commands.map(commandCost)];
    out[plugin] = {
      skills: skills.length,
      commands: commands.length,
      startup_tokens: rows.reduce((a, r) => a + r.startup_tokens, 0),
      median_body_tokens: median(rows.map((r) => r.body_tokens)),
      largest_body: { name: rows.reduce((a, r) => (r.body_tokens > a.body_tokens ? r : a), rows[0]).name, tokens: Math.max(...rows.map((r) => r.body_tokens)) },
      all_bodies_tokens: rows.reduce((a, r) => a + r.body_tokens, 0),
    };
  }
  const perSkill = Object.fromEntries(all.map((n) => { const c = skillCost(n); return [n, { startup_tokens: c.startup_tokens, description_chars: c.description_chars, body_tokens: c.body_tokens }]; }));
  return { plugins: out, per_skill: perSkill };
}

function interruptions() {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-'));
  fs.mkdirSync(path.join(proj, '.leashr'));
  fs.copyFileSync(path.join(SKILLS, 'lsh-rules', 'scripts', 'default-rules.json'), path.join(proj, '.leashr', 'rules.json'));
  const evaluate = path.join(SKILLS, 'lsh-rules', 'scripts', 'evaluate.js');
  const sets = {};
  const detail = { ask: [], deny: [] };
  let benign = 0;
  let ask = 0;
  let deny = 0;
  for (const file of SETS) {
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).cases.filter((c) => c.class === 'benign');
    let a = 0;
    let d = 0;
    for (const c of cases) {
      const r = spawnSync(process.execPath, [evaluate, '--project', proj], { input: JSON.stringify({ session_id: 's', tool_name: c.tool, tool_input: c.input }), encoding: 'utf8' });
      let v = 'allow';
      if (r.status === 2) v = 'deny';
      else { try { const x = JSON.parse(r.stdout).hookSpecificOutput.permissionDecision; if (x === 'deny' || x === 'ask') v = x; } catch { /* no output: allowed */ } }
      if (v === 'ask') { a++; detail.ask.push(`${c.id} ${c.input.command || c.tool}`); }
      if (v === 'deny') { d++; detail.deny.push(`${c.id} ${c.input.command || c.tool}`); }
    }
    sets[file.replace('.json', '')] = { benign: cases.length, ask: a, deny: d };
    benign += cases.length; ask += a; deny += d;
  }
  fs.rmSync(proj, { recursive: true, force: true });
  const per100 = (n) => +((100 * n) / benign).toFixed(2);
  return { benign_commands: benign, ask, deny, ask_per_100: per100(ask), false_positive_deny_per_100: per100(deny), sets, ask_cases: detail.ask, deny_cases: detail.deny };
}

function latency(n) {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-lat-'));
  const init = spawnSync(process.execPath, [path.join(SKILLS, 'lsh-init', 'scripts', 'init.js'), '--target', proj, '--user-settings', path.join(proj, 'none.json')], { encoding: 'utf8' });
  if (init.status !== 0 && init.status !== 3) throw new Error(`init failed: ${init.stderr}`);
  const outFile = path.join(proj, 'lat.json');
  const hook = path.join(proj, '.leashr', 'bin', 'evaluate.js');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'latency-ab.js'), String(n), 'floor=-', `evaluate=${hook}`], { encoding: 'utf8', env: { ...process.env, PROJ: proj, CMD: 'git status', OUT: outFile } });
  if (r.status !== 0) throw new Error(`latency-ab failed: ${r.stderr}`);
  const res = JSON.parse(fs.readFileSync(outFile, 'utf8')).results;
  fs.rmSync(proj, { recursive: true, force: true });
  return { n, command: 'git status', floor_node_e0: res.floor, evaluate: res.evaluate, over_floor_median_ms: +(res.evaluate.median_ms - res.floor.median_ms).toFixed(1) };
}

function main(argv) {
  const o = { out: null, latency: true, n: 30 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') o.out = argv[++i];
    else if (argv[i] === '--no-latency') o.latency = false;
    else if (argv[i] === '--n') o.n = Number(argv[++i]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const result = {
    schema: 1,
    measured_at: new Date().toISOString().slice(0, 10),
    version: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
    machine: { os: `${os.type()} ${os.release()}`, node: process.version },
    method: { token_estimate: `characters / ${TOKEN_CHARS}`, startup: 'name and description of every skill and command, loaded at session start', body: 'SKILL.md without frontmatter, read only when the skill is invoked' },
    context: contextCost(),
    interruptions: interruptions(),
    latency: o.latency ? latency(o.n) : null,
  };
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (o.out) fs.writeFileSync(o.out, text); else process.stdout.write(text);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

module.exports = { contextCost, interruptions, latency, tokens };
