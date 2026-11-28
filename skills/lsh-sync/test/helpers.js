'use strict';
// Test helpers of lsh-sync: temporary HOME, fake journal, fake host (local HTTP server).
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const created = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

// HOME (and USERPROFILE on Windows) point to a temporary folder: ~/.leashr/credentials is written there.
function isolateHome() {
  const home = tempDir('lsh-sync-home-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return home;
}

// Fake token generated at run time: no token is written to the repository.
const fakeToken = () => `lsh_${crypto.randomBytes(32).toString('base64url')}`;

function writeJournal(project, day, events, { trailingNewline = true } = {}) {
  const file = path.join(project, '.mission', 'events', `${day}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = events.map((e) => JSON.stringify(e)).join('\n');
  fs.appendFileSync(file, text + (trailingNewline && events.length ? '\n' : ''));
  return file;
}

// Fake host. mode(i, req) gives the behaviour of call i: 'ok', an HTTP status, 'drop' (closes after reading the body), 'hang'.
async function fakeHost(mode = () => 'ok') {
  const host = { calls: 0, requests: [], ids: new Set(), raw: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const i = host.calls++;
      const behaviour = mode(i, req);
      host.raw.push(raw);
      let body = null;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {}
      host.requests.push({ authorization: req.headers.authorization, url: req.url, body, behaviour });
      if (behaviour === 'drop') return req.socket.destroy();
      if (behaviour === 'hang') return;
      if (typeof behaviour === 'number') {
        res.writeHead(behaviour, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: `HTTP ${behaviour}`, index: behaviour === 400 ? 0 : null }));
      }
      let accepted = 0;
      for (const e of (body && body.events) || []) {
        if (!host.ids.has(e.event_id)) accepted += 1;
        host.ids.add(e.event_id);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted, duplicates: body.events.length - accepted }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  host.endpoint = `http://127.0.0.1:${server.address().port}`;
  host.close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  host.sent = () => host.requests.filter((r) => r.behaviour === 'ok').flatMap((r) => r.body.events);
  return host;
}

function io(input = '') {
  const out = { stdout: '', stderr: '' };
  return {
    out,
    env: process.env,
    stdinIsTTY: false,
    readStdin: async () => input,
    stdout: (t) => (out.stdout += t),
    stderr: (t) => (out.stderr += t),
  };
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

module.exports = { tempDir, cleanup, isolateHome, fakeToken, writeJournal, fakeHost, io, sha };
