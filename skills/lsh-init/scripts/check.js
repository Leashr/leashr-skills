#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { installedRuntime } = require('./init.js');
const { MATRIX, checkClaudeCode, checkNode, findClaudeCode, runtimeStatus } = require('./compat.js');

const slash = (p) => p.replace(/\\/g, '/');

function check({ target, claudeVersion = findClaudeCode(), nodeVersion = process.versions.node }) {
  const root = path.resolve(target);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return { code: 1, text: `Target is not an existing directory: ${slash(root)}\n` };
  const claude = checkClaudeCode(claudeVersion);
  const node = checkNode(nodeVersion);
  const rows = runtimeStatus(root, installedRuntime(root));
  const lines = [`Leashr check -> ${slash(root)} (read-only)`, '', claude.line];
  if (claude.warning) lines.push(`  WARNING: ${claude.warning}`);
  lines.push(`Node ${nodeVersion}: ${node.status === 'tested' ? `proved (tested on ${MATRIX.node.tested.join(', ')})` : 'not proved'}`);
  if (node.warning) lines.push(`  WARNING: ${node.warning}`);
  lines.push('', 'Installed runtime against this Leashr:');
  for (const row of rows) lines.push(`  ${row.status.padEnd(9)} ${slash(row.rel)}`);
  const notes = {
    outdated: 'older Leashr version: node init.js --target <dir> --update-runtime',
    modified: 'differs from every Leashr version: kept; --update-runtime --force replaces it (backup kept)',
    missing: 'hooks that call it fail closed: node init.js --target <dir> (or --update-runtime)',
  };
  for (const status of Object.keys(notes)) if (rows.some((r) => r.status === status)) lines.push('', `${status}: ${notes[status]}`);
  const clean = rows.every((r) => r.status === 'current');
  if (clean) lines.push('', 'Runtime is current.');
  return { code: clean ? 0 : 3, text: `${lines.join('\n')}\n` };
}

function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--target');
  const target = at >= 0 ? argv[at + 1] : null;
  if (!target || argv.length !== 2) {
    process.stderr.write('--target <dir> is required.\nUsage: check.js --target <dir>\n');
    process.exit(1);
  }
  const result = check({ target });
  (result.code === 1 ? process.stderr : process.stdout).write(result.text);
  process.exitCode = result.code;
}

if (require.main === module) main();

module.exports = { check };
