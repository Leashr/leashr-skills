'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mergedResourceAttributes } = require('../scripts/mission.js');
const { parseResourceAttributes, FIELDS, readProjectEvents } = require('../scripts/events.js');

const MISSION = path.join(__dirname, '..', 'scripts', 'mission.js');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-mission-'));
  created.push(dir);
  return dir;
}

function cli(dir, args, { env = {}, input } = {}) {
  return spawnSync(process.execPath, [MISSION, ...args, '--dir', dir], {
    encoding: 'utf8',
    input,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
  });
}

function events(dir) {
  return readProjectEvents(dir).events;
}

test('start, show and end emit mission.started and mission.ended', () => {
  const dir = project();
  const started = cli(dir, ['start', 'billing-fix', '--title', 'Fix billing']);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /export OTEL_RESOURCE_ATTRIBUTES="leashr\.mission=billing-fix"/);
  assert.match(started.stdout, /\$env:OTEL_RESOURCE_ATTRIBUTES = "leashr\.mission=billing-fix"/);
  const shown = cli(dir, ['show']);
  assert.match(shown.stdout, /Mission: billing-fix \(Fix billing\)/);
  assert.match(shown.stdout, /WARNING/);
  const ended = cli(dir, ['end', '--note', 'merged']);
  assert.equal(ended.status, 0, ended.stderr);
  const [first, second] = events(dir);
  assert.equal(first.type, 'mission.started');
  assert.equal(second.type, 'mission.ended');
  assert.equal(second.mission, 'billing-fix');
  assert.equal(second.note, 'merged');
  for (const field of FIELDS) assert.ok(field in first && field in second, `missing ${field}`);
  assert.match(cli(dir, ['show']).stdout, /No current mission/);
});

test('invalid slugs are refused because they would break OTEL_RESOURCE_ATTRIBUTES', () => {
  const dir = project();
  for (const slug of ['Has Space', 'a,b', 'x=y', '', 'UPPER']) {
    const result = cli(dir, ['start', slug]);
    assert.equal(result.status, 1, slug);
  }
  assert.deepEqual(events(dir), []);
});

test('a second mission needs --switch, which ends the first one', () => {
  const dir = project();
  cli(dir, ['start', 'one']);
  assert.equal(cli(dir, ['start', 'two']).status, 1);
  assert.equal(cli(dir, ['start', 'two', '--switch']).status, 0);
  assert.deepEqual(events(dir).map((e) => `${e.type}:${e.mission}`), ['mission.started:one', 'mission.ended:one', 'mission.started:two']);
});

test('env keeps other resource attributes', () => {
  const dir = project();
  cli(dir, ['start', 'alpha']);
  const result = cli(dir, ['env', '--shell', 'powershell'], { env: { OTEL_RESOURCE_ATTRIBUTES: 'team=core,leashr.mission=old' } });
  assert.equal(result.stdout.trim(), '$env:OTEL_RESOURCE_ATTRIBUTES = "team=core,leashr.mission=alpha"');
  assert.deepEqual(parseResourceAttributes(mergedResourceAttributes('a=1,leashr.mission=x', null)), { a: '1' });
});

test('--claude-local-settings merges into settings.local.json and end removes only the mission', () => {
  const dir = project();
  const file = path.join(dir, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, env: { OTEL_RESOURCE_ATTRIBUTES: 'team=core', FOO: 'bar' } }));
  assert.equal(cli(dir, ['start', 'alpha', '--claude-local-settings']).status, 0);
  let settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(settings.env.OTEL_RESOURCE_ATTRIBUTES, 'team=core,leashr.mission=alpha');
  assert.deepEqual(settings.permissions, { allow: ['Bash(ls)'] });
  assert.equal(settings.env.FOO, 'bar');
  assert.doesNotMatch(cli(dir, ['show']).stdout, /WARNING/);
  cli(dir, ['end']);
  settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(settings.env.OTEL_RESOURCE_ATTRIBUTES, 'team=core');
  assert.equal(settings.env.FOO, 'bar');
});

test('session-start links each new session (startup, clear, resume) to the mission', () => {
  const dir = project();
  cli(dir, ['start', 'alpha']);
  for (const [session, source] of [['s1', 'startup'], ['s2', 'clear'], ['s2', 'resume'], ['s1', 'resume']]) {
    const result = cli(dir, ['session-start'], { input: JSON.stringify({ session_id: session, source, hook_event_name: 'SessionStart' }) });
    assert.equal(result.status, 0);
  }
  const links = events(dir).filter((e) => e.type === 'mission.session');
  assert.deepEqual(links.map((e) => [e.session, e.session_source, e.mission, e.attribution]), [
    ['s1', 'startup', 'alpha', 'file'],
    ['s2', 'clear', 'alpha', 'file'],
  ]);
  assert.ok(fs.existsSync(path.join(dir, '.mission', 'sessions', 's1.json')), 'a resumed session keeps its first link (no second event)');
});

test('session-start prefers the launch-time mission and warns on mismatch', () => {
  const dir = project();
  cli(dir, ['start', 'alpha']);
  const result = cli(dir, ['session-start'], {
    input: JSON.stringify({ session_id: 's9', source: 'clear' }),
    env: { OTEL_RESOURCE_ATTRIBUTES: 'leashr.mission=old-one' },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /bound to mission old-one .* current mission is alpha/);
  const link = events(dir).find((e) => e.type === 'mission.session');
  assert.equal(link.mission, 'old-one');
  assert.equal(link.attribution, 'env');
});

test('session-start never blocks: bad input or no mission exits 0 without writing', () => {
  const dir = project();
  assert.equal(cli(dir, ['session-start'], { input: '{broken' }).status, 0);
  assert.equal(cli(dir, ['session-start'], { input: JSON.stringify({ session_id: 's1' }) }).status, 0);
  assert.deepEqual(events(dir), []);
});

test('components racing to bind one session agree on a single mission', async () => {
  const dir = project();
  cli(dir, ['start', 'alpha']);
  const input = JSON.stringify({ session_id: 'race', source: 'startup' });
  const runs = ['one', 'two', 'three', 'four', 'five', 'six'].map((name) => new Promise((resolve) => {
    const child = require('node:child_process').spawn(process.execPath, [MISSION, 'session-start', '--dir', dir], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OTEL_RESOURCE_ATTRIBUTES: `leashr.mission=m-${name}` },
    });
    child.on('close', resolve);
    child.stdin.end(input);
  }));
  await Promise.all(runs);
  const links = events(dir).filter((e) => e.type === 'mission.session');
  assert.equal(links.length, 1, 'one winner writes the event');
  const binding = JSON.parse(fs.readFileSync(path.join(dir, '.mission', 'sessions', 'race.json'), 'utf8'));
  assert.equal(binding.mission, links[0].mission);
  assert.equal(fs.readdirSync(path.join(dir, '.mission', 'sessions')).length, 1, 'no temporary file left');
});

test('end and show tell how many sessions stay on a mission', () => {
  const dir = project();
  cli(dir, ['start', 'alpha']);
  cli(dir, ['session-start'], { input: JSON.stringify({ session_id: 's1', source: 'startup' }) });
  const switched = cli(dir, ['start', 'beta', '--switch']);
  assert.match(switched.stdout, /1 session\(s\) are bound to alpha/);
  assert.match(cli(dir, ['show']).stdout, /Sessions still bound to another mission: 1 \(alpha\)/);
});
