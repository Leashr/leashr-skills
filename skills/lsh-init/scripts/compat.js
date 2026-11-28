'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MATRIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'compat.json'), 'utf8'));
const RUNTIME_HASHES = path.join(__dirname, 'runtime-hashes.json');

function parseVersion(text) {
  const match = typeof text === 'string' ? /^\s*v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(text) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

function checkClaudeCode(version) {
  const { min, tested } = MATRIX.claudeCode;
  const parsed = parseVersion(version);
  const proved = tested.join(', ');
  const unverified = 'The hooks, the statusline and the OpenTelemetry settings have not been verified on it';
  const hint = 'Run check.js for the state of the installed runtime';
  if (!parsed) {
    return { status: 'unknown', version: null, line: 'Claude Code version not detected', warning: `Claude Code version not detected (\`claude --version\` failed or is not on the PATH). Leashr is proved on ${proved} only. ${unverified}. ${hint}.` };
  }
  const shown = parsed.join('.');
  if (tested.includes(shown)) return { status: 'tested', version: shown, line: `Claude Code ${shown}: proved (tested on ${proved})`, warning: null };
  const highest = tested.map(parseVersion).sort(compareVersions).pop();
  if (compareVersions(parsed, parseVersion(min)) < 0) {
    return { status: 'older', version: shown, line: `Claude Code ${shown}: older than the minimum ${min}`, warning: `Claude Code ${shown} is older than the minimum ${min} (proved on ${proved}). Hook payloads and settings keys may differ: Leashr is not supported there. ${unverified}. ${hint}.` };
  }
  if (compareVersions(parsed, highest) > 0) {
    return { status: 'newer', version: shown, line: `Claude Code ${shown}: newer than the proved version ${proved}, not proved`, warning: `Claude Code ${shown} is newer than the proved version ${proved}. ${unverified}. If Claude Code changed a payload or a settings format, a hook can fail closed (block) instead of allowing. ${hint}.` };
  }
  return { status: 'unknown', version: shown, line: `Claude Code ${shown}: between proved versions, not proved`, warning: `Claude Code ${shown} is not one of the proved versions (${proved}). ${unverified}. ${hint}.` };
}

function checkNode(version) {
  const { min, tested } = MATRIX.node;
  const parsed = parseVersion(version);
  const highestMajor = Math.max(...tested.map((v) => Number(v.split('.')[0])));
  if (!parsed || compareVersions(parsed, parseVersion(min)) < 0) {
    return { status: 'older', warning: `Node ${version} is older than ${min.split('.')[0]}: not proved (tested on ${tested.join(', ')}).` };
  }
  if (parsed[0] > highestMajor) return { status: 'newer', warning: `Node ${version} is newer than the proved ${tested.join(', ')}: not proved.` };
  return { status: 'tested', warning: null };
}

function detectClaudeCode(run = spawnSync) {
  try {
    const win = process.platform === 'win32'; // claude is a .cmd shim there: needs a shell, with the command as one fixed string
    const result = win
      ? run('claude --version', { encoding: 'utf8', timeout: 5000, shell: true, windowsHide: true })
      : run('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (!result || result.error || result.status !== 0) return null;
    const parsed = parseVersion(result.stdout);
    return parsed ? parsed.join('.') : null;
  } catch {
    return null;
  }
}

const PACKAGE = '@anthropic-ai/claude-code';

// The first `claude` the shell would run, as a file, or null (same order as the shell: PATH, then PATHEXT on Windows).
function firstOnPath(env, platform) {
  const exts = platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of (env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir, `claude${ext.toLowerCase()}`);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {}
    }
  }
  return null;
}

function packageVersion(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return data.name === PACKAGE && parseVersion(data.version) ? parseVersion(data.version).join('.') : null;
  } catch {
    return null;
  }
}

// The Claude Code version read from its npm package, without starting it (claude --version through a shell costs 60
// to 200 ms, most of lsh-init's run time). Only the first claude on the PATH is read: an npm shim that names the
// package next to it (Windows claude.cmd), or a file inside the package (the Unix link resolves there). Anything else
// gives null, and the caller asks claude itself.
function claudeVersionFromDisk({ env = process.env, platform = process.platform } = {}) {
  const file = firstOnPath(env, platform);
  if (!file) return null;
  if (/\.cmd$/i.test(file)) {
    let shim = '';
    try {
      shim = fs.readFileSync(file, 'utf8');
    } catch {}
    return /node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]/.test(shim) ? packageVersion(path.join(path.dirname(file), 'node_modules', ...PACKAGE.split('/'))) : null;
  }
  let dir;
  try {
    dir = path.dirname(fs.realpathSync(file));
  } catch {
    return null;
  }
  for (let up = 0; up < 4; up += 1, dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return packageVersion(dir);
  }
  return null;
}

function findClaudeCode({ env = process.env, platform = process.platform, run = spawnSync } = {}) {
  return claudeVersionFromDisk({ env, platform }) || detectClaudeCode(run);
}

function claudeCodeReport(version) {
  return checkClaudeCode(version);
}

// sha256 of a runtime file with line endings normalised (same rule as init.js --update-runtime).
const runtimeHash = (text) => crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

// Read-only: state of each runtime file installed in <target>/.leashr/bin against what this skill ships.
function runtimeStatus(target, runtime, known = JSON.parse(fs.readFileSync(RUNTIME_HASHES, 'utf8'))) {
  return runtime.map((item) => {
    const file = path.join(target, item.to);
    const shipped = fs.readFileSync(item.from, 'utf8');
    let status;
    if (!fs.existsSync(file)) status = 'missing';
    else {
      const installed = fs.readFileSync(file, 'utf8');
      if (installed === shipped || runtimeHash(installed) === runtimeHash(shipped)) status = 'current';
      else status = (known[path.basename(item.to)] || []).includes(runtimeHash(installed)) ? 'outdated' : 'modified';
    }
    return { file, rel: item.to, status };
  });
}

module.exports = { MATRIX, parseVersion, compareVersions, checkClaudeCode, checkNode, detectClaudeCode, claudeVersionFromDisk, findClaudeCode, claudeCodeReport, runtimeHash, runtimeStatus };
