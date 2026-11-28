'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseVersion, compareVersions, checkClaudeCode, checkNode, detectClaudeCode, claudeVersionFromDisk, findClaudeCode, claudeCodeReport, MATRIX } = require('../scripts/compat.js');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const INIT = path.join(SCRIPTS, 'init.js');
const CHECK = path.join(SCRIPTS, 'check.js');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-compat-'));
  created.push(dir);
  return dir;
};

function snapshot(dir) {
  const result = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) {
        result[`${rel}/`] = '';
        walk(full);
      } else result[rel] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return result;
}

// A fake `claude` executable: a node script behind a .cmd (Windows) or a shell wrapper.
function fakeClaude(body) {
  const dir = tempDir();
  const js = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(js, body);
  if (process.platform === 'win32') fs.writeFileSync(path.join(dir, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  else {
    fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  }
  return dir;
}
const envWithPath = (extra) => ({ ...process.env, PATH: `${extra}${path.delimiter}${process.env.PATH}` });

test('CA-01 parseVersion and compareVersions', () => {
  assert.deepEqual(parseVersion('2.1.310'), [2, 1, 310]);
  assert.deepEqual(parseVersion('2.1.310 (Claude Code)\n'), [2, 1, 310]);
  assert.deepEqual(parseVersion('v24.14.0'), [24, 14, 0]);
  for (const bad of ['', 'abc', null, undefined, 42, '2.1', '2.1.x']) assert.equal(parseVersion(bad), null, String(bad));
  assert.ok(compareVersions([2, 1, 9], [2, 1, 310]) < 0);
  assert.ok(compareVersions([2, 2, 0], [2, 1, 310]) > 0);
  assert.equal(compareVersions([2, 1, 310], [2, 1, 310]), 0);
});

test('CA-02 checkClaudeCode statuses', () => {
  const status = (v) => checkClaudeCode(v).status;
  assert.equal(status('2.1.310'), 'tested');
  assert.equal(status('2.1.310 (Claude Code)'), 'tested');
  assert.equal(status('2.1.311'), 'newer');
  assert.equal(status('2.2.0'), 'newer');
  assert.equal(status('3.0.0'), 'newer');
  assert.equal(status('2.1.309'), 'older');
  assert.equal(status('1.0.0'), 'older');
  assert.equal(status(null), 'unknown');
  assert.equal(status('garbage'), 'unknown');
  assert.equal(checkClaudeCode('2.1.310').warning, null);
});

test('CA-03 warning names the version, the proved one, and what is unverified', () => {
  for (const [version, word] of [['2.1.311', 'newer'], ['2.1.309', 'older'], [null, 'not detected']]) {
    const { warning } = checkClaudeCode(version);
    assert.ok(warning, version);
    assert.match(warning, new RegExp(MATRIX.claudeCode.tested.join('|').replace(/\./g, '\\.')));
    assert.match(warning, /hooks/);
    assert.match(warning, /statusline/);
    assert.match(warning, /check\.js/);
    assert.match(warning, new RegExp(word));
    if (version) assert.ok(warning.includes(version));
  }
});

test('CA-04 detectClaudeCode: injected runner, missing, failing, unreadable', () => {
  assert.equal(detectClaudeCode(() => ({ status: 0, stdout: '2.1.310 (Claude Code)\n' })), '2.1.310');
  assert.equal(detectClaudeCode(() => ({ error: new Error('ENOENT'), status: null })), null);
  assert.equal(detectClaudeCode(() => ({ status: 1, stdout: '2.1.310' })), null);
  assert.equal(detectClaudeCode(() => ({ status: 0, stdout: 'hello' })), null);
  assert.equal(detectClaudeCode(() => { throw new Error('boom'); }), null);
  let timeout;
  detectClaudeCode((cmd, args, options) => { timeout = (options || args).timeout; return { status: 0, stdout: '2.1.310' }; });
  assert.equal(timeout, 5000);
});

// An npm install: the shim on the PATH and the package next to it (Windows: claude.cmd; elsewhere a link into the package).
function npmClaude(version, { shimText = '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n' } = {}) {
  const dir = tempDir();
  const pkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version }));
  fs.writeFileSync(path.join(pkg, 'bin', 'claude.exe'), '');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), shimText);
  return { dir, bin: path.join(pkg, 'bin') };
}
const refuse = () => { throw new Error('claude was spawned'); };

test('I-01 findClaudeCode reads the version of an npm install from disk, without spawning claude', () => {
  const { dir, bin } = npmClaude('2.1.311');
  assert.equal(findClaudeCode({ env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, platform: 'win32', run: refuse }), '2.1.311');
  // the executable inside the package (native npm binary, or the target of a Unix symlink): package.json above it
  assert.equal(findClaudeCode({ env: { PATH: bin, PATHEXT: '.EXE' }, platform: 'win32', run: refuse }), '2.1.311');
  assert.equal(claudeVersionFromDisk({ env: { PATH: '' }, platform: 'win32' }), null);
});

test('I-01 findClaudeCode spawns claude when the first one on the PATH is not a readable npm install', () => {
  const other = npmClaude('2.1.310', { shimText: '@echo off\r\nnode other.js %*\r\n' });
  const real = npmClaude('2.1.310');
  // a shim that does not point to the package, first on the PATH: never skipped for the next one, claude --version decides
  const calls = [];
  const run = (...args) => { calls.push(args); return { status: 0, stdout: '2.1.312 (Claude Code)\n' }; };
  assert.equal(findClaudeCode({ env: { PATH: [other.dir, real.dir].join(path.delimiter), PATHEXT: '.CMD' }, platform: 'win32', run }), '2.1.312');
  assert.equal(calls.length, 1);
  const broken = npmClaude('not-a-version');
  assert.equal(findClaudeCode({ env: { PATH: broken.dir, PATHEXT: '.CMD' }, platform: 'win32', run }), '2.1.312');
  assert.equal(findClaudeCode({ env: { PATH: tempDir(), PATHEXT: '.CMD' }, platform: 'win32', run: () => ({ error: new Error('ENOENT') }) }), null);
});

test('CA-04 detectClaudeCode on the real claude, if installed', (t) => {
  const real = detectClaudeCode();
  if (real === null) return t.skip('claude not installed here: real detection NOT proved on this machine');
  assert.ok(parseVersion(real), real);
});

test('CA-05 init CLI prints the Claude Code line; init() does not call claude', () => {
  const claude = fakeClaude("console.log('2.1.311 (Claude Code)');\n");
  const dir = tempDir();
  const result = spawnSync(process.execPath, [INIT, '--target', dir, '--user-settings', path.join(dir, 'none.json')], { encoding: 'utf8', env: envWithPath(claude) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Claude Code 2\.1\.311: newer than the proved version/);
  assert.match(result.stdout, /not been verified/);

  const proved = fakeClaude("console.log('2.1.310 (Claude Code)');\n");
  const dir2 = tempDir();
  const ok = spawnSync(process.execPath, [INIT, '--target', dir2, '--user-settings', path.join(dir2, 'none.json')], { encoding: 'utf8', env: envWithPath(proved) });
  assert.match(ok.stdout, /Claude Code 2\.1\.310: proved/);
  assert.doesNotMatch(ok.stdout, /not been verified/);

  const failing = fakeClaude('process.exit(1);\n');
  const dir3 = tempDir();
  const bad = spawnSync(process.execPath, [INIT, '--target', dir3, '--user-settings', path.join(dir3, 'none.json')], { encoding: 'utf8', env: envWithPath(failing) });
  assert.equal(bad.status, 0, 'a warning never changes the exit code');
  assert.match(bad.stdout, /Claude Code version not detected/);

  const source = fs.readFileSync(INIT, 'utf8');
  assert.doesNotMatch(source.slice(0, source.indexOf('function main')), /detectClaudeCode/);
});

function installed() {
  const dir = tempDir();
  const result = spawnSync(process.execPath, [INIT, '--target', dir, '--user-settings', path.join(dir, 'none.json')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return dir;
}
const check = (dir, env) => spawnSync(process.execPath, [CHECK, '--target', dir], { encoding: 'utf8', env: env || process.env });

test('CA-06 check.js: current, modified, missing, no write, exit codes', () => {
  const dir = installed();
  const before = snapshot(dir);
  let result = check(dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const name of ['evaluate.js', 'mission.js', 'events.js', 'cap.js', 'learn.js', 'audit.js']) assert.match(result.stdout, new RegExp(`current\\s+\\.leashr/bin/${name.replace('.', '\\.')}`));
  assert.deepEqual(snapshot(dir), before);

  fs.appendFileSync(path.join(dir, '.leashr', 'bin', 'cap.js'), '\n// user edit\n');
  fs.rmSync(path.join(dir, '.leashr', 'bin', 'learn.js'));
  const modified = snapshot(dir);
  result = check(dir);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /modified\s+\.leashr\/bin\/cap\.js/);
  assert.match(result.stdout, /missing\s+\.leashr\/bin\/learn\.js/);
  assert.deepEqual(snapshot(dir), modified);

  result = check(path.join(dir, 'nope'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an existing directory/);
});

test('CA-06 check.js: no --target is an error', () => {
  const result = spawnSync(process.execPath, [CHECK], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--target/);
});

test('CA-08 check.js prints the Node line and the Claude Code line; Node below 24 only warns', () => {
  const claude = fakeClaude("console.log('2.0.1 (Claude Code)');\n");
  const result = check(installed(), envWithPath(claude));
  assert.match(result.stdout, new RegExp(`Node ${process.versions.node.replace(/\./g, '\\.')}`));
  assert.match(result.stdout, /Claude Code 2\.0\.1: older than the minimum/);
  assert.equal(result.status, 0, 'a version warning never fails the check');
  assert.equal(checkNode('22.5.0').status, 'older');
  assert.match(checkNode('22.5.0').warning, /not proved/);
  assert.equal(checkNode('24.14.0').status, 'tested');
  assert.equal(checkNode('24.15.0').status, 'tested');
  assert.equal(checkNode('25.0.0').status, 'newer');
  assert.equal(claudeCodeReport('2.1.310').line, 'Claude Code 2.1.310: proved (tested on 2.1.310)');
});

// CA-07: a real earlier version of a runtime file, taken from git history and listed in runtime-hashes.json.
function olderRuntime() {
  const hashes = JSON.parse(fs.readFileSync(path.join(SCRIPTS, 'runtime-hashes.json'), 'utf8'));
  const root = path.resolve(__dirname, '..', '..', '..');
  const { runtimeHash } = require('../scripts/compat.js');
  const shipped = fs.readFileSync(path.join(root, 'skills', 'lsh-mission', 'scripts', 'mission.js'), 'utf8');
  const log = spawnSync('git', ['log', '--format=%H', '--', 'skills/lsh-mission/scripts/mission.js'], { cwd: root, encoding: 'utf8' });
  if (log.status !== 0) return null;
  for (const sha of log.stdout.split('\n').filter(Boolean)) {
    const show = spawnSync('git', ['show', `${sha}:skills/lsh-mission/scripts/mission.js`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
    if (show.status === 0 && runtimeHash(show.stdout) !== runtimeHash(shipped) && hashes['mission.js'].includes(runtimeHash(show.stdout))) return show.stdout;
  }
  return null;
}

test('CA-07 update path on a really older runtime file: outdated, update, current, second update changes nothing', (t) => {
  const old = olderRuntime();
  if (old === null) return t.skip('no earlier version of mission.js in git history (shallow clone): update path NOT proved on a real older file here');
  const dir = installed();
  const file = path.join(dir, '.leashr', 'bin', 'mission.js');
  fs.writeFileSync(file, old);
  let result = check(dir);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /outdated\s+\.leashr\/bin\/mission\.js/);
  const update = () => spawnSync(process.execPath, [INIT, '--target', dir, '--update-runtime'], { encoding: 'utf8' });
  result = update();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /update\s+\.leashr\/bin\/mission\.js/);
  result = check(dir);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /current\s+\.leashr\/bin\/mission\.js/);
  const after = snapshot(dir);
  result = update();
  assert.equal(result.status, 0);
  assert.deepEqual(snapshot(dir), after);
});
