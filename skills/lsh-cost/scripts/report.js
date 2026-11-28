#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readEvents, readProjectEvents, toNano, fromNano, dedupeRequests, sessionMissionMap, attributedRequests } = require('./events.js');

function emptyRow(key) {
  return { key, requests: 0, tokens_in: 0, tokens_out: 0, tokens_cache_read: 0, tokens_cache_write: 0, cost_nano: 0, cost_known: true };
}

function addTo(row, item) {
  row.requests += 1;
  row.tokens_in += item.tokens_in || 0;
  row.tokens_out += item.tokens_out || 0;
  row.tokens_cache_read += item.tokens_cache_read || 0;
  row.tokens_cache_write += item.tokens_cache_write || 0;
  if (item.cost_usd_est === null || item.cost_usd_est === undefined) row.cost_known = false;
  else row.cost_nano += toNano(item.cost_usd_est);
}

function groupBy(items, keyOf) {
  const rows = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!rows.has(key)) rows.set(key, emptyRow(key));
    addTo(rows.get(key), item);
  }
  return [...rows.values()].sort((a, b) => b.cost_nano - a.cost_nano || a.key.localeCompare(b.key));
}

function total(items) {
  const row = emptyRow('TOTAL');
  for (const item of items) addTo(row, item);
  return row;
}

function sumRows(rows) {
  const row = emptyRow('sum of lines');
  for (const line of rows) {
    for (const field of ['requests', 'tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write', 'cost_nano']) row[field] += line[field];
    row.cost_known = row.cost_known && line.cost_known;
  }
  return row;
}

function agentKey(item) {
  if (!item.agent || item.agent === 'main') return 'main';
  return item.agent_id ? `${item.agent} (${String(item.agent_id).slice(0, 8)})` : item.agent;
}

function transcriptFiles(file) {
  const files = [{ file, agent: 'main', agent_id: null }];
  const subagents = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  if (fs.existsSync(subagents)) {
    for (const name of fs.readdirSync(subagents).sort()) {
      if (!name.endsWith('.jsonl')) continue;
      const agentId = name.replace(/^agent-/, '').replace(/\.jsonl$/, '');
      let agent = 'subagent';
      const meta = path.join(subagents, name.replace(/\.jsonl$/, '.meta.json'));
      try {
        agent = JSON.parse(fs.readFileSync(meta, 'utf8')).agentType || agent;
      } catch {
        // meta file is optional
      }
      files.push({ file: path.join(subagents, name), agent, agent_id: agentId });
    }
  }
  return files;
}

function readTranscript(file, sessionMissions) {
  const byMessage = new Map();
  let usageLines = 0;
  let unparsable = 0;
  for (const source of transcriptFiles(file)) {
    for (const line of fs.readFileSync(source.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        unparsable += 1;
        continue;
      }
      const message = entry.message;
      if (entry.type !== 'assistant' || !message || !message.usage || !message.id) continue;
      usageLines += 1;
      const usage = message.usage;
      byMessage.set(message.id, {
        ts: entry.timestamp || null,
        mission: sessionMissions.get(entry.sessionId) || null,
        type: 'cost.request',
        model: message.model || null,
        effort: entry.effort || null,
        tokens_in: usage.input_tokens || 0,
        tokens_out: usage.output_tokens || 0,
        tokens_cache_read: usage.cache_read_input_tokens || 0,
        tokens_cache_write: usage.cache_creation_input_tokens || 0,
        cost_usd_est: null,
        source: 'transcript',
        agent: source.agent,
        agent_id: source.agent_id,
        session: entry.sessionId || null,
        message_id: message.id,
      });
    }
  }
  return { requests: [...byMessage.values()], duplicates: usageLines - byMessage.size, unparsable };
}

function metricTotals(events, requests) {
  const sessions = new Set(requests.map((r) => r.session));
  let costNano = 0;
  let points = 0;
  let cumulative = 0;
  for (const event of events) {
    if (event.type !== 'cost.metric' || event.metric !== 'cost') continue;
    if (!sessions.has(event.session)) continue;
    if (event.temporality === 'cumulative') {
      cumulative += 1;
      continue;
    }
    points += 1;
    costNano += toNano(event.cost_usd_est);
  }
  return { costNano, points, cumulative };
}

const TOKEN_FIELDS = ['tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write'];

function otelTokenCrossCheck(events, scoped) {
  const sessions = new Set(scoped.map((r) => r.session));
  const otel = dedupeRequests(events).requests.filter((r) => sessions.has(r.session));
  if (!otel.length) return null;
  const a = total(otel);
  const b = total(scoped);
  const gaps = {};
  for (const field of ['requests', ...TOKEN_FIELDS]) gaps[field] = b[field] - a[field];
  return { otel_requests: a.requests, gaps, equal: Object.values(gaps).every((gap) => gap === 0) };
}

function buildReport({ events, requests, duplicates = 0, unparsable = 0, source, mission, session = null, expectUsd = null }) {
  const scoped = requests.filter((r) => (!mission || r.mission === mission) && (!session || r.session === session));
  const label = (value) => (value === null || value === undefined ? '(none)' : String(value));
  const groups = {
    mission: groupBy(scoped, (r) => label(r.mission)),
    model: groupBy(scoped, (r) => label(r.model)),
    agent: groupBy(scoped, agentKey),
    agent_name: groupBy(scoped, (r) => r.agent || 'main'),
  };
  const grand = total(scoped);
  const checks = Object.entries(groups).map(([name, rows]) => {
    const sum = sumRows(rows);
    const equal = ['requests', ...TOKEN_FIELDS, 'cost_nano'].every((f) => sum[f] === grand[f]);
    return { name, equal, sum_usd: fromNano(sum.cost_nano), total_usd: fromNano(grand.cost_nano), sum_tokens_out: sum.tokens_out, total_tokens_out: grand.tokens_out };
  });
  const report = {
    source,
    mission: mission || null,
    session: session || null,
    requests: scoped.length,
    duplicates_skipped: duplicates,
    unparsable_lines: unparsable,
    cost_available: grand.cost_known && scoped.length > 0,
    groups,
    total: grand,
    checks,
    metric_cross_check: null,
    otel_token_cross_check: source === 'transcript' ? otelTokenCrossCheck(events, scoped) : null,
    expected: null,
  };
  if (source === 'otel') {
    const metrics = metricTotals(events, scoped);
    report.metric_cross_check = {
      points: metrics.points,
      cumulative_points_ignored: metrics.cumulative,
      metric_usd: fromNano(metrics.costNano),
      gap_usd: fromNano(metrics.costNano - grand.cost_nano),
    };
  }
  if (expectUsd !== null) {
    report.expected = { expected_usd: expectUsd, gap_usd: fromNano(grand.cost_nano - toNano(expectUsd)) };
  }
  return report;
}

function money(row) {
  return row.cost_known ? fromNano(row.cost_nano).toFixed(6) : 'n/a';
}

function table(title, rows, grand) {
  const header = ['', 'requests', 'tokens_in', 'tokens_out', 'cache_read', 'cache_write', 'cost_usd_est'];
  const line = (row) => [row.key, row.requests, row.tokens_in, row.tokens_out, row.tokens_cache_read, row.tokens_cache_write, money(row)];
  const all = [header, ...rows.map(line), line(grand)];
  const widths = header.map((_, i) => Math.max(...all.map((cells) => String(cells[i]).length)));
  const format = (cells) => cells.map((cell, i) => (i === 0 ? String(cell).padEnd(widths[i]) : String(cell).padStart(widths[i]))).join('  ');
  return [`${title}`, format(header), ...rows.map((row) => format(line(row))), format(line(grand)), ''].join('\n');
}

function formatReport(report) {
  const out = [];
  if (report.source === 'transcript') {
    out.push('FALLBACK: tokens read from Claude Code transcripts (internal format, may change between versions).');
    out.push('Transcripts carry no cost: cost_usd_est is n/a, it is not estimated.');
  } else {
    out.push('Source: OpenTelemetry api_request events (cost as estimated by Claude Code, not a bill).');
  }
  if (report.mission) out.push(`Mission filter: ${report.mission}`);
  if (report.session) out.push(`Session filter: ${report.session}`);
  const duplicatesLabel = report.source === 'transcript' ? 'repeated message lines collapsed by message.id' : 'duplicates skipped';
  out.push(`Requests: ${report.requests} (${duplicatesLabel}: ${report.duplicates_skipped}, unparsable lines: ${report.unparsable_lines})`, '');
  if (!report.requests) {
    out.push(report.source === 'otel'
      ? 'No cost signal found. Is the collector running and is telemetry enabled for this session? Nothing is estimated without a signal.'
      : 'No assistant messages with usage found in the transcript.');
    return `${out.join('\n')}\n`;
  }
  out.push(table('By mission', report.groups.mission, report.total));
  out.push(table('By model', report.groups.model, report.total));
  out.push(table('By agent (main = main session)', report.groups.agent, report.total));
  out.push(table('By agent name (main = main session, all runs of a name together; custom = name masked, set OTEL_LOG_TOOL_DETAILS=1)', report.groups.agent_name, report.total));
  out.push('Checks');
  for (const check of report.checks) {
    const compared = report.cost_available
      ? `sum of lines ${check.sum_usd.toFixed(9)} USD = total ${check.total_usd.toFixed(9)} USD`
      : `sum of lines ${check.sum_tokens_out} tokens_out = total ${check.total_tokens_out} tokens_out (cost n/a)`;
    out.push(`  by ${check.name}: ${compared} -> ${check.equal ? 'OK' : 'MISMATCH'}`);
  }
  if (report.otel_token_cross_check) {
    const x = report.otel_token_cross_check;
    const gaps = Object.entries(x.gaps).map(([field, gap]) => `${field} ${gap >= 0 ? '+' : ''}${gap}`).join(', ');
    out.push(`  transcript vs OpenTelemetry for the same sessions (${x.otel_requests} OTel requests): ${gaps} -> ${x.equal ? 'identical' : 'DIFFERENT'}`);
  }
  if (report.metric_cross_check) {
    const m = report.metric_cross_check;
    out.push(m.points
      ? `  cost metric (claude_code.cost.usage, ${m.points} points): ${m.metric_usd.toFixed(9)}, gap vs requests ${m.gap_usd >= 0 ? '+' : ''}${m.gap_usd.toFixed(9)}`
      : '  cost metric: no delta data points for these sessions (cross-check unavailable)');
    if (m.cumulative_points_ignored) out.push(`  ${m.cumulative_points_ignored} cumulative metric points ignored (only delta temporality is summed)`);
  }
  if (report.expected) {
    out.push(`  expected ${report.expected.expected_usd.toFixed(9)}, gap ${report.expected.gap_usd >= 0 ? '+' : ''}${report.expected.gap_usd.toFixed(9)}`);
  }
  return `${out.join('\n')}\n`;
}

function parseArgs(argv, cwd) {
  const options = { dir: cwd, events: null, mission: null, session: null, json: false, expect: null, transcript: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--events') options.events = argv[++i];
    else if (arg === '--mission') options.mission = argv[++i];
    else if (arg === '--session') options.session = argv[++i];
    else if (arg === '--json') options.json = true;
    else if (arg === '--expect') options.expect = Number(argv[++i]);
    else if (arg === '--transcript') options.transcript = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.expect !== null && !Number.isFinite(options.expect)) throw new Error('--expect needs a number of USD');
  options.dir = path.resolve(options.dir);
  if (options.events) options.events = path.resolve(options.events);
  return options;
}

function run(options) {
  const { events, unparsable } = options.events ? readEvents(options.events) : readProjectEvents(path.resolve(options.dir));
  if (options.transcript) {
    const transcript = readTranscript(path.resolve(options.transcript), sessionMissionMap(events));
    return buildReport({ events, requests: transcript.requests, duplicates: transcript.duplicates, unparsable: transcript.unparsable, source: 'transcript', mission: options.mission, session: options.session, expectUsd: options.expect });
  }
  const { requests: attributed, duplicates } = attributedRequests(events);
  return buildReport({ events, requests: attributed, duplicates, unparsable, source: 'otel', mission: options.mission, session: options.session, expectUsd: options.expect });
}

function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  let options;
  try {
    options = parseArgs(process.argv.slice(2), process.cwd());
  } catch (error) {
    process.stderr.write(`${error.message}\nUsage: report.js [--dir <project>|--events <file>] [--mission <slug>] [--session <id>] [--expect <usd>] [--transcript <session.jsonl>] [--json]\n`);
    process.exit(1);
  }
  const report = run(options);
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  const failedCheck = report.checks.some((check) => !check.equal);
  process.exit(failedCheck ? 3 : report.requests ? 0 : 1);
}

if (require.main === module) main();

module.exports = { dedupeRequests, readTranscript, sessionMissionMap, buildReport, formatReport, run, parseArgs };
