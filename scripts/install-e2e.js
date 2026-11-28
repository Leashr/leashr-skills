#!/usr/bin/env node
'use strict';
// End-to-end install test (#81): pack the package, install the tarball in an empty project, run `leashr init`,
// check what was written, make the installed hook refuse a dangerous command for real, then uninstall.
// Everything happens in a temp directory (with spaces in its name); HOME, USERPROFILE and CLAUDE_CONFIG_DIR are
// redirected there, so nothing of the real user profile is read or written. The only npm call that installs is
// `npm install <local tarball>` (zero dependencies). Nothing is published.
// Usage: node scripts/install-e2e.js [--keep]
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const KEEP = process.argv.includes('--keep');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const results = [];
let failed = false;

function step(name, ok, detail = '') {
  results.push({ name, ok });
  if (!ok) failed = true;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${String(detail).split('\n').join('\n      ')}` : ''}\n`);
}

function run(cmd, args, options = {}) {
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
  return spawnSync(shell ? `"${cmd}"` : cmd, shell ? args.map((a) => `"${a}"`) : args, { encoding: 'utf8', shell, ...options });
}

const tail = (result, n = 6) => `${result.stdout}${result.stderr}`.trim().split('\n').slice(-n).join('\n');
const DENY = /"permissionDecision"\s*:\s*"deny"/;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leashr e2e '));
const home = path.join(tmp, 'home');
const project = path.join(tmp, 'my project');
fs.mkdirSync(home);
fs.mkdirSync(project);
const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), npm_config_update_notifier: 'false' };
delete env.CLAUDE_PROJECT_DIR;

try {
  process.stdout.write(`node ${process.version} ${process.platform}/${process.arch}\ntemp: ${tmp}\n`);

  const pack = run(NPM, ['pack', '--json', '--pack-destination', tmp], { cwd: ROOT, env });
  let tarball;
  try {
    const info = JSON.parse(pack.stdout)[0];
    tarball = path.join(tmp, info.filename);
    step('npm pack', pack.status === 0 && fs.existsSync(tarball), `${info.filename}, ${info.entryCount} files, ${info.size} bytes`);
  } catch {
    step('npm pack', false, pack.stdout + pack.stderr);
    throw new Error('pack failed');
  }

  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"e2e-empty","version":"0.0.0","private":true}\n');
  const install = run(NPM, ['install', '--no-audit', '--no-fund', tarball], { cwd: project, env });
  const pkgDir = path.join(project, 'node_modules', 'leashr');
  step('npm install tarball in an empty project', install.status === 0 && fs.existsSync(path.join(pkgDir, 'bin', 'leashr.js')), install.stderr.trim());

  const shim = path.join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'leashr.cmd' : 'leashr');
  const version = run(shim, ["--version"], { cwd: project, env });
  const expected = require(path.join(ROOT, 'package.json')).version;
  step('installed bin shim answers --version', version.status === 0 && version.stdout.trim() === expected, `got "${version.stdout.trim()}", expected "${expected}"`);

  const dry = run(shim, ['init', '--dry-run'], { cwd: project, env });
  step('init --dry-run writes nothing', dry.status === 0 && !fs.existsSync(path.join(project, '.claude')) && !fs.existsSync(path.join(project, '.leashr')), tail(dry, 3));

  const init = run(shim, ['init'], { cwd: project, env });
  step('init exits 0', init.status === 0, tail(init));

  const settingsFile = path.join(project, '.claude', 'settings.json');
  const settingsText = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '{}';
  let settings = {};
  try {
    settings = JSON.parse(settingsText);
  } catch (error) {
    step('settings.json is valid JSON', false, error.message);
  }
  const commands = (event) => ((settings.hooks && settings.hooks[event]) || []).flatMap((group) => (group.hooks || []).map((hook) => hook.command));
  const pre = commands('PreToolUse');
  const guard = pre.find((command) => /evaluate\.js/.test(command));
  step('PreToolUse hook points at .leashr/bin/evaluate.js', Boolean(guard), JSON.stringify(pre));
  step('settings.json holds no absolute path of the temp dir', !settingsText.includes(tmp) && !settingsText.includes(tmp.replace(/\\/g, '\\\\')));

  const runtime = ['evaluate.js', 'mission.js', 'events.js', 'cap.js', 'learn.js', 'audit.js'].map((file) => path.join(project, '.leashr', 'bin', file));
  const missing = runtime.filter((file) => !fs.existsSync(file));
  step('runtime files copied to .leashr/bin', missing.length === 0, missing.join('\n'));
  const leashrFiles = fs.existsSync(path.join(project, '.leashr')) ? fs.readdirSync(path.join(project, '.leashr')) : [];
  step('rules file written in .leashr', leashrFiles.some((name) => /rules/.test(name)), leashrFiles.join(', '));

  const again = run(shim, ['init'], { cwd: project, env });
  step('second init is idempotent (exit 0, unchanged)', again.status === 0 && /unchanged/i.test(again.stdout), tail(again, 3));

  // The hook runs exactly as configured, the way Claude Code runs it: through a POSIX shell, CLAUDE_PROJECT_DIR set.
  const hookEnv = { ...env, CLAUDE_PROJECT_DIR: project };
  const sh = process.platform === 'win32' ? 'bash' : 'sh';
  const fire = (command, raw) => {
    const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, session_id: 'e2e-session', cwd: project };
    return run(sh, ['-c', guard], { cwd: project, env: hookEnv, input: raw === undefined ? JSON.stringify(event) : raw });
  };
  if (guard) {
    const push = fire(['git', 'push', '--force', 'origin', 'main'].join(' '));
    step('hook refuses a force push (real hook process, as configured)', DENY.test(push.stdout) || push.status === 2, `exit=${push.status}\n${tail(push, 4)}`);
    const rm = fire('rm -rf /');
    step('hook refuses rm -rf /', DENY.test(rm.stdout) || rm.status === 2, `exit=${rm.status}\n${tail(rm, 4)}`);
    const benign = fire('ls -la');
    step('hook lets a benign command through', benign.status === 0 && !DENY.test(benign.stdout), `exit=${benign.status}\n${tail(benign, 4)}`);
    const broken = fire('', '{"tool_na');
    step('hook does not wave through a truncated event', DENY.test(broken.stdout) || broken.status !== 0, `exit=${broken.status}\n${tail(broken, 4)}`);
    const state = path.join(project, '.mission', 'events');
    const files = fs.existsSync(state) ? fs.readdirSync(state, { recursive: true }).map(String).filter((name) => /\.jsonl$/.test(name)) : [];
    const lines = files.flatMap((name) => fs.readFileSync(path.join(state, name), 'utf8').split('\n')).filter(Boolean);
    step('audit journal records the refusal', lines.some((line) => /deny|denied/.test(line)), `${lines.length} line(s) in ${files.join(', ') || 'no jsonl file'}`);
  }

  const dryDown = run(shim, ['uninstall', '--dry-run'], { cwd: project, env });
  step('uninstall --dry-run exits 0 and writes nothing', dryDown.status === 0 && /Dry run: nothing was written/.test(dryDown.stdout) && fs.existsSync(path.join(project, '.leashr', 'bin')), tail(dryDown));
  const down = run(shim, ['uninstall'], { cwd: project, env });
  step('uninstall exits 0', down.status === 0, tail(down));
  const after = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '';
  step('uninstall removed hooks and runtime', !/\.leashr\/bin/.test(after.replace(/\\\\/g, '/')) && !fs.existsSync(path.join(project, '.leashr', 'bin')), after.slice(0, 300));
  const downAgain = run(shim, ['uninstall'], { cwd: project, env });
  step('second uninstall is idempotent (exit 0, nothing deleted or updated)', downAgain.status === 0 && !/^s+(delete|update)s/m.test(downAgain.stdout), tail(downAgain, 3));
  step('uninstall keeps the audit journal', fs.existsSync(path.join(project, '.mission', 'events')), 'journal missing');
} catch (error) {
  if (error.message !== 'pack failed') step('unexpected error', false, error.stack);
} finally {
  if (KEEP) process.stdout.write(`kept: ${tmp}\n`);
  else fs.rmSync(tmp, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
process.stdout.write(`\n${passed}/${results.length} steps passed\n`);
process.exit(failed ? 1 : 0);
