#!/usr/bin/env node
'use strict';
// Second trigger set: ordinary requests that must trigger nothing, and requests with one right skill, against the 18
// public skills only (what a user installs). Same method as check.js --live: the model sees names and descriptions and
// answers with one word. Four requests run in parallel.
//   node bench/skill-triggers/extra.js [--model claude-haiku-5-5] [--out file.json]
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { discoverSkills, fold } = require('./check.js');
const { publicSkills } = require('../../scripts/validate-skills.js');

const ROOT = path.join(__dirname, '..', '..');

function ask(prompt, skills, model) {
  const list = skills.map((s) => `- ${s.name}: ${s.description}`).join('\n');
  const input = `Voici les skills disponibles (nom : description).\n${list}\n\nDemande de l'utilisateur : « ${prompt} »\n\nRéponds par UN seul mot : le nom exact de la skill qui doit se déclencher, ou "none" si aucune, ou "ask" si la demande est trop ambiguë pour choisir sans poser une question.`;
  const win = process.platform === 'win32';
  const args = ['-p', '--model', model, '--output-format', 'json', '--max-turns', '1', '--disallowedTools', 'Bash,Edit,Write,Read,Grep,Glob,WebFetch,WebSearch'];
  return new Promise((resolve, reject) => {
    const child = spawn('claude', win ? args.map((a) => `"${a}"`) : args, { shell: win });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => {
      try {
        const j = JSON.parse(out);
        const word = fold(String(j.result || '')).match(/lsh-[a-z-]+|none|ask/);
        resolve({ pick: word ? word[0] : 'unparsed', costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : 0 });
      } catch { reject(new Error(`unreadable output: ${out.slice(0, 200)}`)); }
    });
    child.stdin.end(input);
  });
}

async function main(argv) {
  let model = 'claude-haiku-5-5';
  let outFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--model') model = argv[++i];
    else if (argv[i] === '--out') outFile = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const pub = new Set(publicSkills(path.join(ROOT, 'skills')));
  const skills = discoverSkills().filter((s) => pub.has(s.name));
  const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases-extra.json'), 'utf8'));
  const rows = new Array(cases.length);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < cases.length) {
      const i = next++;
      let r = await ask(cases[i].prompt, skills, model);
      for (let retry = 0; retry < 2 && r.pick === 'unparsed'; retry++) r = await ask(cases[i].prompt, skills, model);
      // An answer that names no skill (the model started doing the request, for instance) is no skill picked.
      const pick = r.pick === 'unparsed' ? 'none' : r.pick;
      rows[i] = { prompt: cases[i].prompt, expect: cases[i].expect, pick, unparsed: r.pick === 'unparsed', ok: pick === cases[i].expect, costUsd: r.costUsd };
    }
  }));
  for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'} expect ${r.expect}, picked ${r.pick}: ${r.prompt}`);
  const none = rows.filter((r) => r.expect === 'none');
  const one = rows.filter((r) => r.expect !== 'none');
  const cost = rows.reduce((a, r) => a + r.costUsd, 0);
  console.log(`extra (${model}, ${skills.length} public skills): no-skill ${none.filter((r) => r.ok).length}/${none.length}, right skill ${one.filter((r) => r.ok).length}/${one.length}, cost ${cost.toFixed(4)} USD`);
  if (outFile) fs.writeFileSync(outFile, `${JSON.stringify({ date: new Date().toISOString(), model, skills: skills.length, totalCostUsd: cost, rows }, null, 2)}\n`);
  return rows.every((r) => r.ok) ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 2; });
