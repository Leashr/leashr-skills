'use strict';
// CA-20 (a private spec, #86): nothing but wire format v1 leaves the machine, and nothing at all without link.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const { run, EXIT } = require('../scripts/sync.js');
const { tempDir, cleanup, isolateHome, fakeToken, writeJournal, fakeHost, io } = require('./helpers.js');

test.beforeEach(() => isolateHome());
test.afterEach(() => cleanup());

// Sensitive values generated at run time (no fake secret in the repository).
const rand = (n) => crypto.randomBytes(n).toString('hex');
const secrets = {
  email: `dev-${rand(4)}@example.invalid`,
  account: crypto.randomUUID(),
  org: crypto.randomUUID(),
  prompt: `prompt-${rand(8)}`,
  ghp: `ghp_${crypto.randomBytes(27).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(36, 'x').slice(0, 36)}`,
  reason: `raison-${rand(6)}`,
  note: `note-${rand(6)}`,
  toolUse: `toolu_${rand(10)}`,
  unknown: `inconnu-${rand(6)}`,
};

function sensitiveJournal(project) {
  const base = { ts: '2026-11-24T10:00:00.000Z', mission: 'alpha', session: 's1', agent: 'main', source: 'otel' };
  writeJournal(project, '2026-11-24', [
    { ...base, type: 'mission.started', source: 'lsh-mission', title: `deploy with ${secrets.ghp}`, prompt: secrets.prompt },
    {
      ...base, type: 'cost.request', model: 'claude-opus-5-5', tokens_in: 1, tokens_out: 1, cost_usd_est: 0.001, request_id: 'r1',
      'user.email': secrets.email, 'user.account_uuid': secrets.account, 'organization.id': secrets.org, prompt: secrets.prompt, champ_inconnu: secrets.unknown,
    },
    {
      ...base, type: 'guard.denied', source: 'lsh-rules', tool: 'Bash', tool_kind: 'shell', rule: 'deny-git-force-push', decision: 'deny', decided_by: 'rule',
      target: `git push https://x:${secrets.ghp}@github.com/o/r --force`, reason: secrets.reason, tool_use_id: secrets.toolUse, duration_ms: 1.2,
    },
    {
      ...base, type: 'cap.denied', source: 'lsh-cap', tool: 'Bash', hook: 'PreToolUse', rule: 'mission_cap', decision: 'deny', decided_by: 'cap', scope: 'mission',
      target: `curl -H "Authorization: Bearer ${secrets.ghp}"`, reason: secrets.reason, tool_use_id: secrets.toolUse, mission_spent_usd: 2.5, day_spent_usd: 3, duration_ms: 0.4,
    },
    { ...base, type: 'mission.ended', source: 'lsh-mission', started_at: '2026-11-24T09:00:00.000Z', note: secrets.note },
  ]);
}

test('CA-20 no sensitive name or value in the bytes sent', async () => {
  const host = await fakeHost();
  try {
    const project = tempDir('lsh-sync-repo-');
    assert.equal(await run(['link', '--endpoint', host.endpoint, '--dir', project], io(`${fakeToken()}\n`)), EXIT.ok);
    sensitiveJournal(project);
    assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
    const bytes = Buffer.concat(host.raw).toString('utf8');
    assert.equal(host.sent().length, 5, 'the 5 events are sent, filtered');
    for (const name of ['user.email', 'user.account_uuid', 'organization.id', 'prompt', 'target', 'reason', 'note', 'tool_use_id', 'champ_inconnu', 'cost_usd_est', 'slug']) {
      assert.ok(!bytes.includes(`"${name}"`), `field ${name} sent`);
    }
    for (const [label, value] of Object.entries(secrets)) assert.ok(!bytes.includes(value), `value ${label} sent`);
    assert.match(bytes, /\[REDACTED\]/, 'the title is masked by scrub');
  } finally {
    await host.close();
  }
});

test('CA-20 without link, push opens no network connection', async () => {
  const project = tempDir('lsh-sync-repo-');
  sensitiveJournal(project);
  const opened = [];
  const traps = [[net, 'connect'], [net, 'createConnection'], [tls, 'connect'], [globalThis, 'fetch']];
  const saved = traps.map(([obj, key]) => obj[key]);
  for (const [obj, key] of traps) obj[key] = (...args) => {
    opened.push(key);
    throw new Error('network forbidden in this test');
  };
  try {
    const t = io();
    assert.equal(await run(['push', '--dir', project], t), EXIT.usage);
    assert.match(t.out.stderr, /no link/);
    assert.equal(await run(['status', '--dir', project], io()), EXIT.ok);
  } finally {
    traps.forEach(([obj, key], i) => (obj[key] = saved[i]));
  }
  assert.deepEqual(opened, []);
});
