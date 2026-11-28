'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { MAX_PHASE_ATTEMPTS, MAX_REVIEW_ROUNDS } = require('../scripts/ship.js');
const { sha256 } = require('../../lsh-prd/scripts/prd.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ship.js');
const PRD = `---
status: draft
---

# Slugify

## Goal

Slugs.

## Out of scope

- Unicode.

## Acceptance criteria

- **CA-01** \`slugify("A B")\` returns \`a-b\`. Verify: \`node --test\`
- **CA-02** README has a Usage section of 3 lines at most. Verify: \`node check-readme.js\`

## Phases

| Phase | Criteria | Tier |
|---|---|---|
| P1 Function | CA-01 | standard |
| P2 Docs | CA-02 | fast |

## Open questions

1. Keep digits? (default: yes)
`;

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-ship-'));
  fs.mkdirSync(path.join(dir, 'specs'));
  return dir;
}
const ship = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
const state = (dir, slug = 'slugify') => JSON.parse(fs.readFileSync(path.join(dir, '.ship', slug, 'state.json'), 'utf8'));
const proofFile = (dir, scope, { fail = 0, sha = null } = {}) => {
  const file = path.join(dir, `proof-${scope}-${fail}.json`);
  const prd = fs.readFileSync(path.join(dir, 'specs', 'slugify.md'), 'utf8');
  fs.writeFileSync(file, JSON.stringify({ prd_sha256: sha || sha256(prd), scope, summary: { pass: fail ? 0 : 1, fail, unproved: 0, denied: 0 } }));
  return path.basename(file);
};
const reviewFile = (dir, verdict) => {
  const file = path.join(dir, `review-${verdict}.json`);
  fs.writeFileSync(file, JSON.stringify({ verdict }));
  return path.basename(file);
};

function approved() {
  const dir = project();
  assert.equal(ship(dir, 'init', 'slugify', '--source', '#12', '--author-model', 'claude-sonnet-5-5').status, 0);
  fs.writeFileSync(path.join(dir, 'specs', 'slugify.md'), PRD);
  assert.equal(ship(dir, 'scoped', 'slugify').status, 0);
  const a = ship(dir, 'approve', 'slugify', '--by', 'user');
  assert.equal(a.status, 0, a.stderr);
  return dir;
}

test('full happy path: scoping, gate 1, two phases, review, PR, gate 2, done, with one journal event per transition', () => {
  const dir = approved();
  assert.equal(state(dir).stage, 'building');
  assert.equal(state(dir).phase, 'P1');
  assert.match(fs.readFileSync(path.join(dir, 'specs', 'slugify.md'), 'utf8'), /status: approved/);
  const next = JSON.parse(ship(dir, 'next', 'slugify', '--json').stdout).next;
  assert.match(next, /Build P1 "P1 Function" \(CA-01\) at tier standard, attempt 1\/5/);
  assert.equal(ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P1')).status, 0);
  assert.equal(state(dir).phase, 'P2');
  assert.equal(ship(dir, 'phase-result', 'slugify', 'P2', '--proof', proofFile(dir, 'P2')).status, 0);
  assert.equal(state(dir).stage, 'reviewing');
  const reviewing = ship(dir, 'next', 'slugify').stdout;
  assert.match(reviewing, /with model opus \(the code was written by sonnet, haiku, claude-sonnet-5-5\)/, 'P1 standard, P2 fast, orchestrator Sonnet: only Opus is free');
  assert.match(reviewing, /--author-model sonnet,haiku,claude-sonnet-5-5 /);
  assert.equal(ship(dir, 'review-result', 'slugify', '--review', reviewFile(dir, 'merge')).status, 0);
  assert.equal(state(dir).stage, 'pr');
  assert.match(ship(dir, 'next', 'slugify').stdout, /no git remote, so there is nothing to push: run .*ship\.js" pr-opened slugify --local now/);
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['remote', 'add', 'origin', 'https://example.invalid/a/b.git'], { cwd: dir });
  assert.match(ship(dir, 'next', 'slugify').stdout, /ask before pushing.*gh pr create --draft --base main --head feat\/slugify/);
  assert.equal(ship(dir, 'pr-opened', 'slugify', '--url', 'https://github.com/a/b/pull/3').status, 0);
  assert.match(ship(dir, 'next', 'slugify').stdout, /GATE 2.*never run a merge command/);
  assert.equal(ship(dir, 'merged', 'slugify').status, 0);
  assert.equal(state(dir).stage, 'done');
  const day = fs.readdirSync(path.join(dir, '.mission', 'events'))[0];
  const stages = fs.readFileSync(path.join(dir, '.mission', 'events', day), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'ship.stage').map((e) => e.stage);
  assert.deepEqual(stages, ['awaiting-approval', 'building', 'building', 'reviewing', 'pr', 'awaiting-merge', 'done']);
});

test('gate 1: approve needs --by, the awaiting stage and a PRD whose questions have defaults', () => {
  const dir = project();
  ship(dir, 'init', 'slugify');
  fs.writeFileSync(path.join(dir, 'specs', 'slugify.md'), PRD.replace(' (default: yes)', ''));
  assert.equal(ship(dir, 'approve', 'slugify', '--by', 'user').status, 1, 'not at awaiting-approval');
  assert.match(ship(dir, 'scoped', 'slugify').stderr, /open question 1 has no "\(default/);
  fs.writeFileSync(path.join(dir, 'specs', 'slugify.md'), PRD);
  assert.equal(ship(dir, 'scoped', 'slugify').status, 0);
  assert.equal(ship(dir, 'approve', 'slugify').status, 2);
  assert.match(ship(dir, 'next', 'slugify').stdout, /GATE 1.*STOP/);
});

test('a PRD edited after approval sends the run back to gate 1', () => {
  const dir = approved();
  fs.appendFileSync(path.join(dir, 'specs', 'slugify.md'), '\nOne more line.\n');
  const r = ship(dir, 'next', 'slugify');
  assert.match(r.stdout, /awaiting-approval P1 \(the PRD changed after approval: back to gate 1\)/);
  assert.equal(state(dir).prd_sha256, null);
  assert.match(ship(dir, 'phase-result', 'slugify', 'P1', '--proof', 'x.json').stderr, /stage awaiting-approval/);
  assert.equal(ship(dir, 'approve', 'slugify', '--by', 'user').status, 0);
  assert.equal(state(dir).phase, 'P1');
  assert.equal(state(dir).prd_sha256, sha256(fs.readFileSync(path.join(dir, 'specs', 'slugify.md'), 'utf8')));
});

test('a failing phase is retried, then blocked after the bound; unblock resets the attempts', () => {
  const dir = approved();
  for (let i = 1; i < MAX_PHASE_ATTEMPTS; i++) {
    assert.equal(ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P1', { fail: 1 })).status, 0);
    assert.equal(state(dir).attempts.P1, i);
    assert.equal(state(dir).stage, 'building');
  }
  ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P1', { fail: 1 }));
  assert.equal(state(dir).stage, 'blocked');
  assert.match(state(dir).blocked_reason, /P1 still fails after 5 attempts/);
  assert.match(ship(dir, 'next', 'slugify').stdout, /BLOCKED.*STOP/);
  assert.equal(ship(dir, 'unblock', 'slugify').status, 0);
  assert.equal(state(dir).stage, 'building');
  assert.equal(state(dir).attempts.P1, undefined);
});

test('a proof of the wrong phase or of another PRD version is refused', () => {
  const dir = approved();
  assert.match(ship(dir, 'phase-result', 'slugify', 'P2', '--proof', proofFile(dir, 'P2')).stderr, /current phase is P1/);
  assert.match(ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P2')).stderr, /covers P2, not P1/);
  assert.match(ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P1', { sha: 'f'.repeat(64) })).stderr, /another version of the PRD/);
});

test('review rounds are bounded: fix goes to fixing, the last round ends in a PR for human review', () => {
  const dir = approved();
  ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P1'));
  ship(dir, 'phase-result', 'slugify', 'P2', '--proof', proofFile(dir, 'P2'));
  for (let round = 1; round < MAX_REVIEW_ROUNDS; round++) {
    assert.equal(ship(dir, 'review-result', 'slugify', '--review', reviewFile(dir, 'fix')).status, 0);
    assert.equal(state(dir).stage, 'fixing');
    assert.match(ship(dir, 'next', 'slugify').stdout, new RegExp(`round ${round}/${MAX_REVIEW_ROUNDS}`));
    assert.equal(ship(dir, 'fix-result', 'slugify', '--proof', proofFile(dir, 'all')).status, 0);
    assert.equal(state(dir).stage, 'reviewing');
  }
  ship(dir, 'review-result', 'slugify', '--review', reviewFile(dir, 'fix'));
  assert.equal(state(dir).stage, 'pr');
  assert.equal(state(dir).review_verdict, 'human-review');
  assert.equal(ship(dir, 'review-result', 'slugify', '--review', reviewFile(dir, 'merge')).status, 1, 'no review outside the reviewing stage');
});

test('resume after a kill: the state on disk gives the same stage and step; a corrupted state is refused untouched', () => {
  const dir = approved();
  ship(dir, 'phase-result', 'slugify', 'P1', '--proof', proofFile(dir, 'P1'));
  const before = ship(dir, 'next', 'slugify', '--json').stdout;
  assert.equal(JSON.parse(before).phase, 'P2');
  assert.equal(ship(dir, 'next', 'slugify', '--json').stdout, before, 'next is read-only');
  const file = path.join(dir, '.ship', 'slugify', 'state.json');
  for (const broken of ['{not json', JSON.stringify({ ...state(dir), extra: 1 }), JSON.stringify({ ...state(dir), version: 2 })]) {
    fs.writeFileSync(file, broken);
    const r = ship(dir, 'next', 'slugify');
    assert.equal(r.status, 2, r.stdout);
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
  }
});

test('init refuses a bad slug or a second run; block masks secrets in the reason', () => {
  const dir = project();
  assert.equal(ship(dir, 'init', 'Bad Slug').status, 2);
  assert.equal(ship(dir, 'init', 'slugify').status, 0);
  assert.equal(ship(dir, 'init', 'slugify').status, 1);
  const token = ['ghp', 'C'.repeat(36)].join('_');
  assert.equal(ship(dir, 'block', 'slugify', '--reason', `CI needs ${token}`).status, 0);
  assert.ok(!JSON.stringify(state(dir)).includes(token));
  assert.equal(ship(dir, 'unblock', 'slugify').status, 0);
  assert.equal(state(dir).stage, 'scoping');
  assert.equal(ship(dir, 'pr-opened', 'slugify', '--url', 'https://x/y/pull/1').status, 1);
});
