'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { body, check } = require('../scripts/pr.js');
const { sha256 } = require('../../lsh-prd/scripts/prd.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'pr.js');
const PRD = `---
status: approved
---

# Slugify titles

## Goal

Titles become URL slugs for the blog.

## Out of scope

- Unicode.

## Acceptance criteria

- **CA-01** \`slugify("Hello World")\` returns \`hello-world\`. Verify: \`node --test\`
- **CA-02** Readme documents it in 3 lines at most. Verify: manual, read README.md

## Phases

| Phase | Criteria | Tier |
|---|---|---|
| P1 All | CA-01, CA-02 | standard |
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-pr-'));
  const prdFile = path.join(dir, 'prd.md');
  fs.writeFileSync(prdFile, PRD);
  const proof = {
    prd_sha256: sha256(PRD), ran_at: '2026-11-26T10:00:00.000Z', summary: { pass: 1, fail: 0, unproved: 1, denied: 0 },
    results: [{ id: 'CA-01', status: 'pass', command: 'node --test', exit: 0 }, { id: 'CA-02', status: 'unproved', command: null, reason: 'manual check: read README.md' }],
  };
  const review = { verdict: 'human-review', model_verdict: 'merge', reasons: ['merge -> human-review: CA-02 unproved'], reviewer_model: 'claude-opus-5-5', author_model: 'claude-sonnet-5-5', head: 'abc1234', criteria: [{ id: 'CA-01', status: 'met' }, { id: 'CA-02', status: 'unproved' }], findings: [{ severity: 'minor', file: 'src/slug.js', line: 3, text: 'naming' }], flags: [] };
  return { dir, prdFile, proof, review };
}

test('the body leads with at most 5 reviewer lines, ticks only passing CA and links issues', () => {
  const { prdFile, proof, review, dir } = setup();
  const text = body({ prdFile, proof, review, issues: ['12'], closes: true, costUsd: 0.4213, costSource: 'claude -p total_cost_usd', date: '2026-11-26', cwd: dir });
  const lines = text.split('\n');
  assert.equal(lines[0], '## For the reviewer');
  assert.match(lines[1], /^Not mergeable yet: CA-02 unproved; review verdict human-review\.$/);
  assert.match(text, /^Updated 2026-11-26\.$/m);
  assert.match(text, /^Closes #12\.$/m);
  assert.match(text, /- \[x\] \*\*CA-01\*\* .*Evidence: pass, `node --test` exit 0; review: met\./);
  assert.match(text, /- \[ \] \*\*CA-02\*\* .*unproved: manual check: read README\.md/);
  assert.match(text, /PRD: `prd\.md` \(approved, sha256 [0-9a-f]{12}\)/);
  assert.match(text, /^0\.42 USD \(claude -p total_cost_usd\)\.$/m);
  assert.doesNotMatch(text, /Generated with/);
  assert.deepEqual(check(text, { prdFile, proof }), []);
});

test('mergeable only when every CA passes and the review says merge', () => {
  const { prdFile, proof, review, dir } = setup();
  const allPass = { ...proof, summary: { pass: 2, fail: 0, unproved: 0, denied: 0 }, results: [proof.results[0], { id: 'CA-02', status: 'pass', command: 'node --test', exit: 0 }] };
  const text = body({ prdFile, proof: allPass, review: { ...review, verdict: 'merge', reasons: [] }, cwd: dir });
  assert.match(text.split('\n')[1], /^Mergeable: every CA passes/);
  assert.match(body({ prdFile, proof: allPass, cwd: dir }).split('\n')[1], /no independent review yet/);
  assert.match(body({ prdFile, cwd: dir }), /^Not measured\.$/m);
  assert.match(body({ prdFile, cwd: dir }).split('\n')[1], /CA-01, CA-02 not run/);
});

test('a stale proof, a zero cost and a broken PRD are refused', () => {
  const { prdFile, proof, dir } = setup();
  assert.throws(() => body({ prdFile, proof: { ...proof, prd_sha256: 'f'.repeat(64) }, cwd: dir }), /another version of the PRD/);
  assert.throws(() => body({ prdFile, costUsd: 0, cwd: dir }), /positive measure/);
  fs.writeFileSync(prdFile, PRD.replace('## Goal', '## Aim'));
  assert.throws(() => body({ prdFile, cwd: dir }), /does not lint/);
});

test('check catches a forged tick, a long header, a missing CA, a missing date and a 0 USD cost', () => {
  const { prdFile, proof, dir } = setup();
  const good = body({ prdFile, proof, cwd: dir, date: '2026-11-26' });
  const forged = good.replace('- [ ] **CA-02**', '- [x] **CA-02**');
  assert.ok(check(forged, { prdFile, proof }).some((e) => /CA-02 is ticked without a passing proof/.test(e)));
  const long = good.replace('## For the reviewer\n', '## For the reviewer\na\nb\nc\nd\ne\n');
  assert.ok(check(long, { prdFile, proof }).some((e) => /lines \(5 at most\)/.test(e)));
  assert.ok(check(good.replace(/^.*\*\*CA-01\*\*.*$/m, ''), { prdFile, proof }).some((e) => /CA-01 is missing/.test(e)));
  assert.ok(check(good.replace(/^Updated .*$/m, ''), { prdFile, proof }).some((e) => /Updated/.test(e)));
  assert.ok(check(good.replace('Not measured.', '0.00 USD.'), { prdFile, proof }).some((e) => /0 USD/.test(e)));
});

test('CLI: body to a file, check, record of the opened PR in the journal', () => {
  const { prdFile, proof, dir } = setup();
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(proof));
  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
  const b = run(['body', '--prd', prdFile, '--proof', 'proof.json', '--issue', '#7,8', '--out', 'body.md']);
  assert.equal(b.status, 0, b.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'body.md'), 'utf8'), /^Refs #7, #8\.$/m);
  assert.equal(run(['check', 'body.md', '--prd', prdFile, '--proof', 'proof.json']).status, 0);
  const r = run(['record', '--url', 'https://github.com/acme/app/pull/42']);
  assert.equal(r.status, 0, r.stderr);
  const day = fs.readdirSync(path.join(dir, '.mission', 'events'))[0];
  const ev = JSON.parse(fs.readFileSync(path.join(dir, '.mission', 'events', day), 'utf8').trim());
  assert.equal(ev.type, 'pr.opened');
  assert.equal(ev.pr, 42);
  assert.equal(run(['record', '--url', 'https://github.com/acme/app/issues/42']).status, 2);
});
