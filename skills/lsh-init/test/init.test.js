'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readProjectEvents } = require('../../lsh-mission/scripts/events.js');
const { spawnSync } = require('node:child_process');
const { init, parseArgs, InitError, otelEnv, STATUS_LINE, BIN, SESSION_START, READ_MATCHER, OTHER_MATCHER, OVERLAY_RULES, GITIGNORE } = require('../scripts/init.js');

const INIT = path.join(__dirname, '..', 'scripts', 'init.js');
const SKILLS = path.resolve(__dirname, '..', '..');
const NO_USER = path.join(os.tmpdir(), 'lsh-init-no-user-settings', 'settings.json');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-init-'));
  created.push(dir);
  return dir;
}

function snapshot(dir) {
  const result = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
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

const settingsOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));

test('fresh project: rules, runtime, hooks and .mission are created', () => {
  const dir = tempDir();
  const result = init({ target: dir, userSettings: NO_USER });
  assert.equal(result.conflicts, 0);
  assert.ok(fs.existsSync(path.join(dir, '.leashr', 'rules.json')));
  assert.equal(fs.readFileSync(path.join(dir, '.leashr', 'rules.json'), 'utf8'), OVERLAY_RULES, 'only the user\'s changes: none yet');
  for (const name of ['evaluate.js', 'mission.js', 'events.js', 'cap.js', 'learn.js', 'audit.js', 'hook.js', 'default-rules.json', 'statusline.sh']) assert.ok(fs.existsSync(path.join(dir, '.leashr', 'bin', name)), name);
  assert.ok(!fs.readFileSync(path.join(dir, '.leashr', 'bin', 'statusline.sh'), 'utf8').includes('\r'), 'a shell script is written with LF');
  assert.ok(fs.statSync(path.join(dir, '.mission')).isDirectory());
  assert.equal(fs.readFileSync(path.join(dir, '.leashr', '.gitignore'), 'utf8'), 'state/\n*.user-backup\nstatusline-chain.json\n*.tmp\n');
  assert.equal(fs.readFileSync(path.join(dir, '.leashr', '.gitattributes'), 'utf8'), 'bin/*.sh text eol=lf\n');
  assert.ok(!fs.existsSync(path.join(dir, '.leashr', 'cap.json')), 'no cap amount is invented');
  assert.match(result.text, /Spending cap: none set/);
  const settings = settingsOf(dir);
  const guard = 'node "$CLAUDE_PROJECT_DIR/.leashr/bin/hook.js"';
  assert.deepEqual(settings.hooks.PreToolUse, [
    { matcher: '^(Read|Grep|Glob|LS|NotebookRead)$', hooks: [{ type: 'command', command: `[ -d "$CLAUDE_PROJECT_DIR/.leashr" ] && command -v node >/dev/null 2>&1 || exit 0; ${guard}`, timeout: 10 }] },
    { matcher: '^(?!(Read|Grep|Glob|LS|NotebookRead)$)', hooks: [{ type: 'command', command: `[ -d "$CLAUDE_PROJECT_DIR/.leashr" ] && command -v node >/dev/null 2>&1 || exit 0; ${guard}`, timeout: 10, onFailure: 'block' }] },
  ], 'CA-29 CA-30: one process per call; reads open on a timeout, the rest closed');
  assert.deepEqual(settings.hooks.UserPromptSubmit[0].hooks[0], { type: 'command', command: `${BIN('cap.js')} prompt`, timeout: 10 }, 'CA-31: a prompt is never blocked by a hook failure');
  assert.equal(settings.hooks.PostToolUseFailure[0].hooks[0].command, `${BIN('learn.js')} record`);
  assert.equal(settings.hooks.PostToolUseFailure[0].hooks[0].onFailure, undefined, 'learn observes, it never blocks');
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, SESSION_START);
  assert.deepEqual(settings.statusLine, STATUS_LINE);
  const shared = JSON.stringify(settings);
  assert.ok(!shared.includes(dir.replace(/\\/g, '/')) && !shared.includes(dir.replace(/\\/g, '\\\\')), 'no machine-specific path in shared settings');
  assert.equal(settings.env, undefined, 'project settings must not carry OTel switches');
  assert.match(result.text, /CLAUDE_CODE_ENABLE_TELEMETRY=1/);
});

test('second run is idempotent', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const before = snapshot(dir);
  const second = init({ target: dir, userSettings: NO_USER });
  assert.deepEqual(snapshot(dir), before);
  assert.ok(second.plan.every((step) => ['same', 'keep'].includes(step.kind)), second.text);
});

test('merges into existing settings without dropping anything', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.claude'));
  const existing = {
    permissions: { allow: ['Bash(npm test)'] },
    env: { FOO: 'bar' },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other-guard.js' }] }], Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] },
  };
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(existing));
  fs.mkdirSync(path.join(dir, '.leashr'));
  fs.writeFileSync(path.join(dir, '.leashr', 'rules.json'), '{"version":1,"rules":[]}');
  init({ target: dir, userSettings: NO_USER });
  const settings = settingsOf(dir);
  assert.deepEqual(settings.permissions, existing.permissions);
  assert.deepEqual(settings.env, existing.env);
  assert.deepEqual(settings.hooks.Stop, existing.hooks.Stop);
  assert.equal(settings.hooks.PreToolUse.length, 3);
  assert.deepEqual(settings.hooks.PreToolUse[0], existing.hooks.PreToolUse[0]);
  assert.equal(fs.readFileSync(path.join(dir, '.leashr', 'rules.json'), 'utf8'), '{"version":1,"rules":[]}');
});

test('--dry-run prints the diff and writes nothing', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{\n  "model": "x"\n}\n');
  const before = snapshot(dir);
  const result = spawnSync(process.execPath, [INIT, '--target', dir, '--dry-run', '--user-settings', NO_USER], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(dir), before);
  assert.match(result.stdout, /\+\+\+ \.claude\/settings\.json \(planned\)/);
  assert.match(result.stdout, /^- {3}"model": "x"$/m);
  assert.match(result.stdout, /^\+ {3}"model": "x",$/m);
  assert.match(result.stdout, /^\+ .*hook\.js/m);
  assert.match(result.stdout, /Dry run: nothing was written/);
});

test('refuses to write through a link that leaves the target', () => {
  const dir = tempDir();
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, 'settings.json'), '{"keep":true}');
  fs.symlinkSync(outside, path.join(dir, '.claude'), 'junction');
  const before = snapshot(outside);
  assert.throws(() => init({ target: dir, userSettings: NO_USER }), (error) => error instanceof InitError && /outside the target/.test(error.message));
  assert.deepEqual(snapshot(outside), before);
  assert.ok(!fs.existsSync(path.join(dir, '.leashr')), 'nothing written in the target either');
});

test('invalid existing settings stop the run before any write', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{ broken');
  assert.throws(() => init({ target: dir, userSettings: NO_USER }), InitError);
  assert.ok(!fs.existsSync(path.join(dir, '.leashr')));
});

test('target must exist; endpoint must be local', () => {
  assert.throws(() => init({ target: path.join(tempDir(), 'missing'), userSettings: NO_USER }), InitError);
  assert.throws(() => parseArgs(['--target', '.', '--endpoint', 'https://collector.example.test:4318']), InitError);
});

test('user scope merges OTel env without overwriting a different value', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ env: { OTEL_LOGS_EXPORTER: 'console', KEEP: '1' }, model: 'm' }));
  const result = init({ target: dir, scope: 'user' });
  assert.equal(result.conflicts, 1);
  const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(settings.env.OTEL_LOGS_EXPORTER, 'console');
  assert.equal(settings.env.KEEP, '1');
  assert.equal(settings.model, 'm');
  assert.equal(settings.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(settings.env.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/json');
  assert.equal(settings.env.OTEL_RESOURCE_ATTRIBUTES, undefined);
  const again = init({ target: dir, scope: 'user' });
  assert.equal(again.plan[0].kind, 'same');
  assert.deepEqual(Object.keys(otelEnv('http://127.0.0.1:4318')).filter((k) => settings.env[k] === undefined), []);
});

test('installed runtime works as a hook from the target', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const evaluate = path.join(dir, '.leashr', 'bin', 'evaluate.js');
  const denied = spawnSync(process.execPath, [evaluate], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    input: JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'git push --force' } }),
    encoding: 'utf8',
  });
  assert.equal(denied.status, 2);
  const mission = path.join(dir, '.leashr', 'bin', 'mission.js');
  assert.equal(spawnSync(process.execPath, [mission, 'start', 'alpha', '--dir', dir], { encoding: 'utf8' }).status, 0);
  spawnSync(process.execPath, [mission, 'session-start'], { env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, input: JSON.stringify({ session_id: 's', source: 'startup' }), encoding: 'utf8' });
  const types = readProjectEvents(dir).events.map((e) => e.type);
  assert.deepEqual(types, ['guard.denied', 'mission.started', 'mission.session']);
});

test('the shared events.js is identical in every skill', () => {
  const owners = fs.readdirSync(SKILLS).filter((name) => fs.existsSync(path.join(SKILLS, name, 'scripts', 'events.js'))).sort();
  assert.deepEqual(owners, ['lsh-advisor', 'lsh-agents', 'lsh-audit', 'lsh-cap', 'lsh-context', 'lsh-cost', 'lsh-learn', 'lsh-mission', 'lsh-pr', 'lsh-prove', 'lsh-review', 'lsh-rules', 'lsh-ship', 'lsh-status', 'lsh-sync']);
  const reference = fs.readFileSync(path.join(SKILLS, 'lsh-mission', 'scripts', 'events.js'), 'utf8');
  for (const name of owners) assert.equal(fs.readFileSync(path.join(SKILLS, name, 'scripts', 'events.js'), 'utf8'), reference, name);
});

function withSettings(dir, file, data) {
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', file), JSON.stringify(data));
}

test('an existing project statusline is never replaced silently: CONFLICT, or chained on request', () => {
  const dir = tempDir();
  const theirs = { type: 'command', command: 'bash ~/my-status.sh', padding: 0 };
  withSettings(dir, 'settings.json', { statusLine: theirs });
  const first = init({ target: dir, userSettings: NO_USER });
  assert.equal(first.conflicts, 1);
  assert.match(first.text, /CONFLICT\s+\.claude\/settings\.json\s+\(a statusLine is already set in \.claude\/settings\.json; not replaced/);
  assert.deepEqual(settingsOf(dir).statusLine, theirs);
  assert.ok(!fs.existsSync(path.join(dir, '.leashr', 'statusline-chain.json')));
  assert.equal(settingsOf(dir).hooks.PreToolUse.length, 2, 'the rest of the install still happens');

  const chained = init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  assert.equal(chained.conflicts, 0);
  assert.deepEqual(settingsOf(dir).statusLine, STATUS_LINE);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.leashr', 'statusline-chain.json'), 'utf8')), { command: 'bash ~/my-status.sh', from: '.claude/settings.json', statusLine: theirs });
  const before = snapshot(dir);
  const again = init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  assert.deepEqual(snapshot(dir), before);
  assert.equal(again.conflicts, 0);
});

test('a user-level statusline would be hidden: info unless chained; the user file is only read', () => {
  const dir = tempDir();
  const userDir = tempDir();
  const userFile = path.join(userDir, 'settings.json');
  const userText = JSON.stringify({ statusLine: { type: 'command', command: 'node ~/.orca/status.js' } });
  fs.writeFileSync(userFile, userText);
  assert.equal(init({ target: dir, userSettings: userFile, dryRun: true }).plan.filter((s) => s.kind === 'info').length, 1);
  const result = init({ target: dir, userSettings: userFile, chainStatusline: true });
  assert.equal(result.conflicts, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.leashr', 'statusline-chain.json'), 'utf8')).command, 'node ~/.orca/status.js');
  assert.equal(fs.readFileSync(userFile, 'utf8'), userText);
});

test('unreadable user settings: no statusline is added blindly', () => {
  const dir = tempDir();
  const userFile = path.join(tempDir(), 'settings.json');
  fs.writeFileSync(userFile, '{ "statusLine": { "command": "x\\q" } }');
  const result = init({ target: dir, userSettings: userFile });
  assert.equal(result.conflicts, 1);
  assert.match(result.text, /not valid JSON, so an existing statusline cannot be ruled out/);
  assert.equal(settingsOf(dir).statusLine, undefined);
  assert.equal(settingsOf(dir).hooks.PreToolUse.length, 2);
});

test('a statusline in settings.local.json wins over the project one: always a CONFLICT', () => {
  const dir = tempDir();
  withSettings(dir, 'settings.local.json', { statusLine: { type: 'command', command: 'echo local' } });
  const result = init({ target: dir, userSettings: NO_USER, chainStatusline: true });
  assert.equal(result.conflicts, 1);
  assert.match(result.text, /CONFLICT\s+\.claude\/settings\.local\.json/);
  assert.equal(settingsOf(dir).statusLine, undefined);
});

test('installed cap, learn and audit runtimes work from the target', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
  const bin = (name) => path.join(dir, '.leashr', 'bin', name);
  const call = JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' });
  assert.equal(spawnSync(process.execPath, [bin('cap.js'), 'guard'], { env, input: call, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [bin('cap.js'), 'kill', '--reason', 'test'], { env, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [bin('cap.js'), 'guard'], { env, input: call, encoding: 'utf8' }).status, 2);
  const failure = JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1', error: 'Exit code 1' });
  assert.equal(spawnSync(process.execPath, [bin('learn.js'), 'record'], { env, input: failure, encoding: 'utf8' }).status, 0);
  const audit = spawnSync(process.execPath, [bin('audit.js'), '--dir', dir, '--all', '--format', 'jsonl'], { encoding: 'utf8' });
  assert.deepEqual(audit.stdout.trim().split('\n').map((l) => JSON.parse(l).type), ['cap.deferred', 'cap.kill_on', 'cap.denied', 'tool.failed']);
});

// --update-runtime: replace a Leashr runtime file by the one of this skill, only when it is a version Leashr shipped.
const crypto = require('node:crypto');
const sha = (text) => crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const binFile = (dir, name) => path.join(dir, '.leashr', 'bin', name);
const OLD_CAP = '// an older shipped cap.js\nprocess.exit(0);\n';
const known = { 'cap.js': [sha(OLD_CAP)] };

function installedProject() {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER });
  return dir;
}

test('update-runtime: a known older runtime is replaced, a dry run shows the diff and writes nothing, a second run changes nothing', () => {
  const dir = installedProject();
  fs.writeFileSync(binFile(dir, 'cap.js'), OLD_CAP);
  assert.equal(init({ target: dir, userSettings: NO_USER, knownRuntime: known }).conflicts, 1, 'plain init keeps reporting CONFLICT');
  assert.equal(fs.readFileSync(binFile(dir, 'cap.js'), 'utf8'), OLD_CAP);
  const before = snapshot(dir);
  const dry = init({ target: dir, updateRuntime: true, dryRun: true, knownRuntime: known });
  assert.equal(dry.conflicts, 0);
  assert.match(dry.text, /update\s+\.leashr\/bin\/cap\.js/);
  assert.match(dry.text, /^- \/\/ an older shipped cap\.js$/m);
  assert.match(dry.text, /Dry run: nothing was written/);
  assert.deepEqual(snapshot(dir), before);
  const real = init({ target: dir, updateRuntime: true, knownRuntime: known });
  assert.equal(real.conflicts, 0);
  assert.equal(fs.readFileSync(binFile(dir, 'cap.js'), 'utf8'), fs.readFileSync(path.join(SKILLS, 'lsh-cap', 'scripts', 'cap.js'), 'utf8'));
  const again = snapshot(dir);
  const second = init({ target: dir, updateRuntime: true, knownRuntime: known });
  assert.deepEqual(snapshot(dir), again);
  assert.ok(!/\bupdate\b\s+\.leashr/.test(second.text));
});

test('update-runtime: a file the user changed is never replaced without --force, and --force keeps a backup', () => {
  const dir = installedProject();
  const mine = '// my own tweak\nprocess.exit(0);\n';
  fs.writeFileSync(binFile(dir, 'cap.js'), mine);
  const result = init({ target: dir, updateRuntime: true, knownRuntime: known });
  assert.equal(result.conflicts, 1);
  assert.match(result.text, /CONFLICT\s+\.leashr\/bin\/cap\.js.*--force/);
  assert.equal(fs.readFileSync(binFile(dir, 'cap.js'), 'utf8'), mine);
  const forced = init({ target: dir, updateRuntime: true, force: true, knownRuntime: known });
  assert.equal(forced.conflicts, 0);
  assert.equal(fs.readFileSync(binFile(dir, 'cap.js'), 'utf8'), fs.readFileSync(path.join(SKILLS, 'lsh-cap', 'scripts', 'cap.js'), 'utf8'));
  assert.equal(fs.readFileSync(`${binFile(dir, 'cap.js')}.user-backup`, 'utf8'), mine);
});

test('update-runtime: a known version with other line endings is still recognised; a missing file is installed', () => {
  const dir = installedProject();
  fs.writeFileSync(binFile(dir, 'cap.js'), OLD_CAP.replace(/\n/g, '\r\n'));
  fs.rmSync(binFile(dir, 'learn.js'));
  const result = init({ target: dir, updateRuntime: true, knownRuntime: known });
  assert.equal(result.conflicts, 0);
  assert.ok(fs.existsSync(binFile(dir, 'learn.js')));
  assert.notEqual(fs.readFileSync(binFile(dir, 'cap.js'), 'utf8'), OLD_CAP);
});

test('CA-32 update-runtime on a current project touches nothing but .leashr/bin: rules.json, which holds only the user\'s changes, stays as it is', () => {
  const dir = installedProject();
  fs.writeFileSync(binFile(dir, 'cap.js'), OLD_CAP);
  const rulesFile = path.join(dir, '.leashr', 'rules.json');
  const mine = { ...JSON.parse(OVERLAY_RULES), disabled: ['ask-leashr-shell-write'], rules: [{ id: 'mine', decision: 'deny', tool: 'Bash', command: 'mine' }] };
  fs.writeFileSync(rulesFile, JSON.stringify(mine));
  fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), '{"version":1,"day_usd":5}');
  const before = snapshot(dir);
  const result = init({ target: dir, updateRuntime: true, knownRuntime: known });
  const after = snapshot(dir);
  const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
  assert.deepEqual(changed, [path.join('.leashr', 'bin', 'cap.js')]);
  assert.match(result.text, /holds only your changes \(1 rule\(s\), 1 disabled default\(s\)\)/);
  assert.match(result.text, /git commit -m "chore: update Leashr to \d+\.\d+\.\d+"/, 'CA-35: one commit, in English');
  assert.match(result.text, /never push a Leashr update to the default branch/);
  assert.match(result.text, /git add \.leashr$/m);
});

test('CA-32 update-runtime migrates a complete rules.json (before 0.1.11) to the user\'s changes only, once, without losing a rule or a check', () => {
  const dir = installedProject();
  const file = path.join(dir, '.leashr', 'rules.json');
  const rules = JSON.parse(fs.readFileSync(path.join(SKILLS, 'lsh-rules', 'scripts', 'default-rules.json'), 'utf8'));
  const lot1ForcePush = { id: 'deny-git-force-push', decision: 'deny', tool: 'Bash', command: '\\bgit\\b.*\\bpush\\b.*(?:\\s--force|\\s-[a-zA-Z]*f[a-zA-Z]*\\b|\\s\\+\\S)', reason: 'Force push rewrites shared history.' };
  rules.rules = rules.rules
    .filter((r) => r.id !== 'deny-review-writes')
    .map((r) => (r.id === 'deny-git-force-push' ? lot1ForcePush : r.id === 'ask-sudo' ? { ...r, reason: 'mine' } : r));
  const own = { id: 'deny-my-deploy', decision: 'deny', tool: 'Bash', command: '\\bmy-deploy\\b' };
  const allowDropped = rules.rules.find((r) => r.decision === 'allow');
  rules.rules = rules.rules.filter((r) => r.id !== allowDropped.id);
  rules.rules.push(own);
  const legacy = JSON.stringify(rules);
  fs.writeFileSync(file, legacy);
  const before = snapshot(dir);
  const dry = init({ target: dir, updateRuntime: true, dryRun: true });
  assert.deepEqual(snapshot(dir), before);
  assert.match(dry.text, /update\s+\.leashr\/rules\.json\s+\(only your changes are kept/);
  assert.match(dry.text, new RegExp(`"disabled" ?: ?${allowDropped.id}|"disabled": ${allowDropped.id}|listed in "disabled": ${allowDropped.id}`));
  assert.match(dry.text, /now on: deny-review-writes/);
  init({ target: dir, updateRuntime: true });
  const overlay = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(overlay.extends, 'leashr-defaults');
  assert.deepEqual(overlay.disabled, [allowDropped.id], 'an allow default the file did not have stays off');
  assert.deepEqual(overlay.rules.map((r) => r.id).sort(), ['ask-sudo', 'deny-my-deploy'], 'the user\'s rule and the changed default only');
  assert.equal(fs.readFileSync(`${file}.user-backup`, 'utf8'), legacy, 'the complete file is kept as a backup');
  const { loadRules, decide } = require('../../lsh-rules/scripts/evaluate.js');
  const after = loadRules(file);
  const ids = new Map(after.rules.map((r) => [r.id, r.decision]));
  assert.equal(after.rules.find((r) => r.id === 'ask-sudo').reason, 'mine', 'the user change of a default is kept');
  assert.equal(ids.get('deny-my-deploy'), 'deny');
  assert.equal(ids.get('deny-review-writes'), 'deny', 'a deny default the file lacked is on: a check is added, none lost');
  assert.ok(!ids.has(allowDropped.id));
  assert.equal(decide(after, 'Bash', { command: 'git push --force origin x' }).decision, 'deny', 'the outdated force-push rule is now the current default');
  const once = snapshot(dir);
  const second = init({ target: dir, updateRuntime: true });
  assert.deepEqual(snapshot(dir), once, 'a second update changes nothing, rules.json included');
  assert.ok(second.plan.some((s) => s.file === file && s.kind === 'same'));
});

test('CA-32 a complete rules.json that cannot be migrated safely is kept complete (fail closed) and still works', () => {
  const dir = installedProject();
  const file = path.join(dir, '.leashr', 'rules.json');
  fs.writeFileSync(file, '{ not json');
  const result = init({ target: dir, updateRuntime: true });
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  assert.match(result.text, /info\s+\.leashr\/rules\.json\s+\(kept complete, not migrated/);
});

for (const stale of ['evaluate.js', 'hook.js', 'default-rules.json']) {
  test(`review #241: a complete rules.json is not migrated while ${stale} is in CONFLICT (an older one ignores "extends")`, () => {
    const dir = installedProject();
    const file = path.join(dir, '.leashr', 'rules.json');
    const legacy = fs.readFileSync(path.join(SKILLS, 'lsh-rules', 'scripts', 'default-rules.json'), 'utf8');
    fs.writeFileSync(file, legacy);
    fs.writeFileSync(binFile(dir, stale), `${fs.readFileSync(binFile(dir, stale), 'utf8').trimEnd()}\n${stale.endsWith('.json') ? '' : '// mine'}\n\n`);
    const result = init({ target: dir, updateRuntime: true });
    assert.equal(result.conflicts, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), legacy, 'rules.json stays complete');
    assert.ok(!fs.existsSync(`${file}.user-backup`));
    assert.ok(result.text.includes(`.leashr/rules.json  (kept complete, not migrated: ${stale} was not replaced (CONFLICT)`), result.text);
    const { loadRules, decide } = require('../../lsh-rules/scripts/evaluate.js');
    assert.equal(decide(loadRules(file), 'Bash', { command: 'git push --force origin x' }).decision, 'deny');
    const forced = init({ target: dir, updateRuntime: true, force: true });
    assert.equal(forced.conflicts, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).extends, 'leashr-defaults', 'migrated once the runtime is current');
  });
}

test('C: a fresh install holds only the user\'s changes in rules.json', () => {
  const result = init({ target: installedProject(), updateRuntime: true, dryRun: true });
  assert.match(result.text, /holds only your changes \(0 rule\(s\), 0 disabled default\(s\)\)/);
});

test('update-runtime refuses a bin folder that is a link out of the target, the user scope, and --force alone', () => {
  const dir = installedProject();
  const outside = tempDir();
  fs.rmSync(path.join(dir, '.leashr', 'bin'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, '.leashr', 'bin'), 'junction');
  assert.throws(() => init({ target: dir, updateRuntime: true, knownRuntime: known }), InitError);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.throws(() => init({ target: dir, scope: 'user', updateRuntime: true }), /project scope/);
  assert.throws(() => parseArgs(['--target', dir, '--force']), /--update-runtime/);
  assert.equal(parseArgs(['--target', dir, '--update-runtime', '--force', '--dry-run']).updateRuntime, true);
});

test('update-runtime through the command line', () => {
  const dir = installedProject();
  fs.writeFileSync(binFile(dir, 'cap.js'), '// something nobody shipped\n');
  const run = (...args) => spawnSync(process.execPath, [INIT, '--target', dir, ...args], { encoding: 'utf8' });
  assert.equal(run('--update-runtime').status, 3);
  assert.equal(run('--update-runtime', '--force').status, 0);
  assert.equal(run('--update-runtime').status, 0);
  assert.equal(run('--force').status, 1);
});

test('the manifest of shipped runtime versions lists every runtime file of this skill set', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'runtime-hashes.json'), 'utf8'));
  const { RUNTIME, OPTIONAL_RUNTIME } = require('../scripts/init.js');
  for (const item of [...RUNTIME, ...OPTIONAL_RUNTIME]) {
    const name = path.basename(item.to);
    const current = sha(fs.readFileSync(item.from, 'utf8'));
    assert.ok((manifest[name] || []).includes(current), `${name}: add sha256 ${current} to scripts/runtime-hashes.json`);
  }
});

test('CA-08 a user statusline that is kept exits 0 with an info line proposing --chain-statusline; a project statusline stays exit 3', () => {
  const dir = tempDir();
  const userSettings = path.join(tempDir(), 'settings.json');
  fs.writeFileSync(userSettings, JSON.stringify({ statusLine: { type: 'command', command: 'echo mine' } }));
  const result = spawnSync(process.execPath, [INIT, '--target', dir, '--scope', 'project', '--user-settings', userSettings], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /info\s+\.claude\/settings\.json.*kept as it is.*--chain-statusline/);
  assert.doesNotMatch(result.stdout, /CONFLICT|Exit code 3/);
  assert.ok(fs.existsSync(path.join(dir, '.leashr', 'bin')));
  assert.equal(settingsOf(dir).statusLine, undefined);

  const project = tempDir();
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo project' } }));
  const conflict = spawnSync(process.execPath, [INIT, '--target', project, '--scope', 'project', '--user-settings', NO_USER], { encoding: 'utf8' });
  assert.equal(conflict.status, 3);
  assert.match(conflict.stdout, /CONFLICT\s+\.claude\/settings\.json/);
  assert.match(conflict.stdout, /Exit code 3: everything else was written and works/);
});

test('CA-08 real failures keep a non-zero exit code', () => {
  const dir = tempDir();
  const bad = spawnSync(process.execPath, [INIT, '--target', dir, '--force'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  const badUser = path.join(tempDir(), 'settings.json');
  fs.writeFileSync(badUser, '{ not json');
  const unreadable = spawnSync(process.execPath, [INIT, '--target', dir, '--user-settings', badUser], { encoding: 'utf8' });
  assert.equal(unreadable.status, 3);
  assert.match(unreadable.stdout, /CONFLICT/);
});

test('CA-09 CA-33 --update-runtime adds the machine files to an existing .leashr/.gitignore and touches nothing else', () => {
  const dir = installedProject();
  const file = path.join(dir, '.leashr', '.gitignore');
  fs.writeFileSync(file, 'state/\r\nmine/');
  const settingsBefore = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8');
  const dry = init({ target: dir, updateRuntime: true, dryRun: true });
  assert.match(dry.text, /\+\s*\*\.user-backup/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'state/\r\nmine/');
  init({ target: dir, updateRuntime: true });
  const expected = 'state/\r\nmine/\r\n*.user-backup\r\nstatusline-chain.json\r\n*.tmp\r\n';
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), settingsBefore);
  const again = init({ target: dir, updateRuntime: true });
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.ok(again.plan.some((s) => s.file === file && s.kind === 'same'));
});

test('CA-12 --context declares PreCompact, PostCompact and SessionStart(compact) and copies context.js; idempotent; nothing without the flag', () => {
  const plain = tempDir();
  init({ target: plain, userSettings: NO_USER });
  const plainSettings = JSON.parse(fs.readFileSync(path.join(plain, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(plainSettings.hooks).sort(), ['PostToolUseFailure', 'PreToolUse', 'SessionStart', 'UserPromptSubmit']);
  assert.ok(!fs.existsSync(path.join(plain, '.leashr', 'bin', 'context.js')));

  const dir = tempDir();
  const dry = init({ target: dir, userSettings: NO_USER, context: true, dryRun: true });
  assert.match(dry.text, /\+ .*context\.js\\" hook pre-compact/);
  assert.equal(GITIGNORE.split('\n').includes('statusline-chain.json'), true);
  assert.ok(!fs.existsSync(path.join(dir, '.claude')), 'dry run writes nothing');
  init({ target: dir, userSettings: NO_USER, context: true });
  const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.hooks.PreCompact[0].hooks[0].command, `${BIN('context.js')} hook pre-compact`);
  assert.equal(settings.hooks.PostCompact[0].hooks[0].command, `${BIN('context.js')} hook post-compact`);
  const start = settings.hooks.SessionStart.find((g) => g.hooks[0].command.includes('context.js'));
  assert.equal(start.matcher, 'compact');
  assert.equal(start.hooks[0].command, `${BIN('context.js')} hook session-start`);
  assert.equal(fs.readFileSync(path.join(dir, '.leashr', 'bin', 'context.js'), 'utf8'), fs.readFileSync(path.join(SKILLS, 'lsh-context', 'scripts', 'context.js'), 'utf8'));
  const before = snapshot(dir);
  const again = init({ target: dir, userSettings: NO_USER, context: true });
  assert.equal(again.conflicts, 0);
  assert.deepEqual(snapshot(dir), before, 'second run changes nothing');

  const auto = tempDir();
  init({ target: auto, userSettings: NO_USER, context: true, autoResume: true });
  const autoStart = JSON.parse(fs.readFileSync(path.join(auto, '.claude', 'settings.json'), 'utf8')).hooks.SessionStart.find((g) => g.hooks[0].command.includes('context.js'));
  assert.equal(autoStart.matcher, 'compact|clear|startup');
  assert.match(autoStart.hooks[0].command, /session-start --auto-resume$/);
  assert.throws(() => init({ target: tempDir(), userSettings: NO_USER, autoResume: true }), /--auto-resume needs --context/);
});

test('--advisor adds one PreToolUse hook on shell and edit tools and copies advisor.js; update-runtime and check see it once installed', () => {
  const dir = tempDir();
  init({ target: dir, userSettings: NO_USER, advisor: true });
  const groups = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).hooks.PreToolUse;
  const advisor = groups.filter((g) => g.hooks[0].command.includes('advisor.js'));
  assert.equal(advisor.length, 1);
  assert.equal(advisor[0].matcher, 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit');
  assert.equal(advisor[0].hooks[0].command, `${BIN('advisor.js')} hook`);
  assert.ok(fs.existsSync(path.join(dir, '.leashr', 'bin', 'advisor.js')));
  const { installedRuntime } = require('../scripts/init.js');
  assert.ok(installedRuntime(dir).some((i) => i.to === '.leashr/bin/advisor.js'));
  assert.ok(!installedRuntime(dir).some((i) => i.to === '.leashr/bin/context.js'), 'context.js is not installed here');
  const check = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'check.js'), '--target', dir], { encoding: 'utf8' });
  assert.match(check.stdout, /current\s+\.leashr\/bin\/advisor\.js/);
  assert.throws(() => init({ target: dir, userSettings: NO_USER, advisor: true, updateRuntime: true }), /project scope, without --update-runtime/);
});
