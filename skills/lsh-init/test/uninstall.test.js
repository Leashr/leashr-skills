'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { init, READ_MATCHER } = require('../scripts/init.js');
const { uninstall, parseArgs } = require('../scripts/uninstall.js');

const UNINSTALL = path.join(__dirname, '..', 'scripts', 'uninstall.js');
const NO_USER = path.join(os.tmpdir(), 'lsh-uninstall-no-user-settings', 'settings.json');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-uninstall-'));
  created.push(dir);
  return dir;
}

function snapshot(dir) {
  const result = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        result[`${rel}/`] = '';
        walk(full);
      } else if (entry.isFile()) {
        result[rel] = fs.readFileSync(full, 'utf8');
      }
    }
  };
  walk(dir);
  return result;
}

const pretty = (data) => `${JSON.stringify(data, null, 2)}\n`;
const settingsPath = (dir) => path.join(dir, '.claude', 'settings.json');

function writeSettings(dir, data, name = 'settings.json') {
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', name), typeof data === 'string' ? data : pretty(data));
}

const MIXED = {
  permissions: { allow: ['Bash(npm test)'] },
  env: { FOO: 'bar' },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other-guard.js' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
  },
  model: 'claude-sonnet-5-5',
};

test('init then uninstall on a bare project gives back the original tree (CA-01)', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  const before = snapshot(dir);
  init({ target: dir, userSettings: NO_USER });
  const result = uninstall({ target: dir });
  assert.equal(result.conflicts, 0, result.text);
  assert.deepEqual(snapshot(dir), before);
});

for (const options of [{ context: true, advisor: true }, { context: true, autoResume: true }]) {
  test(`init ${JSON.stringify(options)} then uninstall: the context and advisor hooks and scripts go too (CA-01)`, () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
    const before = snapshot(dir);
    init({ target: dir, userSettings: NO_USER, ...options });
    const result = uninstall({ target: dir });
    assert.equal(result.conflicts, 0, result.text);
    assert.deepEqual(snapshot(dir), before);
  });
}

test('init then uninstall with mixed settings restores settings.json byte for byte (CA-01, CA-03)', () => {
  const dir = tempDir();
  writeSettings(dir, MIXED);
  const before = snapshot(dir);
  init({ target: dir, userSettings: NO_USER });
  assert.notDeepEqual(snapshot(dir), before);
  uninstall({ target: dir });
  assert.deepEqual(snapshot(dir), before);
  assert.equal(fs.readFileSync(settingsPath(dir), 'utf8'), pretty(MIXED));
});

test('a user hook inside a Leashr hook group survives, the Leashr hook goes (CA-03)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const settings = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
  settings.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'node mine.js' });
  fs.writeFileSync(settingsPath(dir), pretty(settings));
  uninstall({ target: dir });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')), { hooks: { PreToolUse: [{ matcher: READ_MATCHER, hooks: [{ type: 'command', command: 'node mine.js' }] }] } });
});

test('a user hook that merely mentions a Leashr script with other arguments is kept (CA-03)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const settings = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
  const mine = { matcher: '*', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.leashr/bin/cap.js" status' }] };
  settings.hooks.Notification = [mine];
  fs.writeFileSync(settingsPath(dir), pretty(settings));
  uninstall({ target: dir });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')), { hooks: { Notification: [mine] } });
});

test('second uninstall changes nothing and reports no conflict (CA-02)', () => {
  const dir = tempDir();
  writeSettings(dir, MIXED);
  init({ target: dir, userSettings: NO_USER });
  uninstall({ target: dir });
  const after = snapshot(dir);
  const again = uninstall({ target: dir });
  assert.deepEqual(snapshot(dir), after);
  assert.equal(again.conflicts, 0);
  assert.ok(again.plan.every((step) => ['same', 'keep'].includes(step.kind)), again.text);
});

test('uninstall on a project that never had Leashr: nothing created, nothing to do (CA-06)', () => {
  const dir = tempDir();
  const before = snapshot(dir);
  const result = uninstall({ target: dir });
  assert.deepEqual(snapshot(dir), before);
  assert.equal(result.conflicts, 0);
});

test('settings.json absent but .leashr present: runtime is removed, no settings file is created (CA-06)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.rmSync(settingsPath(dir));
  uninstall({ target: dir });
  assert.ok(!fs.existsSync(path.join(dir, '.claude', 'settings.json')));
  assert.ok(!fs.existsSync(path.join(dir, '.leashr')));
});

test('invalid settings.json stops before any write (CA-07)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.writeFileSync(settingsPath(dir), '{ "hooks": ');
  const before = snapshot(dir);
  assert.throws(() => uninstall({ target: dir }), (error) => /settings\.json/.test(error.message) && /nothing was written/.test(error.message));
  assert.deepEqual(snapshot(dir), before);
});

test('"hooks" that is not an object stops before any write (CA-07)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.writeFileSync(settingsPath(dir), pretty({ hooks: [] }));
  const before = snapshot(dir);
  assert.throws(() => uninstall({ target: dir }), /hooks/);
  assert.deepEqual(snapshot(dir), before);
});

test('--dry-run writes nothing and shows the settings diff (CA-05)', () => {
  const dir = tempDir();
  writeSettings(dir, MIXED);
  init({ target: dir, userSettings: NO_USER });
  const before = snapshot(dir);
  const result = uninstall({ target: dir, dryRun: true });
  assert.deepEqual(snapshot(dir), before);
  assert.match(result.text, /\[dry run\]/);
  assert.match(result.text, /^- .*hook\.js/m);
  assert.match(result.text, /Dry run: nothing was written\./);
});

test('--dry-run on a project whose settings would disappear lists the removal (CA-05)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const before = snapshot(dir);
  const result = uninstall({ target: dir, dryRun: true });
  assert.deepEqual(snapshot(dir), before);
  assert.match(result.text, /delete\s+\.claude\/settings\.json/);
});

test('--chain-statusline: the statusline of the project is restored exactly (CA-04)', () => {
  const dir = tempDir();
  const theirs = { type: 'command', command: 'bash ~/my-status.sh', padding: 0 };
  writeSettings(dir, { model: 'm', statusLine: theirs, permissions: { allow: [] } });
  const before = snapshot(dir);
  init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  assert.ok(fs.existsSync(path.join(dir, '.leashr', 'statusline-chain.json')));
  uninstall({ target: dir });
  assert.deepEqual(snapshot(dir), before);
});

test('--chain-statusline from user settings: the project statusLine is dropped, user file untouched (CA-04)', () => {
  const dir = tempDir();
  const userFile = path.join(tempDir(), 'settings.json');
  const userText = pretty({ statusLine: { type: 'command', command: 'bash ~/user.sh' } });
  fs.writeFileSync(userFile, userText);
  init({ target: dir, userSettings: userFile, chainStatusline: true });
  const before = snapshot(dir);
  assert.ok(before['.leashr/statusline-chain.json']);
  uninstall({ target: dir });
  assert.ok(!fs.existsSync(path.join(dir, '.claude', 'settings.json')));
  assert.ok(!fs.existsSync(path.join(dir, '.leashr')));
  assert.equal(fs.readFileSync(userFile, 'utf8'), userText);
});

test('a statusLine that is not Leashr is left alone (CA-03)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const settings = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
  settings.statusLine = { type: 'command', command: 'bash mine.sh' };
  fs.writeFileSync(settingsPath(dir), pretty(settings));
  uninstall({ target: dir });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')), { statusLine: { type: 'command', command: 'bash mine.sh' } });
});

test('a modified runtime file stays and is a CONFLICT; rules.json of the project stays (CA-08)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const cap = path.join(dir, '.leashr', 'bin', 'cap.js');
  fs.appendFileSync(cap, '\n// mine\n');
  const rules = path.join(dir, '.leashr', 'rules.json');
  fs.writeFileSync(rules, '{"version":1,"rules":[]}');
  const result = uninstall({ target: dir });
  assert.equal(result.conflicts, 1);
  assert.match(result.text, /CONFLICT\s+\.leashr\/bin\/cap\.js/);
  assert.ok(fs.existsSync(cap));
  assert.equal(fs.readFileSync(rules, 'utf8'), '{"version":1,"rules":[]}');
  assert.ok(!fs.existsSync(path.join(dir, '.leashr', 'bin', 'evaluate.js')));
  assert.ok(!fs.existsSync(settingsPath(dir)), 'hooks are gone even though a file stayed');
});

test('cap.json, kill.json and learn.json are the user\'s and stay; state/ goes (CA-01)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), '{"mission":5}');
  fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.leashr', 'state', 'sessions', 's.json'), '{}');
  uninstall({ target: dir });
  assert.deepEqual(Object.keys(snapshot(dir)).sort(), ['.leashr/', '.leashr/cap.json']);
});

test('the audit journal is kept by default and removed with --purge-audit, the rest of .mission stays (CA-09)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.mkdirSync(path.join(dir, '.mission', 'events'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mission', 'events', '2026-11-25.jsonl'), '{"type":"cap.denied"}\n');
  fs.writeFileSync(path.join(dir, '.mission', 'mission.md'), 'notes\n');
  uninstall({ target: dir });
  assert.ok(fs.existsSync(path.join(dir, '.mission', 'events', '2026-11-25.jsonl')));
  const result = uninstall({ target: dir, purgeAudit: true });
  assert.ok(!fs.existsSync(path.join(dir, '.mission', 'events')));
  assert.equal(fs.readFileSync(path.join(dir, '.mission', 'mission.md'), 'utf8'), 'notes\n');
  assert.match(result.text, /\.mission\/events\//);
});

test('--purge-audit alone leaves no empty .mission behind (CA-09)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.mkdirSync(path.join(dir, '.mission', 'events'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mission', 'events', 'a.jsonl'), '{}\n');
  uninstall({ target: dir, purgeAudit: true });
  assert.deepEqual(snapshot(dir), {});
});

test('refuses to remove through a link that leaves the target (CA-10)', () => {
  const dir = tempDir();
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  init({ target: dir, userSettings: NO_USER });
  fs.rmSync(path.join(dir, '.leashr', 'state'), { recursive: true, force: true });
  try {
    fs.symlinkSync(outside, path.join(dir, '.leashr', 'state'), 'junction');
  } catch {
    return;
  }
  assert.throws(() => uninstall({ target: dir }), /outside the target/);
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
});

test('hook commands written with backslashes are recognised (CA-11)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const text = fs.readFileSync(settingsPath(dir), 'utf8').replace(/\.leashr\/bin\//g, '.leashr\\\\bin\\\\');
  fs.writeFileSync(settingsPath(dir), text);
  assert.ok(text.includes('.leashr\\\\bin\\\\'));
  uninstall({ target: dir });
  assert.ok(!fs.existsSync(settingsPath(dir)));
});

test('CRLF settings and CRLF runtime copies are handled (CA-11)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const cap = path.join(dir, '.leashr', 'bin', 'cap.js');
  fs.writeFileSync(cap, fs.readFileSync(cap, 'utf8').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
  fs.writeFileSync(settingsPath(dir), fs.readFileSync(settingsPath(dir), 'utf8').replace(/\n/g, '\r\n'));
  const result = uninstall({ target: dir });
  assert.equal(result.conflicts, 0, result.text);
  assert.ok(!fs.existsSync(path.join(dir, '.leashr')));
});

test('CLI: exit codes, dry run, and usage error (CA-05, CA-07, CA-08)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const dry = spawnSync(process.execPath, [UNINSTALL, '--target', dir, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.leashr')));
  const real = spawnSync(process.execPath, [UNINSTALL, '--target', dir], { encoding: 'utf8' });
  assert.equal(real.status, 0, real.stderr);
  assert.ok(!fs.existsSync(path.join(dir, '.leashr')));
  const bad = spawnSync(process.execPath, [UNINSTALL, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage: uninstall\.js/);
  init({ target: dir, userSettings: NO_USER });
  fs.appendFileSync(path.join(dir, '.leashr', 'bin', 'cap.js'), '// mine\n');
  assert.equal(spawnSync(process.execPath, [UNINSTALL, '--target', dir], { encoding: 'utf8' }).status, 3);
});

test('parseArgs rejects unknown options', () => {
  assert.throws(() => parseArgs(['--force']), /Unknown option/);
  assert.deepEqual(parseArgs(['--target', 'x', '--dry-run', '--purge-audit']), { target: 'x', dryRun: true, purgeAudit: true });
});

test('an invalid statusline-chain.json keeps the cap statusLine, bin/cap.js and the chain file, and is a CONFLICT (CA-04, CA-08)', () => {
  const dir = tempDir();
  writeSettings(dir, { statusLine: { type: 'command', command: 'bash ~/my-status.sh', padding: 0 } });
  init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  const chain = path.join(dir, '.leashr', 'statusline-chain.json');
  fs.writeFileSync(chain, '{ not json');
  const result = uninstall({ target: dir });
  assert.equal(result.conflicts, 1);
  assert.match(result.text, /CONFLICT\s+\.leashr\/statusline-chain\.json/);
  assert.ok(fs.existsSync(path.join(dir, '.leashr', 'bin', 'cap.js')), 'cap.js is still run by the kept statusLine');
  assert.ok(fs.existsSync(chain));
  assert.match(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')).statusLine.command, /statusline\.sh/);
  assert.equal(uninstall({ target: dir }).conflicts, 1);
});

test('a chain file whose saved statusLine runs another command than the chained one is not restored: CONFLICT, cap kept (CA-04, CA-08)', () => {
  const dir = tempDir();
  writeSettings(dir, { statusLine: { type: 'command', command: 'bash ~/my-status.sh', padding: 0 } });
  init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  const chain = path.join(dir, '.leashr', 'statusline-chain.json');
  const saved = JSON.parse(fs.readFileSync(chain, 'utf8'));
  saved.statusLine.command = 'bash ~/other.sh';
  fs.writeFileSync(chain, pretty(saved));
  const result = uninstall({ target: dir });
  assert.equal(result.conflicts, 1, result.text);
  assert.match(result.text, /CONFLICT\s+\.leashr\/statusline-chain\.json/);
  const statusLine = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')).statusLine;
  assert.match(statusLine.command, /statusline\.sh/, 'the command that was never chained is not written into settings.json');
  assert.ok(fs.existsSync(path.join(dir, '.leashr', 'bin', 'cap.js')));
  assert.ok(fs.existsSync(chain));
});

test('the cap statusLine kept by a chain CONFLICT still runs after uninstall (cap.js and the events.js it requires stay)', () => {
  for (const breakChain of [(chain) => fs.writeFileSync(chain, '{ not json'), (chain) => {
    const saved = JSON.parse(fs.readFileSync(chain, 'utf8'));
    saved.statusLine.command = 'bash ~/other.sh';
    fs.writeFileSync(chain, pretty(saved));
  }]) {
    const dir = tempDir();
    writeSettings(dir, { statusLine: { type: 'command', command: 'node -e "process.stdout.write(\'mine\')"', padding: 0 } });
    init({ target: dir, userSettings: NO_USER, chainStatusline: true });
    breakChain(path.join(dir, '.leashr', 'statusline-chain.json'));
    assert.equal(uninstall({ target: dir }).conflicts, 1);
    assert.ok(fs.existsSync(path.join(dir, '.leashr', 'bin', 'events.js')), 'events.js, required by cap.js, is kept');
    const run = spawnSync(process.execPath, [path.join(dir, '.leashr', 'bin', 'cap.js'), 'statusline'], {
      cwd: dir, input: '{}', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    });
    assert.doesNotMatch(run.stderr, /MODULE_NOT_FOUND|Cannot find module/, run.stderr);
    assert.equal(run.status, 0, run.stderr);
  }
});

test('a CONFLICT explains exit code 3 like init does, except in a dry run (CA-08)', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  fs.appendFileSync(path.join(dir, '.leashr', 'bin', 'cap.js'), '// mine\n');
  assert.doesNotMatch(uninstall({ target: dir, dryRun: true }).text, /Exit code 3/);
  assert.doesNotMatch(uninstall({ target: dir, dryRun: true }).text, /Done: only what Leashr added/);
  assert.match(uninstall({ target: dir }).text, /Exit code 3: .*1 item was left untouched \(see CONFLICT above\)/);
});

test('a settings.json that was {} before init is removed, and so is a .claude/ left empty (documented in private-spec/uninstall.md)', () => {
  const dir = tempDir();
  writeSettings(dir, '{}\n');
  init({ target: dir, userSettings: NO_USER });
  uninstall({ target: dir });
  assert.ok(!fs.existsSync(path.join(dir, '.claude')));
});

test('a chain file without a statusLine object restores only {type, command} (padding is not recorded; documented)', () => {
  const dir = tempDir();
  writeSettings(dir, { statusLine: { type: 'command', command: 'bash ~/my-status.sh', padding: 0 } });
  init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  const chain = path.join(dir, '.leashr', 'statusline-chain.json');
  fs.writeFileSync(chain, pretty({ command: 'bash ~/my-status.sh', from: '.claude/settings.json' }));
  uninstall({ target: dir });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')), { statusLine: { type: 'command', command: 'bash ~/my-status.sh' } });
});

test('SKILL.md, docs/install.md and the spec each describe the unreadable statusline-chain.json case', () => {
  const root = path.join(__dirname, '..', '..', '..');
  // specs/ is private on purpose and never exported (scripts/export-allowlist.json): the public tree has no specs/ folder,
  // so only SKILL.md and docs/install.md are checked there. Wherever specs/ exists, the spec is required.
  const spec = fs.existsSync(path.join(root, 'specs')) ? ['private-spec/uninstall.md'] : [];
  for (const file of ['skills/lsh-init/SKILL.md', 'docs/install.md', ...spec]) {
    const extra = file === 'skills/lsh-init/SKILL.md' ? ['skills/lsh-init/references/uninstall.md'] : [];
    const lines = [file, ...extra].flatMap((f) => fs.readFileSync(path.join(root, f), 'utf8').split(/\r?\n/));
    const ok = lines.some((l) => l.includes('statusline-chain.json') && /unreadable|illisible/.test(l) && l.includes('cap.js') && l.includes('CONFLICT'));
    assert.ok(ok, `${file}: no line with statusline-chain.json, unreadable, cap.js and CONFLICT`);
  }
});

test('a clean uninstall ends with one sentence: what was removed, that yours is untouched, and the restart', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const result = uninstall({ target: dir });
  assert.equal(result.conflicts, 0);
  assert.match(result.text, /Done: only what Leashr added was removed, your own hooks, rules and settings are untouched\. Restart Claude Code/);
});
