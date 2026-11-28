'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { discoverSkills, rank, validateCases, coherence } = require('./check');

const skills = discoverSkills();
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));

test('every skill of .claude/skills and skills has 3 requests (trigger, no-trigger, ambiguous)', () => {
  assert.ok(skills.length >= 17, `skills found: ${skills.length}`);
  assert.deepEqual(validateCases(cases, skills), []);
});

test('requests agree with the descriptions the model reads', () => {
  const { problems } = coherence(cases, skills);
  assert.deepEqual(problems, []);
});

test('a skill without cases, a duplicate prompt and a bad "instead" are caught', () => {
  const extra = [...skills, { name: 'lsh-new', description: 'Does something new.' }];
  assert.ok(validateCases(cases, extra).some((e) => /lsh-new: no case/.test(e)));
  const dup = structuredClone(cases);
  dup['lsh-scope'][1].prompt = dup['lsh-scope'][0].prompt;
  assert.ok(validateCases(dup, skills).some((e) => /already used/.test(e)));
  const bad = structuredClone(cases);
  bad['lsh-scope'][1].instead = 'lsh-scope';
  assert.ok(validateCases(bad, skills).some((e) => /instead/.test(e)));
  const missing = structuredClone(cases);
  missing['lsh-scope'].pop();
  assert.ok(validateCases(missing, skills).some((e) => /exactly 3/.test(e)));
});

test('rank puts the described skill first for an obvious request', () => {
  assert.equal(rank('Quel modèle je prends, ça coûte cher, je compacte ?', skills)[0].name, 'lsh-cadence');
});
