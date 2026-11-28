#!/usr/bin/env node
'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const pkg = require('../package.json');

const INIT = path.join(__dirname, '..', 'skills', 'lsh-init', 'scripts', 'init.js');
const UNINSTALL = path.join(__dirname, '..', 'skills', 'lsh-init', 'scripts', 'uninstall.js');
const HELP = `leashr ${pkg.version}

Usage:
  leashr init [--target <dir>] [--dry-run] [--scope project|user] [--chain-statusline]
              [--update-runtime [--force]] [--user-settings <file>] [--endpoint http://127.0.0.1:4318]
  leashr uninstall [--target <dir>] [--dry-run] [--purge-audit]
  leashr --help
  leashr --version

init installs Leashr in a project (default target: the current directory). Use --dry-run to preview.
uninstall removes only what init added; your own hooks, rules and settings stay, and a second run changes nothing.
The audit journal in .mission/events/ is kept unless --purge-audit. Exit code 3: an item was left untouched (CONFLICT).
`;

const MIN_NODE = 24;

function checkNode(version) {
  const major = Number(String(version).split('.')[0]);
  return major >= MIN_NODE ? null : `leashr requires Node >= ${MIN_NODE} (found ${version})`;
}

if (require.main !== module) {
  module.exports = { checkNode };
  return;
}

const nodeError = checkNode(process.versions.node);
if (nodeError) {
  process.stderr.write(`${nodeError}
`);
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);

if (command === '--version' || command === '-v') {
  process.stdout.write(`${pkg.version}\n`);
} else if (!command || command === '--help' || command === '-h' || command === 'help') {
  process.stdout.write(HELP);
} else if (command === 'uninstall' && (rest.includes('--help') || rest.includes('-h'))) {
  process.stdout.write(HELP);
} else if (command === 'init' || command === 'uninstall') {
  const args = rest.includes('--target') ? rest : ['--target', process.cwd(), ...rest];
  const result = spawnSync(process.execPath, [command === 'init' ? INIT : UNINSTALL, ...args], { stdio: 'inherit' });
  if (result.error) process.stderr.write(`leashr: ${result.error.message}\n`);
  process.exit(result.status === null ? 1 : result.status);
} else {
  process.stderr.write(`Unknown command: ${command}\n${HELP}`);
  process.exit(1);
}
