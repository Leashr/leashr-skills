'use strict';
// A skill split into SKILL.md + references/ must lose nothing: every sentence and "##" title of the original is still there.
// The origin is frozen in scripts/fixtures/skill-split.json (extracted once from d196d99), so no git call is needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FIXTURE = path.join(__dirname, 'fixtures', 'skill-split.json');
const SKILLS = path.join(__dirname, '..', 'skills');
const EXPECTED = ['lsh-rules', 'lsh-cap', 'lsh-init', 'lsh-agents'];
const MAX_REWRITTEN = 5;
const squash = (s) => s.replace(/\s+/g, ' ').trim();

function loadFixture() {
  assert.ok(fs.existsSync(FIXTURE), `fixture missing: ${FIXTURE}`);
  const data = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  for (const name of EXPECTED) assert.ok(data.skills && data.skills[name], `fixture has no skill ${name}`);
  return data;
}

function parts(name) {
  const lf = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const text = lf(path.join(SKILLS, name, 'SKILL.md'));
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  const refDir = path.join(SKILLS, name, 'references');
  const refs = fs.existsSync(refDir) ? fs.readdirSync(refDir).filter((f) => f.endsWith('.md')).sort() : [];
  const all = [text, ...refs.map((f) => lf(path.join(refDir, f)))];
  return { frontmatter: m[1], body: text.slice(m[0].length), haystack: squash(all.join('\n')) };
}

const data = loadFixture();

for (const name of EXPECTED) {
  const origin = data.skills[name];
  const now = parts(name);

  test(`${name}: every sentence of the original is in SKILL.md or references/`, () => {
    const rewritten = new Set(origin.rewritten.map((r) => r.sentence));
    const lost = origin.sentences.filter((s) => !rewritten.has(s) && !now.haystack.includes(s));
    assert.deepEqual(lost, []);
  });

  test(`${name}: rewritten sentences are few, justified and present in their new form`, () => {
    assert.ok(origin.rewritten.length <= MAX_REWRITTEN, `${origin.rewritten.length} rewritten`);
    for (const r of origin.rewritten) {
      assert.ok(origin.sentences.includes(r.sentence), `not an original sentence: ${r.sentence}`);
      assert.ok(r.reason && r.reason.length > 10, `no reason for: ${r.sentence}`);
      assert.ok(now.haystack.includes(squash(r.now)), `new form missing: ${r.now}`);
    }
  });

  test(`${name}: every "##" title of the original is still in SKILL.md`, () => {
    const titles = [...now.body.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
    assert.deepEqual(origin.titles.filter((t) => !titles.includes(t)), []);
  });

  test(`${name}: frontmatter is identical to the original`, () => {
    assert.equal(now.frontmatter, origin.frontmatter);
  });
}

test('the fixture lists the expected skills', () => {
  assert.deepEqual(Object.keys(data.skills).sort(), [...EXPECTED].sort());
});
