'use strict';
// Kept in its own file so it can be repeated in parallel on its own (scripts/test-each.sh, #240): it starts a shell for
// the chained statusline, which has a 1.5 s timeout in cap.js, and it must not compete with the heavy tests of cap.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { capPaths } = require('../scripts/cap.js');

const CAP = path.join(__dirname, '..', 'scripts', 'cap.js');
const NOW = Date.parse('2026-11-21T10:00:00Z');

test('statusline command writes the state, prints the cap line and chains an existing statusline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-cap-chain-'));
  try {
    fs.mkdirSync(path.join(dir, '.leashr', 'state', 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.mission'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.leashr', 'cap.json'), JSON.stringify({ version: 1, mission_usd: 0.05 }));
    fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'alpha', started_at: new Date(NOW - 60000).toISOString() }));
    // A shell builtin, not a node process: starting node under a loaded CPU can exceed the chain timeout.
    fs.writeFileSync(capPaths(dir).chain, JSON.stringify({ command: 'echo THEIRS' }));
    const result = spawnSync(process.execPath, [CAP, 'statusline', '--now', String(NOW)], {
      input: JSON.stringify({ session_id: 's1', cost: { total_cost_usd: 0.01 }, model: { id: 'm' }, workspace: { project_dir: dir } }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^THEIRS\nleashr alpha \$0\.0100\/\$0\.0500 \| session \$0\.0100$/);
    assert.ok(fs.existsSync(path.join(capPaths(dir).sessions, 's1.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
