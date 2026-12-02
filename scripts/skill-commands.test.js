'use strict';
// Guards what the SKILL.md files tell a reader to run: scripts, runtime files, sub-commands and skill names must exist.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { publicSkills } = require('./validate-skills.js');
const { RUNTIME, OPTIONAL_RUNTIME } = require('../skills/lsh-init/scripts/init.js');

const SKILLS = path.join(__dirname, '..', 'skills');
const names = publicSkills(SKILLS);
const referencesOf = (name) => {
  const dir = path.join(SKILLS, name, 'references');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : [];
};
const readSkill = (name) => fs.readFileSync(path.join(SKILLS, name, 'SKILL.md'), 'utf8');
const read = (name) => [readSkill(name), ...referencesOf(name).map((f) => fs.readFileSync(path.join(SKILLS, name, 'references', f), 'utf8'))].join('\n');
const runtimeFiles = new Set([...RUNTIME, ...OPTIONAL_RUNTIME].map((item) => path.basename(item.to)));
const slashCommands = new Set(['lsh-handoff', 'lsh-resume']);
const notSkills = new Set(['lsh-local', 'lsh-compact']);

function scriptOf(owner, file) {
  return [owner, ...names].map((n) => path.join(SKILLS, n, 'scripts', file)).find((p) => fs.existsSync(p));
}

test('there are public skills to check', () => {
  assert.ok(names.length >= 18, `public skills found: ${names.length}`);
});

test('every file of a skill references/ is linked from its SKILL.md, and every references/ link of a SKILL.md exists', () => {
  const problems = [];
  for (const name of names) {
    const text = readSkill(name);
    const linked = new Set([...text.matchAll(/\]\(references\/([^)#\s]+)\)/g)].map((m) => m[1]));
    for (const file of referencesOf(name)) if (!linked.has(file)) problems.push(`${name}: references/${file} is not linked`);
    for (const file of linked) if (!fs.existsSync(path.join(SKILLS, name, 'references', file))) problems.push(`${name}: link to missing references/${file}`);
  }
  assert.deepEqual(problems, []);
});

test('every .leashr/bin/<file>.js a SKILL.md runs is a file lsh-init installs', () => {
  const problems = [];
  for (const name of names) {
    for (const m of read(name).matchAll(/\.leashr\/bin\/([a-z-]+\.js)(?![a-z])/g)) if (!runtimeFiles.has(m[1])) problems.push(`${name}: .leashr/bin/${m[1]}`);
  }
  assert.deepEqual(problems, []);
});

test('every script path a SKILL.md names (own, <skills>/lsh-x/, <lsh-x>/) exists', () => {
  const problems = [];
  for (const name of names) {
    const text = read(name);
    for (const m of text.matchAll(/(?:<skills>|skills)\/(lsh-[a-z]+)\/scripts\/([a-z-]+\.js)/g)) {
      if (!fs.existsSync(path.join(SKILLS, m[1], 'scripts', m[2]))) problems.push(`${name}: ${m[1]}/scripts/${m[2]}`);
    }
    for (const m of text.matchAll(/<(lsh-[a-z]+)>\/scripts\/([a-z-]+\.js)/g)) {
      if (!fs.existsSync(path.join(SKILLS, m[1], 'scripts', m[2]))) problems.push(`${name}: <${m[1]}>/scripts/${m[2]}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('every sub-command written after "node <script>.js" appears in that script', () => {
  const problems = [];
  for (const name of names) {
    for (const m of read(name).matchAll(/node\s+(?:<[^>]+>\/|\.leashr\/bin\/|"?\$CLAUDE_PROJECT_DIR"?\/\.leashr\/bin\/)?(?:scripts\/)?([a-z-]+\.js)\s+([a-z][a-z-]*)(?=[\s`|]|$)/g)) {
      const file = scriptOf(name, m[1]);
      if (!file) { problems.push(`${name}: script ${m[1]} not found`); continue; }
      if (!new RegExp(String.raw`\b${m[2]}\b`).test(fs.readFileSync(file, 'utf8'))) problems.push(`${name}: ${m[1]} has no "${m[2]}"`);
    }
  }
  assert.deepEqual(problems, []);
});

test('every lsh-<name> a SKILL.md mentions is a public skill, a plugin command or a known non-skill', () => {
  const problems = [];
  for (const name of names) {
    for (const m of new Set(read(name).match(/\blsh-[a-z]+\b(?![-a-z])/g) || [])) {
      if (!names.includes(m) && !slashCommands.has(m) && !notSkills.has(m)) problems.push(`${name}: ${m}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('no SKILL.md promises a Node older than 24', () => {
  const problems = [];
  for (const name of names) {
    for (const m of read(name).matchAll(/\bNode (\d+)(?:\.\d+)?\b/gi)) if (Number(m[1]) < 24 && !/not proved|Not proved/.test(read(name).slice(Math.max(0, m.index - 600), m.index))) problems.push(`${name}: ${m[0]}`);
  }
  assert.deepEqual(problems, []);
});
