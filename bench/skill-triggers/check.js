#!/usr/bin/env node
'use strict';
// Trigger evals of the lsh skills (.claude/skills/ and skills/). Zero dependency, no model call by default.
//   node bench/skill-triggers/check.js                 structure + lexical coherence with each `description`
//   node bench/skill-triggers/check.js --live [--model claude-haiku-5-5] [--budget-usd 0.3] [--out file]
//                                                      also asks the model, through the `claude` CLI, to pick a skill for each request
// cases.json: { "<skill>": [ {kind: trigger|no-trigger|ambiguous, prompt, why, instead?, candidates?} x3 ] }
//   trigger     this skill must be the pick
//   no-trigger  this skill must not be the pick (`instead`: the skill that should be)
//   ambiguous   the pick must be one of `candidates` (this skill included) or a question back to the user
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const KINDS = ['trigger', 'no-trigger', 'ambiguous'];
const STOP = new Set('the and for with from that this are was not you your use when user wants want about then into per any each its has have can all but out how what why which who will does did must never only also une des les pour avec dans sur est sont pas qui que quoi par aux ces cet cette son ses leur leurs mon mes ton tes notre nos votre vos plus mais ainsi donc comme tout tous toute toutes quand dit fais fait faire veux vais vas sans sous entre vers chez avant apres leashr lsh skill skills thomas'.split(' '));

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// Crude stem shared by French and English (implémente / implement -> imple): first 5 letters.
const stem = (w) => w.slice(0, 5);
function tokens(text) {
  return fold(text).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)).map(stem);
}

function discoverSkills(root = ROOT) {
  const skills = [];
  for (const base of ['.claude/skills', 'skills']) {
    const dir = path.join(root, base);
    if (!fs.existsSync(dir)) continue;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name, 'SKILL.md');
      if (!e.isDirectory() || !fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      const name = (/^name: (.+)$/m.exec(text) || [])[1];
      const description = (/^description: (.+)$/m.exec(text) || [])[1];
      skills.push({ name: (name || e.name).trim(), dir: path.join(base, e.name), description: (description || '').trim() });
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

// Document-frequency weighted overlap between a request and each description.
function rank(prompt, skills) {
  const docs = skills.map((s) => new Set(tokens(s.description)));
  const df = new Map();
  for (const d of docs) for (const t of d) df.set(t, (df.get(t) || 0) + 1);
  const q = new Set(tokens(prompt));
  return skills.map((s, i) => ({ name: s.name, score: [...q].filter((t) => docs[i].has(t)).reduce((a, t) => a + Math.log(1 + skills.length / df.get(t)), 0) }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

function validateCases(cases, skills) {
  const errors = [];
  const names = new Set(skills.map((s) => s.name));
  for (const s of skills) if (!cases[s.name]) errors.push(`${s.name}: no case`);
  for (const name of Object.keys(cases)) if (!names.has(name)) errors.push(`${name}: no such skill`);
  const seen = new Map();
  for (const [name, list] of Object.entries(cases)) {
    if (!Array.isArray(list) || list.length !== 3) { errors.push(`${name}: exactly 3 requests required`); continue; }
    const kinds = list.map((c) => c.kind).sort().join(',');
    if (kinds !== [...KINDS].sort().join(',')) errors.push(`${name}: need one request of each kind (${KINDS.join(', ')}), got ${kinds}`);
    for (const c of list) {
      const at = `${name}/${c.kind}`;
      if (typeof c.prompt !== 'string' || c.prompt.trim().length < 15) errors.push(`${at}: prompt too short`);
      if (typeof c.why !== 'string' || !c.why) errors.push(`${at}: why missing`);
      if (seen.has(c.prompt)) errors.push(`${at}: prompt already used by ${seen.get(c.prompt)}`);
      seen.set(c.prompt, at);
      if (c.kind === 'no-trigger' && (!names.has(c.instead) || c.instead === name)) errors.push(`${at}: "instead" must be another existing skill`);
      if (c.kind === 'ambiguous') {
        const cand = c.candidates;
        if (!Array.isArray(cand) || cand.length < 2 || !cand.includes(name) || cand.some((n) => !names.has(n))) errors.push(`${at}: candidates must list this skill and at least one other existing skill`);
      }
    }
  }
  return errors;
}

// Lexical coherence with the descriptions (what the model reads to decide).
function coherence(cases, skills) {
  const problems = [];
  const stats = { trigger: [0, 0], 'no-trigger': [0, 0], ambiguous: [0, 0] };
  for (const [name, list] of Object.entries(cases)) {
    for (const c of list) {
      const ranked = rank(c.prompt, skills);
      const top = ranked[0].name;
      const topNames = ranked.filter((r) => r.score >= ranked[0].score - 1e-9).map((r) => r.name);
      let ok;
      if (c.kind === 'trigger') ok = topNames.includes(name) && ranked[0].score > 0;
      else if (c.kind === 'no-trigger') ok = !(topNames.length === 1 && top === name);
      else ok = (c.candidates || []).some((n) => ranked.slice(0, 3).some((r) => r.name === n && r.score > 0));
      stats[c.kind][1]++;
      if (ok) stats[c.kind][0]++;
      else problems.push(`${name}/${c.kind}: lexical pick ${ranked.slice(0, 3).map((r) => `${r.name} ${r.score.toFixed(1)}`).join(', ')} for "${c.prompt}"`);
    }
  }
  return { stats, problems };
}

function askModel(prompt, skills, model) {
  const list = skills.map((s) => `- ${s.name}: ${s.description}`).join('\n');
  const input = `Voici les skills disponibles (nom : description).\n${list}\n\nDemande de l'utilisateur : « ${prompt} »\n\nRéponds par UN seul mot : le nom exact de la skill qui doit se déclencher, ou "none" si aucune, ou "ask" si la demande est trop ambiguë pour choisir sans poser une question.`;
  const win = process.platform === 'win32';
  const args = ['-p', '--model', model, '--output-format', 'json', '--max-turns', '1', '--disallowedTools', 'Bash,Edit,Write,Read,Grep,Glob,WebFetch,WebSearch'];
  const r = spawnSync('claude', win ? args.map((a) => `"${a}"`) : args, { input, encoding: 'utf8', timeout: 120000, shell: win });
  if (r.error) throw new Error(`claude CLI: ${r.error.message}`);
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw new Error(`claude CLI: unreadable output (exit ${r.status}): ${(r.stderr || r.stdout).slice(0, 300)}`); }
  const word = fold(String(out.result || '')).match(/lsh-[a-z-]+|none|ask/);
  return { pick: word ? word[0] : 'unparsed', costUsd: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : 0 };
}

function liveOk(kind, name, c, pick) {
  if (kind === 'trigger') return pick === name;
  if (kind === 'no-trigger') return pick !== name;
  return pick === 'ask' || c.candidates.includes(pick);
}

function main(argv) {
  const o = { live: false, model: 'claude-haiku-5-5', budget: 0.3, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--live') o.live = true;
    else if (argv[i] === '--model') o.model = argv[++i];
    else if (argv[i] === '--budget-usd') o.budget = Number(argv[++i]);
    else if (argv[i] === '--out') o.out = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const skills = discoverSkills();
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));
  const errors = validateCases(cases, skills);
  if (errors.length) { console.log(errors.map((e) => `FAIL ${e}`).join('\n')); return 1; }
  const { stats, problems } = coherence(cases, skills);
  for (const p of problems) console.log(`FAIL ${p}`);
  console.log(`structure ok: ${skills.length} skills x 3 requests; lexical coherence ${Object.entries(stats).map(([k, [a, b]]) => `${k} ${a}/${b}`).join(', ')}`);
  let failed = problems.length > 0;
  if (o.live) {
    let spent = 0;
    const rows = [];
    outer: for (const [name, list] of Object.entries(cases)) {
      for (const c of list) {
        if (spent >= o.budget) { console.log(`STOP: budget ${o.budget} USD reached`); failed = true; break outer; }
        let r = askModel(c.prompt, skills, o.model);
        for (let retry = 0; retry < 2 && r.pick === 'unparsed'; retry++) { spent += r.costUsd; r = askModel(c.prompt, skills, o.model); }
        spent += r.costUsd;
        const ok = liveOk(c.kind, name, c, r.pick);
        if (!ok) failed = true;
        rows.push({ skill: name, kind: c.kind, pick: r.pick, ok, costUsd: r.costUsd });
        console.log(`${ok ? 'PASS' : 'FAIL'} ${name}/${c.kind}: picked ${r.pick}`);
      }
    }
    const byKind = (k) => { const x = rows.filter((r) => r.kind === k); return `${k} ${x.filter((r) => r.ok).length}/${x.length}`; };
    console.log(`live (${o.model}): ${KINDS.map(byKind).join(', ')}, cost ${spent.toFixed(4)} USD (budget ${o.budget})`);
    if (o.out) fs.writeFileSync(o.out, `${JSON.stringify({ date: new Date().toISOString(), model: o.model, totalCostUsd: spent, rows }, null, 2)}\n`);
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}

module.exports = { discoverSkills, rank, validateCases, coherence, tokens, askModel, fold };
