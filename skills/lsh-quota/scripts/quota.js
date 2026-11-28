#!/usr/bin/env node
'use strict';
// Projects the subscription quota from observed rate_limits samples only. No sample, no number.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MIN_MINUTES = 10;
const HOUR = 3600000;

class QuotaError extends Error {}

function samplesFile(project) {
  return path.join(project, '.leashr', 'state', 'quota.jsonl');
}

function normalizeWindow(value) {
  if (!value || typeof value !== 'object' || typeof value.used_percentage !== 'number' || !Number.isFinite(value.used_percentage)) return null;
  return { used: value.used_percentage, resetMs: typeof value.resets_at === 'number' ? value.resets_at * 1000 : null };
}

// Samples written by the lsh-cap statusline: {ts, session, windows: {five_hour: {used_percentage, resets_at}, ...}}.
function readStatuslineSamples(file) {
  const result = { samples: [], unparsable: 0, file };
  if (!fs.existsSync(file)) return result;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const data = JSON.parse(line);
      const time = Date.parse(data.ts);
      if (!Number.isFinite(time) || !data.windows) throw new Error('bad sample');
      const windows = {};
      for (const [name, value] of Object.entries(data.windows)) {
        const window = normalizeWindow(value);
        if (window) windows[name] = window;
      }
      result.samples.push({ time, windows });
    } catch {
      result.unparsable += 1;
    }
  }
  return result;
}

// Read-only adapter for the file kept by the flukx plugin: {points: [{t, five: {used, reset}, week: {used, reset}}]} (ms).
function readFlukxSamples(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new QuotaError(`${file} is not readable JSON: ${error.message}`);
  }
  const result = { samples: [], unparsable: 0, file };
  for (const point of (data && Array.isArray(data.points) ? data.points : [])) {
    const windows = {};
    for (const [from, to] of [['five', 'five_hour'], ['week', 'seven_day']]) {
      const w = point && point[from];
      if (w && typeof w.used === 'number') windows[to] = { used: w.used, resetMs: typeof w.reset === 'number' ? w.reset : null };
    }
    if (point && Number.isFinite(point.t) && Object.keys(windows).length) result.samples.push({ time: point.t, windows });
    else result.unparsable += 1;
  }
  return result;
}

function project(samples, name, nowMs, minMinutes) {
  const series = samples.filter((s) => s.windows[name]).map((s) => ({ time: s.time, ...s.windows[name] })).sort((a, b) => a.time - b.time);
  if (!series.length) return { window: name, status: 'no_sample' };
  const latest = series[series.length - 1];
  const base = { window: name, used_percent: latest.used, remaining_percent: Math.max(0, 100 - latest.used), sampled_at: new Date(latest.time).toISOString(), sample_age_minutes: Math.round((nowMs - latest.time) / 60000), resets_at: latest.resetMs ? new Date(latest.resetMs).toISOString() : null };
  if (latest.resetMs !== null && latest.resetMs <= nowMs) {
    return { ...base, status: 'reset_since_last_sample', used_percent: null, remaining_percent: null, note: 'The window has reset since the last sample; current use is unknown until a new sample arrives.' };
  }
  const current = series.filter((s) => s.resetMs === latest.resetMs);
  const first = current[0];
  const spanMinutes = (latest.time - first.time) / 60000;
  const result = { ...base, status: 'current', samples_in_window: current.length, observed_minutes: Math.round(spanMinutes), rate_percent_per_hour: null, projected_percent_at_reset: null, exhausted_at: null };
  if (current.length < 2 || spanMinutes < minMinutes) {
    result.projection = `n/a: ${current.length} sample(s) over ${Math.round(spanMinutes)} min in this window (needs 2 over at least ${minMinutes} min)`;
    return result;
  }
  const rate = (latest.used - first.used) / ((latest.time - first.time) / HOUR);
  if (rate < 0) {
    result.projection = 'n/a: use went down inside the same window (inconsistent samples)';
    return result;
  }
  result.rate_percent_per_hour = Math.round(rate * 100) / 100;
  if (latest.resetMs === null) {
    result.projection = 'n/a: no reset time in the samples';
    return result;
  }
  result.projected_percent_at_reset = Math.round((latest.used + rate * ((latest.resetMs - latest.time) / HOUR)) * 10) / 10;
  if (rate > 0) {
    const exhausted = latest.time + ((100 - latest.used) / rate) * HOUR;
    if (exhausted < latest.resetMs) result.exhausted_at = new Date(exhausted).toISOString();
  }
  result.projection = 'linear: the use rate observed in this window, continued until the reset';
  return result;
}

function quota({ dir, flukx, nowMs, minMinutes }) {
  const source = flukx ? readFlukxSamples(path.resolve(flukx)) : readStatuslineSamples(samplesFile(path.resolve(dir)));
  const names = [...new Set(source.samples.flatMap((s) => Object.keys(s.windows)))].sort();
  return {
    source: flukx ? 'flukx-quota.json' : 'lsh-cap statusline (rate_limits)',
    file: source.file,
    samples: source.samples.length,
    unparsable: source.unparsable,
    now: new Date(nowMs).toISOString(),
    windows: names.map((name) => project(source.samples, name, nowMs, minMinutes)),
    opentelemetry: 'n/a: no rate-limit field in the Claude Code OpenTelemetry export (not seen in the 2.1.310 captures)',
  };
}

function hoursFrom(iso, nowMs) {
  const minutes = Math.round((Date.parse(iso) - nowMs) / 60000);
  if (minutes < 0) return `${-minutes} min ago`;
  return minutes >= 60 ? `in ${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}` : `in ${minutes} min`;
}

function formatQuota(report) {
  const nowMs = Date.parse(report.now);
  const out = [`Quota: subscription rate limits. Source: ${report.source}, ${report.file.replace(/\\/g, '/')}`];
  out.push(`Samples: ${report.samples}${report.unparsable ? ` (${report.unparsable} unparsable)` : ''}`);
  if (!report.samples) {
    out.push('n/a: no rate_limits sample yet. Claude Code passes rate_limits to the statusline (interactive sessions only, after the first API response, observed with a Max subscription);');
    out.push('the lsh-cap statusline records them. claude -p has no statusline, and API-key usage has no such quota (see lsh-cap for spend).');
  }
  for (const w of report.windows) {
    if (w.status === 'no_sample') continue;
    if (w.status === 'reset_since_last_sample') {
      out.push(`${w.window}: n/a, reset ${hoursFrom(w.resets_at, nowMs)}; last sample ${w.sample_age_minutes} min old said ${w.used_percent === null ? 'n/a' : `${w.used_percent}%`}`);
      continue;
    }
    out.push(`${w.window}: used ${w.used_percent}%, remaining ${w.remaining_percent}% (sample ${w.sample_age_minutes} min old), resets ${w.resets_at ? `${w.resets_at} (${hoursFrom(w.resets_at, nowMs)})` : 'n/a'}`);
    if (w.rate_percent_per_hour === null || w.projected_percent_at_reset === null) out.push(`  projection ${w.projection}`);
    else {
      out.push(`  ${w.rate_percent_per_hour} %/h over ${w.observed_minutes} min (${w.samples_in_window} samples) -> about ${w.projected_percent_at_reset}% at reset${w.exhausted_at ? `; exhausted around ${w.exhausted_at} (${hoursFrom(w.exhausted_at, nowMs)}), before the reset` : ''}`);
      out.push('  (linear projection of the observed rate, not a forecast of your next prompts)');
    }
  }
  out.push(`OpenTelemetry: ${report.opentelemetry}`);
  return `${out.join('\n')}\n`;
}

function parseArgs(argv) {
  const options = { dir: process.cwd(), flukx: null, now: null, json: false, minMinutes: DEFAULT_MIN_MINUTES };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--flukx') options.flukx = argv[++i];
    else if (arg === '--now') options.now = argv[++i];
    else if (arg === '--json') options.json = true;
    else if (arg === '--min-minutes') options.minMinutes = Number(argv[++i]);
    else throw new QuotaError(`Unknown option: ${arg}`);
  }
  if (!Number.isFinite(options.minMinutes) || options.minMinutes <= 0) throw new QuotaError('--min-minutes must be a positive number');
  options.nowMs = options.now === null ? Date.now() : Date.parse(options.now);
  if (!Number.isFinite(options.nowMs)) throw new QuotaError('--now must be an ISO date');
  return options;
}

function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = quota(options);
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatQuota(report));
  } catch (error) {
    if (!(error instanceof QuotaError)) throw error;
    process.stderr.write(`${error.message}\nUsage: quota.js [--dir <project>] [--flukx <flukx-quota.json>] [--min-minutes 10] [--now <iso>] [--json]\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { quota, project, readStatuslineSamples, readFlukxSamples, formatQuota, parseArgs, samplesFile, QuotaError };
