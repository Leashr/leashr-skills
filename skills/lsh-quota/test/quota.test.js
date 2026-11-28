'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { quota, project, samplesFile } = require('../scripts/quota.js');
const { updateState } = require('../../lsh-cap/scripts/cap.js');

const QUOTA = path.join(__dirname, '..', 'scripts', 'quota.js');
const T0 = Date.parse('2026-11-21T10:00:00Z');
const H = 3600000;
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-quota-'));
  created.push(dir);
  return dir;
}

const sample = (hours, used, resetHours) => ({ time: T0 + hours * H, windows: { five_hour: { used, resetMs: T0 + resetHours * H } } });

test('no sample: every number is n/a and the reason is given', () => {
  const dir = tempProject();
  const result = spawnSync(process.execPath, [QUOTA, '--dir', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /n\/a: no rate_limits sample yet/);
  assert.match(result.stdout, /OpenTelemetry: n\/a/);
  assert.doesNotMatch(result.stdout, /%/);
  assert.deepEqual(quota({ dir, nowMs: T0, minMinutes: 10 }).windows, []);
});

test('linear projection from the observed rate in the current window', () => {
  const w = project([sample(0, 10, 5), sample(1, 20, 5)], 'five_hour', T0 + 1.5 * H, 10);
  assert.equal(w.status, 'current');
  assert.equal(w.rate_percent_per_hour, 10);
  assert.equal(w.projected_percent_at_reset, 60);
  assert.equal(w.exhausted_at, null);
  assert.equal(w.remaining_percent, 80);
  const fast = project([sample(0, 10, 5), sample(1, 40, 5)], 'five_hour', T0 + H, 10);
  assert.equal(fast.exhausted_at, new Date(T0 + 3 * H).toISOString());
});

test('only samples of the current window count; older windows are ignored', () => {
  const w = project([sample(-6, 90, -1), sample(0, 5, 5), sample(2, 15, 5)], 'five_hour', T0 + 2 * H, 10);
  assert.equal(w.samples_in_window, 2);
  assert.equal(w.rate_percent_per_hour, 5);
});

test('too few samples, or a reset since the last sample: n/a instead of a guess', () => {
  const one = project([sample(0, 10, 5)], 'five_hour', T0, 10);
  assert.equal(one.projected_percent_at_reset, null);
  assert.match(one.projection, /n\/a: 1 sample/);
  const short = project([sample(0, 10, 5), sample(0.05, 11, 5)], 'five_hour', T0, 10);
  assert.match(short.projection, /n\/a: 2 sample\(s\) over 3 min/);
  const reset = project([sample(0, 10, 1)], 'five_hour', T0 + 2 * H, 10);
  assert.equal(reset.status, 'reset_since_last_sample');
  assert.equal(reset.used_percent, null);
});

test('reads the samples the lsh-cap statusline records from rate_limits', () => {
  const dir = tempProject();
  const input = (cost, used) => ({ session_id: 's1', cost: { total_cost_usd: cost }, rate_limits: { five_hour: { used_percentage: used, resets_at: (T0 + 4 * H) / 1000 }, seven_day: { used_percentage: 30, resets_at: (T0 + 72 * H) / 1000 } } });
  updateState(dir, input(0.001, 10), T0, {});
  updateState(dir, input(0.002, 10), T0 + 60000, {});
  updateState(dir, input(0.003, 14), T0 + H, {});
  assert.equal(fs.readFileSync(samplesFile(dir), 'utf8').trim().split('\n').length, 2, 'one sample per change');
  const report = quota({ dir, nowMs: T0 + H, minMinutes: 10 });
  const five = report.windows.find((w) => w.window === 'five_hour');
  assert.equal(five.rate_percent_per_hour, 4);
  assert.equal(five.projected_percent_at_reset, 26);
  const seven = report.windows.find((w) => w.window === 'seven_day');
  assert.equal(seven.rate_percent_per_hour, 0);
  const text = spawnSync(process.execPath, [QUOTA, '--dir', dir, '--now', new Date(T0 + H).toISOString()], { encoding: 'utf8' }).stdout;
  assert.match(text, /five_hour: used 14%, remaining 86%/);
  assert.match(text, /4 %\/h over 60 min \(2 samples\) -> about 26% at reset/);
});

test('reads the flukx quota file without changing it', () => {
  const dir = tempProject();
  const file = path.join(dir, 'flukx-quota.json');
  const content = JSON.stringify({ maj: T0, points: [
    { t: T0, five: { used: 0, reset: T0 + 4 * H }, week: { used: 22, reset: T0 + 100 * H } },
    { t: T0 + H, five: { used: 8, reset: T0 + 4 * H }, week: { used: 23, reset: T0 + 100 * H } },
    { t: T0 + 2 * H, five: null, week: { used: 23, reset: T0 + 100 * H } },
  ] });
  fs.writeFileSync(file, content);
  const report = quota({ flukx: file, nowMs: T0 + 2 * H, minMinutes: 10 });
  assert.equal(report.samples, 3);
  assert.equal(report.windows.find((w) => w.window === 'five_hour').rate_percent_per_hour, 8);
  assert.equal(report.windows.find((w) => w.window === 'seven_day').used_percent, 23);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});
