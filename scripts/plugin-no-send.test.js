'use strict';
// The plugin sends nothing by default: the hosted dashboard is not open, lsh-sync is off until an explicit `link`.
// Static: only two shipped scripts may touch the network (lsh-sync's fetch to the linked endpoint, lsh-cost's
// local OTLP listener), and lsh-sync has no endpoint written in its code. Runtime: without a link, lsh-sync opens no connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const ROOT = path.join(__dirname, '..');
const marketplace = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'));
const shipped = marketplace.plugins.find((p) => p.name === 'leashr').skills.map((p) => p.slice('./skills/'.length));
const NETWORK = /\bfetch\(|(?:require\s*\(|import\s*\(|\bfrom\s)\s*['"`](?:node:)?(?:http|https|http2|net|tls|dgram|dns|dns\/promises)['"`]|\b(?:curl|wget|ncat|telnet|scp)\b|Invoke-WebRequest|XMLHttpRequest|WebSocket/g;
// effect.js only names network tools to classify them (no call); judge.js is the opt-in autopilot judge ("judge" in
// rules.json and a key in the environment, skills/lsh-rules/test/autopilot.test.js CA-27: no key, no call).
const ALLOWED = {
  'lsh-sync/scripts/sync.js': ['fetch('],
  'lsh-cost/scripts/collector.js': ["require('node:http'"],
  'lsh-rules/scripts/effect.js': ['scp', 'ncat', 'telnet', 'XMLHttpRequest', 'WebSocket', 'curl', 'wget'],
  'lsh-rules/scripts/judge.js': ['fetch('],
};
const SYNC = path.join(ROOT, 'skills', 'lsh-sync', 'scripts', 'sync.js');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'test' ? [] : jsFiles(file);
    return /\.(?:c|m)?js$/.test(e.name) ? [file] : [];
  });
}

test('only lsh-sync (fetch) and the local lsh-cost collector (listener) touch the network in the shipped skills', () => {
  const found = {};
  for (const name of shipped) {
    for (const file of jsFiles(path.join(ROOT, 'skills', name))) {
      const hits = fs.readFileSync(file, 'utf8').match(NETWORK);
      if (hits) found[path.relative(path.join(ROOT, 'skills'), file).replace(/\\/g, '/')] = [...new Set(hits)];
    }
  }
  assert.deepEqual(found, ALLOWED);
  const collector = fs.readFileSync(path.join(ROOT, 'skills', 'lsh-cost', 'scripts', 'collector.js'), 'utf8');
  assert.doesNotMatch(collector, /http\.(?:request|get)\(/, 'the collector serves, it never sends');
  assert.match(collector, /host: '127\.0\.0\.1'/, 'the collector listens on loopback by default');
});

test('lsh-sync has no endpoint in its code: the address comes from link --endpoint only', () => {
  const code = fs.readFileSync(SYNC, 'utf8');
  assert.doesNotMatch(code, /https?:\/\/[\w[]/);
  assert.match(code, /fetch\(`\$\{link\.endpoint\}\/api\/v1\/events`/);
});

test('without link, lsh-sync status, push and unlink open no connection and send nothing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-nosend-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-nosend-project-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const journal = path.join(project, '.mission', 'events', '2026-11-28.jsonl');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, `${JSON.stringify({ ts: '2026-11-28T10:00:00.000Z', type: 'mission.started', mission: 'm', title: 't' })}\n`);
  const traps = [[net, 'connect'], [net, 'createConnection'], [tls, 'connect'], [globalThis, 'fetch']];
  const originals = traps.map(([o, k]) => o[k]);
  let attempts = 0;
  for (const [o, k] of traps) o[k] = () => { attempts += 1; throw new Error('network forbidden'); };
  try {
    const { run, EXIT } = require(SYNC);
    const out = [];
    const io = { env: {}, stdinIsTTY: false, readStdin: async () => '', stdout: (t) => out.push(t), stderr: (t) => out.push(t) };
    assert.equal(await run(['status', '--dir', project], io), EXIT.ok);
    assert.match(out.join(''), /not linked/);
    assert.equal(await run(['push', '--dir', project], io), EXIT.usage);
    assert.equal(await run(['unlink', '--dir', project], io), EXIT.ok);
    assert.equal(await run(['link', '--dir', project], io), EXIT.usage, 'link without --endpoint stops before reading a token');
    assert.equal(attempts, 0);
    assert.ok(!fs.existsSync(path.join(home, '.leashr')), 'no credentials written');
    assert.ok(!fs.existsSync(path.join(project, '.leashr')), 'no cursor written');
  } finally {
    traps.forEach(([o, k], i) => { o[k] = originals[i]; });
    Object.assign(process.env, saved);
    for (const dir of [home, project]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
