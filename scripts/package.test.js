'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PUBLIC_SKILLS } = require('./validate-skills.js');

const ROOT = path.resolve(__dirname, '..');
const PRIVATE = 'lsh-custom';

function packList() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  return JSON.parse(out)[0].files.map((f) => f.path);
}

test('npm pack ships only the public skills and the CLI', () => {
  const files = packList();
  const skills = new Set(files.filter((f) => f.startsWith('skills/')).map((f) => f.split('/')[1]));
  assert.deepEqual([...skills].sort(), [...PUBLIC_SKILLS].sort());
  assert.ok(files.includes('bin/leashr.js'));
  assert.ok(files.includes('package.json'));
});

test('npm pack contains no private skill, tests, site or video', () => {
  const files = packList();
  assert.deepEqual(files.filter((f) => f.includes(PRIVATE)), []);
  assert.deepEqual(files.filter((f) => /(^|\/)test\/|\.test\.js$|^site\/|^video\/|^bench\//.test(f)), []);
});

test('npm pack leaves out the lsh-rules diagnostic tools', () => {
  const files = packList();
  assert.deepEqual(files.filter((f) => f.startsWith('skills/lsh-rules/tools/')), []);
  assert.ok(fs.existsSync(path.join(ROOT, 'skills/lsh-rules/tools/capture-payload.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'skills/lsh-rules/tools/mcp-probe-server.js')));
});

test('files and CHANGELOG list the skills of PUBLIC_SKILLS, and only them', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const listed = pkg.files.map((f) => /^skills\/(lsh-[a-z-]+)\/$/.exec(f)).filter(Boolean).map((m) => m[1]);
  for (const name of PUBLIC_SKILLS) assert.ok(listed.includes(name), `${name} missing from files`);
  const present = listed.filter((name) => fs.existsSync(path.join(ROOT, 'skills', name)));
  assert.deepEqual(present.sort(), [...PUBLIC_SKILLS].sort());
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen'];
  const m = /The (\w+) public skills \(([^)]*)\)/.exec(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'));
  assert.ok(m, 'CHANGELOG has no "The <n> public skills (...)" line');
  assert.equal(m[1], words[PUBLIC_SKILLS.length]);
  assert.deepEqual(m[2].split(',').map((s) => s.trim().replace(/`/g, '')), [...PUBLIC_SKILLS].sort());
});

test('no packed file mentions the private skill', () => {
  const offenders = packList().filter((f) => fs.readFileSync(path.join(ROOT, f), 'utf8').includes(PRIVATE));
  assert.deepEqual(offenders, []);
});

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pack = (cwd, extra = []) => JSON.parse(execFileSync(npmBin, ['pack', '--json', '--ignore-scripts', ...extra], { cwd, encoding: 'utf8', shell: process.platform === 'win32' }))[0];

test('CA-13 the real archive of the root package has no lsh-custom path and no file mentioning it (#41)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-pack-'));
  try {
    const dry = pack(ROOT, ['--dry-run']);
    assert.ok(dry.files.length > 50, 'the dry run lists the package files');
    assert.deepEqual(dry.files.filter((f) => f.path.includes(PRIVATE)), []);
    const real = pack(ROOT, ['--pack-destination', dir]);
    assert.deepEqual(real.files.map((f) => f.path), dry.files.map((f) => f.path), 'the real archive holds exactly the dry-run list');
    const out = path.join(dir, 'x');
    fs.mkdirSync(out);
    const untar = spawnSync('tar', ['-xzf', real.filename, '-C', 'x'], { cwd: dir, encoding: 'utf8' });
    assert.equal(untar.status, 0, untar.stderr);
    const offenders = real.files.map((f) => f.path).filter((f) => fs.readFileSync(path.join(out, 'package', f), 'utf8').includes(PRIVATE));
    assert.deepEqual(offenders, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CA-13 adding skills/lsh-custom to files makes the pack check fail (#41)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-pack-bad-'));
  try {
    fs.mkdirSync(path.join(dir, 'skills', 'lsh-custom'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'lsh-custom', 'SKILL.md'), 'private\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'leashr-probe', version: '0.0.0', files: ['skills/lsh-custom/'] }));
    const leaked = pack(dir, ['--dry-run']).files.filter((f) => f.path.includes(PRIVATE));
    assert.deepEqual(leaked.map((f) => f.path), ['skills/lsh-custom/SKILL.md']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('package.json: zero dependencies, explicit files, bin target exists', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.license, 'Apache-2.0');
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0);
  assert.ok(fs.existsSync(path.join(ROOT, pkg.bin.leashr)));
});

test('bin: --version and unknown command', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const bin = path.join(ROOT, 'bin', 'leashr.js');
  assert.equal(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' }).trim(), pkg.version);
  assert.throws(() => execFileSync(process.execPath, [bin, 'nope'], { stdio: 'pipe' }));
});

test('bin: refuses Node < 24 before any write (CA-09)', () => {
  const { checkNode } = require('../bin/leashr.js');
  assert.equal(checkNode('22.14.0'), 'leashr requires Node >= 24 (found 22.14.0)');
  assert.equal(checkNode('23.9.0'), 'leashr requires Node >= 24 (found 23.9.0)');
  assert.equal(checkNode('24.0.0'), null);
});

test('bin: init defaults --target to the cwd, forwards args and exit code', () => {
  const bin = path.join(ROOT, 'bin', 'leashr.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-bin-'));
  try {
    const out = execFileSync(process.execPath, [bin, 'init', '--dry-run', '--user-settings', path.join(dir, 'none.json')], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.ok(out.length > 0);
    assert.ok(out.includes(path.basename(dir)) && out.includes('[dry run]'));
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.throws(() => execFileSync(process.execPath, [bin, 'init', '--bogus-flag'], { cwd: dir, stdio: 'pipe' }).toString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const BIN = path.join(ROOT, 'bin', 'leashr.js');
const NO_USER = path.join(os.tmpdir(), 'leashr-bin-no-user', 'settings.json');
const runBin = (args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
const tree = (dir) => {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
};

test('bin: --help documents uninstall and its options', () => {
  const out = runBin(['--help'], ROOT).stdout;
  assert.match(out, /leashr uninstall \[--target <dir>\] \[--dry-run\] \[--purge-audit\]/);
});

test('bin: init then uninstall --dry-run writes nothing, then uninstall restores the project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-bin-un-'));
  try {
    const up = runBin(['init', '--user-settings', NO_USER], dir);
    assert.equal(up.status, 0, up.stderr);
    const installed = tree(dir);
    assert.ok(Object.keys(installed).length > 0);
    const dry = runBin(['uninstall', '--dry-run'], dir);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Leashr uninstall -> .*\[dry run\]/);
    assert.match(dry.stdout, /Dry run: nothing was written\./);
    assert.deepEqual(tree(dir), installed);
    const down = runBin(['uninstall'], dir);
    assert.equal(down.status, 0, down.stderr);
    assert.ok(!fs.existsSync(path.join(dir, '.leashr', 'bin')));
    const again = runBin(['uninstall'], dir);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /nothing to remove/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bin: uninstall keeps the audit journal unless --purge-audit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-bin-audit-'));
  try {
    assert.equal(runBin(['init', '--user-settings', NO_USER], dir).status, 0);
    const events = path.join(dir, '.mission', 'events');
    fs.mkdirSync(events, { recursive: true });
    fs.writeFileSync(path.join(events, 'audit.jsonl'), '{"event":"x"}\n');
    assert.equal(runBin(['uninstall'], dir).status, 0);
    assert.ok(fs.existsSync(path.join(events, 'audit.jsonl')), 'journal must stay');
    assert.equal(runBin(['uninstall', '--purge-audit'], dir).status, 0);
    assert.ok(!fs.existsSync(path.join(events, 'audit.jsonl')), 'journal purged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bin: uninstall --target is honoured and exit code 3 on CONFLICT is forwarded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-bin-conf-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-bin-cwd-'));
  try {
    assert.equal(runBin(['init', '--target', dir, '--user-settings', NO_USER], elsewhere).status, 0);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.writeFileSync(path.join(dir, '.leashr', 'statusline-chain.json'), '{not json');
    const res = runBin(['uninstall', '--target', dir], elsewhere);
    assert.equal(res.status, 3, res.stdout + res.stderr);
    assert.match(res.stdout, /CONFLICT/);
    assert.notEqual(runBin(['uninstall', '--target', path.join(dir, 'missing')], elsewhere).status, 0);
    assert.equal(runBin(['uninstall', '--bogus'], elsewhere).status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('bin: uninstall --help and -h print the help and exit 0 without touching anything', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-bin-help-'));
  try {
    for (const flag of ['--help', '-h']) {
      const res = runBin(['uninstall', flag], dir);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /leashr uninstall \[--target <dir>\] \[--dry-run\] \[--purge-audit\]/);
      assert.match(res.stdout, /--purge-audit/);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
