'use strict';
// readProjectEvents must not spread a day file's events into push(): that overflows the call stack
// ("RangeError: Maximum call stack size exceeded") from about 150 000 events in one file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readProjectEvents, dayFile } = require('../scripts/events.js');

const COUNT = 150000;

test(`readProjectEvents reads ${COUNT} events from one day file`, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-events-large-'));
  try {
    const file = dayFile(dir, '2026-11-01');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify({ ts: '2026-11-01T10:00:00.000Z', type: 'tool.call' }) + '\n';
    fs.writeFileSync(file, line.repeat(COUNT) + 'not json\n');
    const started = Date.now();
    const result = readProjectEvents(dir);
    console.log(`readProjectEvents ${COUNT} events: ${Date.now() - started} ms`);
    assert.equal(result.events.length, COUNT);
    assert.equal(result.unparsable, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
