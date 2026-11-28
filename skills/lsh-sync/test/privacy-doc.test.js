'use strict';
// CA-25 (a private spec, #86): docs/privacy.md says what the code does, and every proof it names exists.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const WIRE = require('../scripts/wire-format.json');

const root = path.resolve(__dirname, '..', '..', '..');
const doc = fs.readFileSync(path.join(root, 'docs', 'privacy.md'), 'utf8');
const between = (name) => {
  const match = new RegExp(`<!-- ${name}:start -->([\\s\\S]*?)<!-- ${name}:end -->`).exec(doc);
  assert.ok(match, `markers ${name} missing in docs/privacy.md`);
  return match[1];
};
const rows = (block) => block.split('\n').filter((l) => l.startsWith('|')).slice(2).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
const codes = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test('CA-25 the inventory lists exactly the types and fields of wire-format.json', () => {
  const documented = {};
  for (const [types, fields] of rows(between('inventory'))) {
    for (const type of codes(types)) documented[type] = fields === 'none' ? [] : codes(fields);
  }
  assert.deepEqual(documented, WIRE.types);
});

test('CA-25 the common fields and the local-only types of the document are those of wire-format.json', () => {
  for (const field of WIRE.common) assert.ok(doc.includes(`\`${field}\``), `common field ${field} missing`);
  for (const type of WIRE.local_only) assert.ok(doc.includes(`\`${type}\``), `local-only type ${type} missing`);
});

// site/ (the hosted dashboard) is private on purpose and never exported: the public tree has no site/ folder, so its
// proofs cannot be opened there and are skipped. Wherever site/ exists, they are checked like the others.
const privateAbsent = (file) => file.startsWith('site/') && !fs.existsSync(path.join(root, 'site'));

test('CA-25 every proof of the document names an existing file and a test that is in it', () => {
  const proofs = rows(between('proofs'));
  assert.ok(proofs.length >= 10);
  for (const [, proof] of proofs) {
    const file = codes(proof)[0];
    if (privateAbsent(file)) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const names = codes(proof).slice(1);
    assert.ok(names.length, `no test named in: ${proof}`);
    for (const name of names) assert.ok(text.includes(name.replace(/'/g, "\\'")) || text.includes(name), `"${name}" not found in ${file}`);
  }
});

test('CA-25 every test named in the document, proofs and limits, is declared by a test() call', () => {
  const declared = (file, name) => {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    return [name, name.replace(/'/g, "\\'")].some((n) => ['\'', '"', '`'].some((q) => text.includes(`test(${q}${n}${q}`)));
  };
  for (const [, proof] of rows(between('proofs'))) {
    const [file, ...names] = codes(proof);
    if (!/\.test\.m?js$/.test(file) || privateAbsent(file)) continue;
    for (const name of names) assert.ok(declared(file, name), `"${name}" is not a test() of ${file}`);
  }
  const limits = doc.split(/^## /m).find((s) => s.startsWith('Limits'));
  const named = [...limits.matchAll(/Test: `([^`]+)`/g)].map((m) => m[1]);
  assert.ok(named.length >= 1, 'the limits name no test');
  for (const name of named) assert.ok(declared('skills/lsh-sync/test/pii-filter.test.js', name), `limit test "${name}" is not a test() of pii-filter.test.js`);
});

test('CA-25 SKILL.md names scrub() as the title filter, not redact()', () => {
  const skill = fs.readFileSync(path.join(root, 'skills', 'lsh-sync', 'SKILL.md'), 'utf8');
  const line = skill.split(/\r?\n/).find((l) => l.startsWith('| `mission.started`'));
  assert.ok(line && line.includes('`scrub()`') && !line.includes('`redact()`'), line);
});
