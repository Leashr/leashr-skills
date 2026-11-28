'use strict';
// loadLedgerInput must not spread a day file's events into push(): that overflows the call stack
// ("RangeError: Maximum call stack size exceeded") from about 150 000 events in one file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadLedgerInput } = require('../scripts/cap.js');
const { dayFile } = require('../scripts/events.js');

const COUNT = 150000;

test(`loadLedgerInput reads ${COUNT} events from the current day file`, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-cap-large-'));
  try {
    const file = dayFile(dir, '2026-11-28');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify({ ts: '2026-11-28T10:00:00.000Z', type: 'tool.call' }) + '\n';
    fs.writeFileSync(file, line.repeat(COUNT));
    assert.equal(loadLedgerInput(dir, '2026-11-28').events.length, COUNT);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
