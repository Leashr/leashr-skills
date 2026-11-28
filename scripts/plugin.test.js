'use strict';
// The repository is a Claude Code marketplace (`leashr`) holding one plugin (`leashr`) whose root is the repository.
// The plugin ships the public skills only: the marketplace entry lists them, which stops the default skills/ scan
// (otherwise the private lsh-custom would load). Live check, needs the claude CLI: LSH_PLUGIN_LIVE=1 node --test scripts/plugin.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PUBLIC_SKILLS, PRIVATE_SKILLS } = require('./validate-skills.js');

const ROOT = path.join(__dirname, '..');
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const plugin = readJson('.claude-plugin/plugin.json');
const marketplace = readJson('.claude-plugin/marketplace.json');
const entry = marketplace.plugins.find((p) => p.name === plugin.name);

test('plugin manifest: name leashr, never lsh (the name lsh-agents generates per project)', () => {
  assert.equal(plugin.name, 'leashr');
  assert.notEqual(plugin.name, 'lsh');
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(plugin.license, 'Apache-2.0');
  for (const key of ['skills', 'hooks', 'agents', 'commands', 'mcpServers']) {
    assert.ok(!(key in plugin), `plugin.json must not declare ${key}: components are listed in the marketplace entry or found in their default folder`);
  }
});

test('marketplace: one entry, the repository root, named like the plugin', () => {
  assert.equal(marketplace.name, 'leashr');
  assert.ok(marketplace.owner && marketplace.owner.name);
  assert.equal(marketplace.plugins.length, 1);
  assert.ok(entry, 'the entry carries the plugin name');
  assert.equal(entry.source, './');
  assert.ok(!('version' in entry), 'the version lives in plugin.json only');
});

test('the plugin ships exactly the public skills, never a private one', () => {
  const listed = entry.skills.map((p) => {
    assert.match(p, /^\.\/skills\/[a-z0-9-]+$/);
    return p.slice('./skills/'.length);
  });
  assert.deepEqual(listed, [...PUBLIC_SKILLS].sort());
  for (const name of PRIVATE_SKILLS) assert.ok(!listed.includes(name), `${name} is private`);
  for (const name of listed) assert.ok(fs.existsSync(path.join(ROOT, 'skills', name, 'SKILL.md')), `${name}/SKILL.md`);
});

test('plugin commands: a description each, and every ${CLAUDE_PLUGIN_ROOT} path they run exists', () => {
  const dir = path.join(ROOT, 'commands');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(files, ['lsh-handoff.md', 'lsh-resume.md']);
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    assert.match(text, /^---\ndescription: \S[^\n]*\n/, file);
    const paths = [...text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)].map((m) => m[1]);
    assert.ok(paths.length, `${file} runs a plugin script`);
    for (const p of paths) assert.ok(fs.existsSync(path.join(ROOT, p)), `${file}: ${p}`);
    for (const p of paths) assert.ok(listedSkill(p), `${file}: ${p} belongs to a shipped skill`);
  }
});

function listedSkill(p) {
  return entry.skills.some((s) => p.startsWith(`${s.slice(2)}/`));
}

test('no plugin hook: governance hooks are written per project by lsh-init', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'hooks', 'hooks.json')));
  assert.ok(!('hooks' in entry));
});

const live = process.env.LSH_PLUGIN_LIVE === '1';
const claude = (args, env) => spawnSync('claude', args, { cwd: ROOT, encoding: 'utf8', env, shell: process.platform === 'win32', timeout: 120000 });

test('live: claude plugin validate passes and an isolated install loads the public skills', { skip: !live && 'set LSH_PLUGIN_LIVE=1 (needs the claude CLI)' }, () => {
  for (const target of ['.', '.claude-plugin/marketplace.json']) {
    const run = claude(['plugin', 'validate', target], process.env);
    assert.equal(run.status, 0, run.stdout + run.stderr);
  }
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-plugin-'));
  try {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: config };
    // On Windows claude is a .cmd run through the shell, which needs the path quoted; elsewhere there is no shell.
    const root = process.platform === 'win32' ? `"${ROOT}"` : ROOT;
    for (const args of [['plugin', 'marketplace', 'add', root], ['plugin', 'install', 'leashr@leashr', '--scope', 'user']]) {
      const run = claude(args, env);
      assert.equal(run.status, 0, run.stdout + run.stderr);
    }
    const details = claude(['plugin', 'details', 'leashr@leashr'], env);
    assert.equal(details.status, 0, details.stdout + details.stderr);
    const line = /Skills \((\d+)\)([\s\S]*?)\n\s*Agents \(/.exec(details.stdout);
    assert.ok(line, details.stdout);
    // `plugin details` lists commands with the skills.
    const commands = fs.readdirSync(path.join(ROOT, 'commands')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
    const expected = [...PUBLIC_SKILLS, ...commands].sort();
    assert.equal(Number(line[1]), expected.length);
    const names = line[2].split(/[,\s]+/).filter(Boolean);
    assert.deepEqual(names.sort(), expected);
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
});
