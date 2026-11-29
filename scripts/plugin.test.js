'use strict';
// The repository is a Claude Code marketplace (`leashr`) of five plugins, all with the repository as their root and no
// plugin.json: the marketplace entry is the manifest. `leashr` is the complete plugin (the eighteen public skills);
// leashr-cost, leashr-guard, leashr-ship and leashr-learn split the same skills, each skill in exactly one of them.
// An entry that lists its skills stops the default skills/ scan (otherwise the private lsh-custom would load), and one
// that lists its commands stops the default commands/ scan: the two commands live in plugin-commands/ so that no plugin
// loads them by default. Live check, needs the claude CLI: LSH_PLUGIN_LIVE=1 node --test scripts/plugin.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PUBLIC_SKILLS, PRIVATE_SKILLS, BUNDLES, COMPLETE_PLUGIN, PLUGIN_COMMANDS_DIR, validatePlugins } = require('./validate-skills.js');

const ROOT = path.join(__dirname, '..');
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const marketplace = readJson('.claude-plugin/marketplace.json');
const entryOf = (name) => marketplace.plugins.find((p) => p.name === name);
const COMMANDS = fs.readdirSync(path.join(ROOT, PLUGIN_COMMANDS_DIR)).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
const ALL = [COMPLETE_PLUGIN, ...Object.keys(BUNDLES)];

function dependenciesOf(name, seen = []) {
  for (const dep of (BUNDLES[name] || { dependencies: [] }).dependencies) {
    if (!seen.includes(dep)) {
      seen.push(dep);
      dependenciesOf(dep, seen);
    }
  }
  return seen;
}

// What a session lists for the plugin itself, as <plugin>:<name>: its skills and its commands.
const ownSkills = (name) => (name === COMPLETE_PLUGIN ? [...PUBLIC_SKILLS] : [...BUNDLES[name].skills]).sort();
const ownCommands = (name) => (name === COMPLETE_PLUGIN ? [...COMMANDS] : [...(BUNDLES[name].commands || [])]).sort();

test('no plugin.json: the entries are the manifests, so a plugin is named after its entry', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, '.claude-plugin', 'plugin.json')), 'a root plugin.json would name every plugin of the marketplace "leashr"');
  assert.deepEqual(fs.readdirSync(path.join(ROOT, '.claude-plugin')).sort(), ['marketplace.json']);
});

test('marketplace: leashr, five plugins named leashr, leashr-guard, leashr-cost, leashr-ship, leashr-learn, never lsh', () => {
  assert.equal(marketplace.name, 'leashr');
  assert.ok(marketplace.owner && marketplace.owner.name);
  assert.deepEqual(marketplace.plugins.map((p) => p.name).sort(), ['leashr', 'leashr-cost', 'leashr-guard', 'leashr-learn', 'leashr-ship']);
  assert.ok(!marketplace.plugins.some((p) => p.name === 'lsh'), 'lsh is the name lsh-agents generates per project');
  const pkg = readJson('package.json');
  for (const plugin of marketplace.plugins) {
    assert.equal(plugin.source, './', plugin.name);
    assert.equal(plugin.version, pkg.version, `${plugin.name} carries the version of the package`);
    assert.equal(plugin.license, 'Apache-2.0', plugin.name);
    for (const key of ['hooks', 'agents', 'mcpServers', 'strict']) assert.ok(!(key in plugin), `${plugin.name} must not declare ${key}`);
  }
});

test('the marketplace passes the matrix check of validate-skills (every skill in exactly one bundle, dependencies, no cycle)', () => {
  assert.deepEqual(validatePlugins(marketplace, path.join(ROOT, 'skills')), []);
});

for (const name of ALL) {
  test(`${name}: lists the expected skills, never a private one`, () => {
    const listed = entryOf(name).skills.map((p) => {
      assert.match(p, /^\.\/skills\/[a-z0-9-]+$/);
      return p.slice('./skills/'.length);
    });
    assert.deepEqual([...listed].sort(), name === COMPLETE_PLUGIN ? [...PUBLIC_SKILLS].sort() : [...BUNDLES[name].skills].sort());
    for (const skill of PRIVATE_SKILLS) assert.ok(!listed.includes(skill), `${skill} is private`);
    for (const skill of listed) assert.ok(fs.existsSync(path.join(ROOT, 'skills', skill, 'SKILL.md')), `${skill}/SKILL.md`);
  });
}

test('plugin commands: a description each, every ${CLAUDE_PLUGIN_ROOT} path they run exists, listed only with the skill they run', () => {
  assert.deepEqual(COMMANDS, ['lsh-handoff', 'lsh-resume']);
  assert.ok(!fs.existsSync(path.join(ROOT, 'commands')), 'a default commands/ folder would load in every plugin');
  for (const command of COMMANDS) {
    const text = fs.readFileSync(path.join(ROOT, PLUGIN_COMMANDS_DIR, `${command}.md`), 'utf8').replace(/\r\n/g, '\n');
    assert.match(text, /^---\ndescription: \S[^\n]*\n/, command);
    const paths = [...text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)].map((m) => m[1]);
    assert.ok(paths.length, `${command} runs a plugin script`);
    for (const p of paths) assert.ok(fs.existsSync(path.join(ROOT, p)), `${command}: ${p}`);
    for (const plugin of marketplace.plugins) {
      const lists = (plugin.commands || []).some((c) => c.endsWith(`/${command}.md`));
      const skills = plugin.skills.map((s) => s.slice('./skills/'.length));
      const owns = paths.every((p) => skills.some((s) => p.startsWith(`skills/${s}/`)));
      assert.equal(lists, owns, `${plugin.name} lists ${command} exactly when it ships the skill the command runs`);
    }
  }
});

test('no plugin hook: governance hooks are written per project by lsh-init', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'hooks', 'hooks.json')));
  for (const plugin of marketplace.plugins) assert.ok(!('hooks' in plugin), plugin.name);
});

const live = process.env.LSH_PLUGIN_LIVE === '1';
const skip = !live && 'set LSH_PLUGIN_LIVE=1 (needs the claude CLI)';
const claude = (args, env) => spawnSync('claude', args, { cwd: ROOT, encoding: 'utf8', env, shell: process.platform === 'win32', timeout: 180000 });
// On Windows claude is a .cmd run through the shell, which needs the path quoted; elsewhere there is no shell.
const quoted = process.platform === 'win32' ? `"${ROOT}"` : ROOT;
// The init event of a session in an empty folder lists every skill and slash command loaded, as <plugin>:<name>. It is
// emitted before any model call, so no credential and no spend are needed. `plugin details` does not list commands.
function sessionLoad(env) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-session-'));
  try {
    const run = spawnSync('claude', ['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--model', 'claude-haiku-5-5'], { cwd, encoding: 'utf8', env, shell: process.platform === 'win32', timeout: 120000 });
    const line = run.stdout.split(/\r?\n/).find((l) => l.includes('"subtype":"init"'));
    assert.ok(line, run.stdout.slice(0, 600) + run.stderr);
    const init = JSON.parse(line);
    const mine = (list) => list.filter((n) => /^leashr(?:-[a-z]+)?:/.test(n)).sort();
    return { skills: mine(init.skills || []), slash: mine(init.slash_commands || []) };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

test('live: claude plugin validate passes on the repository and on the marketplace file', { skip }, () => {
  for (const target of ['.', '.claude-plugin/marketplace.json']) {
    const run = claude(['plugin', 'validate', target], process.env);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Validation passed/);
  }
});

for (const name of ALL) {
  test(`live: ${name} installed alone in a throwaway config loads its skills and commands, and installs its dependencies`, { skip }, () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr-plugin-'));
    try {
      const env = { ...process.env, CLAUDE_CONFIG_DIR: config };
      for (const args of [['plugin', 'marketplace', 'add', quoted], ['plugin', 'install', `${name}@leashr`, '--scope', 'user']]) {
        const run = claude(args, env);
        assert.equal(run.status, 0, run.stdout + run.stderr);
      }
      const installed = [name, ...dependenciesOf(name)].sort();
      const list = claude(['plugin', 'list'], env);
      assert.deepEqual([...list.stdout.matchAll(/^\s*\S+\s+(leashr[\w-]*)@leashr\s*$/gm)].map((m) => m[1]).sort(), installed, list.stdout);
      const wantedSkills = installed.flatMap((plugin) => ownSkills(plugin).map((s) => `${plugin}:${s}`)).sort();
      const wantedCommands = installed.flatMap((plugin) => ownCommands(plugin).map((c) => `${plugin}:${c}`));
      const load = sessionLoad(env);
      assert.deepEqual(load.skills, wantedSkills);
      assert.deepEqual(load.slash, [...wantedSkills, ...wantedCommands].sort(), 'the slash commands are the skills and the commands, nothing else');
      for (const plugin of installed) {
        const details = claude(['plugin', 'details', `${plugin}@leashr`], env);
        assert.equal(details.status, 0, details.stdout + details.stderr);
        assert.match(details.stdout, new RegExp(`Skills \\(${ownSkills(plugin).length}\\)`), plugin);
      }
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });
}
