'use strict';
// CA-23 (a private spec, #86): every string of an outgoing event goes through the personal-data filter.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { scrub } = require('../scripts/privacy.js');
const { toWire, run, EXIT } = require('../scripts/sync.js');
const { tempDir, cleanup, isolateHome, fakeToken, writeJournal, fakeHost, io } = require('./helpers.js');

test.beforeEach(() => isolateHome());
test.afterEach(() => cleanup());

// Secrets generated at run time: no token-shaped value is written in the repository.
const alnum = (n) => crypto.randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n).padEnd(n, 'x');
const b64url = (n) => crypto.randomBytes(n).toString('base64url');
const tokens = {
  github: `ghp_${alnum(36)}`,
  githubPat: `github_pat_${alnum(40)}`,
  openai: `sk-${alnum(40)}`,
  slack: `xoxb-${alnum(24)}`,
  aws: `AKIA${alnum(16).toUpperCase()}`,
  leashr: fakeToken(),
  npm: `npm_${alnum(36)}`,
  google: `AIza${alnum(35)}`,
  jwt: `eyJ${b64url(12)}.eyJ${b64url(18)}.${b64url(20)}`,
};

test('CA-23 emails are masked', () => {
  for (const email of ['dev@example.invalid', 'Jane.Doe+tag@Mail.Example.invalid', 'a_b-c@sub.domain.example.invalid', 'x@y.zz']) {
    const out = scrub(`contact ${email}, thanks`);
    assert.ok(!out.includes(email), `${email} kept in ${out}`);
    assert.ok(!out.includes('@'), `@ kept in ${out}`);
  }
});

test('CA-23 limit cases: what is not an email stays', () => {
  for (const text of ['@scope/package', 'user@host', 'a @ b', 'see @mention', 'price @ 5', 'no-at-sign.example']) {
    assert.equal(scrub(text), text);
  }
});

test('CA-23 several emails, email at the edges, email in a URL', () => {
  assert.ok(!/@/.test(scrub('a@example.invalid;b@example.invalid')));
  assert.ok(!/@/.test(scrub('a@example.invalid')));
  assert.ok(!/@/.test(scrub('mailto:a@example.invalid?subject=x')));
  assert.ok(!/@/.test(scrub('"a@example.invalid"')));
});

test('CA-23 tokens of every known family are masked', () => {
  for (const [name, token] of Object.entries(tokens)) {
    for (const text of [token, `key=${token}`, `(${token})`, `Bearer ${token}`, `${token}.`, `x ${token} y`]) {
      assert.ok(!scrub(text).includes(token.slice(0, 16)), `${name} leaks in "${text}"`);
    }
  }
});

test('CA-23 credentials inside a URL are masked before the email rule runs', () => {
  const password = alnum(14);
  const out = scrub(`git clone https://deploy:${password}@github.example.invalid/o/r`);
  assert.ok(!out.includes(password), out);
});

test('CA-23 absolute paths containing a user name are masked, whatever the separators', () => {
  const paths = [
    'C:\\Users\\jdoe\\Desktop\\proj\\file.js',
    'c:/Users/jdoe/Desktop/proj',
    'C:\\Users\\jdoe',
    '/Users/jdoe/code/app',
    '/home/jdoe/.ssh/config',
    '/home/jdoe',
  ];
  for (const p of paths) {
    for (const text of [p, `open ${p} now`, `"${p}"`, `cwd=${p}`]) {
      const out = scrub(text);
      assert.ok(!out.includes('jdoe'), `"${text}" leaks: ${out}`);
    }
  }
});

test('CA-23 a user name with a space is masked whole, the rest of the path keeps its shape', () => {
  for (const text of ['C:\\Users\\Jean Dupont\\app', 'open C:\\Users\\Jean Dupont\\Desktop\\x now', '/home/Jean Dupont/code', '"C:\\Users\\Jean Dupont"', 'cwd=C:\\Users\\Jean Dupont']) {
    const out = scrub(text);
    assert.ok(!/Jean|Dupont/.test(out), `"${text}" leaks: ${out}`);
  }
  assert.equal(scrub('open /home/jdoe now see /home/jdoe/x and more'), 'open [PATH] now see [PATH] and more');
  assert.equal(scrub('go C:\\Users\\Jean Dupont\\app then stop'), 'go [PATH] then stop');
});

test('CA-23 a spaced user name followed by punctuation is masked whole (colon, comma, dot, parenthesis)', () => {
  for (const text of ['C:\\Users\\Jean Dupont: merci', 'C:\\Users\\Jean Dupont, merci', 'see C:\\Users\\Jean Dupont. Then', '(C:\\Users\\Jean Dupont)', '/home/Jean Dupont; ok']) {
    assert.ok(!/Jean|Dupont/.test(scrub(text)), `"${text}" leaks: ${scrub(text)}`);
  }
});

test('CA-23 a spaced user name followed by spaces then punctuation is masked whole', () => {
  for (const text of ['fix /home/Jean Dupont : ok', 'C:\\Users\\Jean Dupont , merci', 'voir /Users/Jean Dupont  ; puis', 'fin /home/Jean Dupont ']) {
    assert.ok(!/Jean|Dupont/.test(scrub(text)), `"${text}" leaks: ${scrub(text)}`);
  }
  assert.equal(scrub('fix /home/Jean Dupont : ok'), 'fix [PATH] : ok');
});

test('CA-23 known limit: a spaced user name followed by plain words keeps the words after its first one', () => {
  assert.equal(scrub('open /home/Jean Dupont now see /tmp'), 'open [PATH] Dupont now see /tmp');
  assert.equal(scrub('open /home/jdoe now see /home/jdoe/x and more'), 'open [PATH] now see [PATH] and more');
});

test('CA-23 drive paths cross spaces, and the home folder match ignores case', () => {
  for (const text of ['D:\\Clients\\Dupont Martin\\contrat.pdf', 'open D:\\Clients\\Dupont Martin', 'c:\\users\\Jean Dupont\\app', 'C:\\USERS\\jdoe\\x', '/HOME/jdoe/x']) {
    assert.ok(!/Dupont|Martin|Jean|jdoe|contrat/.test(scrub(text)), `"${text}" leaks: ${scrub(text)}`);
  }
  assert.equal(scrub('"D:\\work\\app" then stop'), '"[PATH]" then stop');
});

test('CA-23 known limit: words after a user name at the end of the text are masked with it (no leak, text lost)', () => {
  assert.equal(scrub('fix /home/jdoe bug'), 'fix [PATH]');
});

test('CA-23 known limit: words after a user name are masked with it when punctuation or the end follows', () => {
  assert.equal(scrub('fix /home/jdoe bug'), 'fix [PATH]');
  assert.equal(scrub('fix /home/jdoe bug, merci'), 'fix [PATH]');
});

test('CA-23 a home path right after a colon is masked (cwd:/home/x, key:C:\\Users\\x)', () => {
  assert.equal(scrub('cwd:/home/jdoe/app'), 'cwd:[PATH]');
  assert.equal(scrub('cwd:/Users/jdoe'), 'cwd:[PATH]');
  assert.ok(!scrub('cwd:C:\\Users\\jdoe\\app').includes('jdoe'), scrub('cwd:C:\\Users\\jdoe\\app'));
  assert.equal(scrub('https://example.invalid/home/jdoe/page'), 'https://example.invalid/home/jdoe/page');
  assert.equal(scrub('http://localhost:3000/home/jdoe'), 'http://localhost:3000/home/jdoe');
});

test('CA-23 an address with a non-ASCII local part, an apostrophe or symbols is masked whole', () => {
  for (const text of ['écrire à josé@exemple.fr', 'léa.dupré@exemple.fr', "o'brien@exemple.fr", 'a!b#c$d&e*f=g?h^i`j{k}l~m@exemple.fr']) {
    assert.equal(scrub(text).replace(/^écrire à /, ''), '[EMAIL]', text);
  }
  assert.equal(scrub('écrire à josé@exemple.fr'), 'écrire à [EMAIL]');
});

test('CA-23 an address with a non-ASCII domain is masked', () => {
  assert.equal(scrub('jean@café.fr'), '[EMAIL]');
  assert.equal(scrub('write to jean@café.fr now'), 'write to [EMAIL] now');
});

test('CA-23 file: URLs to a home directory are masked, http URLs stay', () => {
  for (const text of ['lire file:///home/jdoe/app', 'file:///Users/jdoe/x', 'file://C:/Users/jdoe/x', 'file:///C:/Users/jdoe', 'file:///D:/work/jdoe-client/app']) {
    assert.ok(!scrub(text).includes('jdoe'), `"${text}" leaks: ${scrub(text)}`);
  }
  assert.equal(scrub('https://example.invalid/home/jdoe/page'), 'https://example.invalid/home/jdoe/page');
});

test('CA-23 two emails stuck together leave no letter nor domain of either', () => {
  const out = scrub('a@b.cca@b.cc');
  assert.equal(out, '[EMAIL]');
  assert.equal(scrub('x@one.invalid y@two.invalid'), '[EMAIL] [EMAIL]');
});

test('CA-23 other Windows drive paths are masked, URLs and relative paths stay', () => {
  assert.ok(!scrub('D:\\work\\secret-client\\app').includes('secret-client'));
  assert.equal(scrub('https://example.invalid/home/jdoe/page'), 'https://example.invalid/home/jdoe/page');
  assert.equal(scrub('https://example.invalid/Users/42'), 'https://example.invalid/Users/42');
  assert.equal(scrub('src/lib/app.js'), 'src/lib/app.js');
  assert.equal(scrub('~/proj'), '~/proj');
  assert.equal(scrub('/usr/bin/node'), '/usr/bin/node');
});

test('CA-23 plain text, empty text and long text are unchanged or safe', () => {
  assert.equal(scrub(''), '');
  assert.equal(scrub('fix the login page'), 'fix the login page');
  assert.equal(scrub('deny-git-force-push'), 'deny-git-force-push');
  assert.equal(scrub('claude-opus-5-5'), 'claude-opus-5-5');
  const long = `${'ab '.repeat(5000)}a@example.invalid`;
  assert.ok(!scrub(long).includes('a@example'));
});

test('CA-23 scrub is idempotent', () => {
  const text = `a@example.invalid ${tokens.github} C:\\Users\\jdoe\\x`;
  assert.equal(scrub(scrub(text)), scrub(text));
});

test('CA-23 toWire masks every string field, not only the title', () => {
  const email = 'dev@example.invalid';
  const home = 'C:\\Users\\jdoe\\proj';
  const wire = toWire('{"x":1}', {
    type: 'guard.denied', ts: '2026-11-24T10:00:00.000Z',
    mission: `m-${email}`, session: home, agent: tokens.github, agent_id: 'a1', source: 'lsh-rules',
    tool: `Bash ${email}`, tool_kind: 'shell', rule: home, decision: 'deny', decided_by: tokens.openai, duration_ms: 1,
  });
  const text = JSON.stringify(wire);
  for (const leak of [email, 'jdoe', tokens.github.slice(0, 16), tokens.openai.slice(0, 16)]) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  const again = toWire('{"x":1}', { type: 'mission.session', ts: '2026-11-24T10:00:00.000Z' });
  assert.equal(wire.event_id, again.event_id, 'event_id depends on the raw line, not on the masked text');
});

test('CA-23 cost.request: model and request_id are masked too, numbers untouched', () => {
  const wire = toWire('{"y":1}', {
    type: 'cost.request', ts: '2026-11-24T10:00:00.000Z', model: 'm@example.invalid', request_id: tokens.github,
    tokens_in: 5, tokens_out: 7, cost_usd_est: 0.5,
  });
  assert.ok(!/example\.invalid|ghp_/.test(JSON.stringify(wire)));
  assert.equal(wire.tokens_in, 5);
  assert.equal(wire.cost_nusd, 500_000_000);
});

test('CA-23 title: an email straddling the 120-character cut is masked, not half-kept', () => {
  const title = `${'x'.repeat(110)} dev.person@example.invalid`;
  const wire = toWire('{"t":1}', { type: 'mission.started', ts: '2026-11-24T10:00:00.000Z', title });
  assert.ok(!wire.title.includes('dev.'), wire.title);
  assert.ok(wire.title.length <= 120);
});

test('CA-23 a value that grows once masked is checked against the column bound after masking', () => {
  const wire = toWire('{"z":1}', { type: 'mission.session', ts: '2026-11-24T10:00:00.000Z', mission: 'a@b.cc'.repeat(12) });
  assert.ok(wire === null || wire.mission.length <= 64);
});

test('CA-23 a value of 64 raw characters that exceeds 64 once masked is refused, not sent', () => {
  const mission = `${'a@b.cc '.repeat(9)}a`;
  assert.equal(mission.length, 64);
  assert.ok(scrub(mission).length > 64);
  assert.equal(toWire('{"z":2}', { type: 'mission.session', ts: '2026-11-24T10:00:00.000Z', mission }), null);
  const fits = toWire('{"z":3}', { type: 'mission.session', ts: '2026-11-24T10:00:00.000Z', mission: 'a@b.cc' });
  assert.equal(fits.mission, '[EMAIL]');
});

test('CA-23 end to end: the bytes received by the host carry no email, token or home path', async () => {
  const host = await fakeHost();
  try {
    const project = tempDir('lsh-sync-repo-');
    assert.equal(await run(['link', '--endpoint', host.endpoint, '--dir', project], io(`${fakeToken()}\n`)), EXIT.ok);
    const base = { ts: '2026-11-24T10:00:00.000Z', session: 's1', agent: 'main', source: 'lsh-rules' };
    writeJournal(project, '2026-11-24', [
      { ...base, type: 'mission.started', mission: 'alpha', title: 'mail dev@example.invalid from /home/jdoe/app' },
      { ...base, type: 'guard.denied', mission: 'beta-dev@example.invalid', tool: 'Bash', tool_kind: 'shell', rule: 'r', decision: 'deny', decided_by: 'rule', agent: 'C:\\Users\\jdoe\\x' },
      { ...base, type: 'mission.ended', mission: tokens.github, started_at: '2026-11-24T09:00:00.000Z' },
    ]);
    assert.equal(await run(['push', '--dir', project], io()), EXIT.ok);
    const bytes = Buffer.concat(host.raw).toString('utf8');
    assert.equal(host.sent().length, 3);
    for (const leak of ['dev@example', 'jdoe', tokens.github.slice(0, 16)]) assert.ok(!bytes.includes(leak), `${leak} sent`);
  } finally {
    await host.close();
  }
});
