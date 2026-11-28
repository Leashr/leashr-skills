'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lint, parse, ids, template, approve, sha256, parseVerify } = require('../scripts/prd.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'prd.js');
const GOOD = `---
status: draft
---

# Slugify titles

Source: #12

## Goal

Titles become URL slugs.

## Out of scope

- Unicode transliteration.

## Acceptance criteria

- **CA-01** \`slugify("Hello World")\` returns \`hello-world\`. Verify: \`node --test test/slugify.test.js\`
- **CA-02** Runs of spaces and punctuation collapse into one hyphen, no leading or trailing hyphen.
  Verify: \`node --test test/slugify.test.js\`
- **CA-03** The README documents the function in 3 lines at most. Verify: manual, read README.md section Usage

## Phases

| Phase | Criteria | Tier |
|---|---|---|
| P1 Function | CA-01, CA-02 | standard |
| P2 Docs | CA-03 | fast |

## Open questions

1. Keep digits? (default: yes)
`;

const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-prd-'));

test('a complete PRD lints clean and exposes criteria, phases and tiers', () => {
  const r = lint(GOOD);
  assert.deepEqual(r.errors, []);
  assert.equal(r.prd.criteria.length, 3);
  assert.deepEqual(r.prd.criteria.map((c) => c.phase), ['P1', 'P1', 'P2']);
  assert.equal(r.prd.criteria[1].verify, 'node --test test/slugify.test.js', 'a continuation line is part of the CA');
  assert.equal(r.prd.criteria[2].manual, true);
  assert.deepEqual(r.prd.phases.map((p) => p.tier), ['standard', 'fast']);
  assert.ok(r.warnings.some((w) => /CA-03 is verified by hand/.test(w)));
});

test('each broken rule is reported', () => {
  const cases = [
    [GOOD.replace('status: draft', 'status: done'), /status "done"/],
    [GOOD.replace(/^---\nstatus: draft\n---\n/, ''), /no frontmatter/],
    [GOOD.replace('## Out of scope', '## Scope'), /missing section "## Out of scope"/],
    [GOOD.replace(' Verify: `node --test test/slugify.test.js`\n- **CA-02**', '\n- **CA-02**'), /CA-01 has no verification/],
    [GOOD.replace('**CA-02**', '**CA-01**'), /CA-01 is defined twice/],
    [GOOD.replace('**CA-02**', '**CA-2**'), /write ids with two digits/],
    [GOOD.replace('| P2 Docs | CA-03 | fast |', '| P2 Docs | CA-04 | fast |'), /cites CA-04, which is not defined|CA-03 belongs to no phase/],
    [GOOD.replace('| P2 Docs | CA-03 | fast |', '| P2 Docs | CA-02, CA-03 | fast |'), /CA-02 belongs to P1 and P2/],
    [GOOD.replace('collapse into one hyphen', 'are handled properly'), /CA-02 uses "properly" without a measurable threshold/],
    [GOOD.replace('Verify: manual, read README.md section Usage', 'Verify: manual'), /must say how/],
    [GOOD.replace(/- \*\*CA-0[123]\*\*[^\n]*\n(  Verify[^\n]*\n)?/g, ''), /no acceptance criterion/],
  ];
  for (const [text, pattern] of cases) {
    const r = lint(text);
    assert.ok(r.errors.some((e) => pattern.test(e)), `${pattern} not in ${JSON.stringify(r.errors)}`);
  }
});

test('a CA moved before a lower id is refused (stable ids)', () => {
  const swapped = GOOD.replace(/(- \*\*CA-01\*\*[^\n]*\n)(- \*\*CA-02\*\*[^\n]*\n  [^\n]*\n)/, '$2$1');
  assert.ok(lint(swapped).errors.some((e) => /CA-01 appears after CA-02/.test(e)));
});

test('a retired CA keeps its id, needs no verification and no phase, and is not listed by criteria', () => {
  const text = GOOD.replace(/- \*\*CA-03\*\*[^\n]*/, '- **CA-03** Retired. Docs moved to the site.').replace('| P2 Docs | CA-03 | fast |\n', '');
  const r = lint(text);
  assert.deepEqual(r.errors, []);
  assert.equal(r.prd.criteria[2].retired, true);
  assert.ok(lint(text.replace('**CA-03** Retired.', '**CA-03** Retiredness')).errors.some((e) => /CA-03 has no verification/.test(e)));
});

test('ranges and lists of ids are expanded', () => {
  assert.deepEqual(ids('CA-01 to CA-03, CA-7'), ['CA-01', 'CA-02', 'CA-03', 'CA-07']);
  assert.deepEqual(parseVerify('x. Verify: `npm test` then more'), { verify: 'npm test', manual: false });
  assert.deepEqual(parseVerify('no verification here'), { verify: null, manual: false });
});

test('the template is a valid draft once its question has a default', () => {
  const r = lint(template('slugify-titles', { title: 'Slugify', source: '#12' }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.status, 'draft');
  assert.throws(() => template('Bad Slug'), /slug/);
});

test('approve sets status approved and returns the sha of the new text; a failing PRD stays untouched', () => {
  const dir = tmp();
  const file = path.join(dir, 'p.md');
  fs.writeFileSync(file, GOOD);
  const r = approve(file);
  assert.equal(r.ok, true);
  const after = fs.readFileSync(file, 'utf8');
  assert.match(after, /^---\nstatus: approved\n---/);
  assert.equal(r.sha256, sha256(after));
  const bad = path.join(dir, 'bad.md');
  const badText = GOOD.replace('(default: yes)', '');
  fs.writeFileSync(bad, badText);
  const refused = approve(bad);
  assert.equal(refused.ok, false, 'an open question without default blocks approval');
  assert.equal(fs.readFileSync(bad, 'utf8'), badText);
});

test('CLI: lint exit codes, --strict, --json, criteria per phase', () => {
  const dir = tmp();
  const file = path.join(dir, 'p.md');
  fs.writeFileSync(file, GOOD);
  assert.equal(run(['lint', file]).status, 0);
  const strict = run(['lint', file, '--strict']);
  assert.equal(strict.status, 1, 'warnings block under --strict');
  const json = JSON.parse(run(['lint', file, '--json']).stdout);
  assert.equal(json.criteria, 3);
  const crit = JSON.parse(run(['criteria', file, '--phase', 'P2', '--json']).stdout);
  assert.deepEqual(crit.criteria.map((c) => c.id), ['CA-03']);
  fs.writeFileSync(file, GOOD.replace('## Goal', '## Aim'));
  assert.equal(run(['lint', file]).status, 1);
  assert.equal(run(['lint', path.join(dir, 'missing.md')]).status, 2);
  assert.equal(run(['bogus']).status, 2);
});

test('CRLF files parse like LF files', () => {
  assert.deepEqual(parse(GOOD.replace(/\n/g, '\r\n')).criteria.map((c) => c.id), ['CA-01', 'CA-02', 'CA-03']);
  assert.equal(sha256(GOOD.replace(/\n/g, '\r\n')), sha256(GOOD));
});
