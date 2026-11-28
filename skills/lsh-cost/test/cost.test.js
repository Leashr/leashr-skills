'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCollector, PERSONAL_KEYS, attributes } = require('../scripts/collector.js');
const { run, formatReport } = require('../scripts/report.js');

const FAKE_PERSONAL = {
  'user.email': 'someone@example.test',
  'user.account_uuid': '00000000-fake-uuid-0000-000000000001',
  'user.account_id': 'user_FAKEACCOUNT',
  'user.id': 'fakehashedid0000',
  'organization.id': '00000000-fake-org-0000-000000000002',
};

const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-cost-'));
  created.push(dir);
  return dir;
}

const str = (key, value) => ({ key, value: { stringValue: String(value) } });
const int = (key, value) => ({ key, value: { intValue: String(value) } });
const dbl = (key, value) => ({ key, value: { doubleValue: value } });

function common(mission) {
  return [
    str('leashr.mission', mission),
    str('session.id', 'session-1'),
    ...Object.entries(FAKE_PERSONAL).map(([key, value]) => str(key, value)),
  ];
}

function apiRequest({ mission, requestId, cost, input, output, agent }) {
  const agentAttrs = agent ? [str('agent.name', agent), str('agent_id', 'a1b2c3d4e5f6')] : [];
  return {
    timeUnixNano: '1795116413843000000',
    body: { stringValue: 'claude_code.api_request' },
    attributes: [
      ...common(mission),
      str('event.name', 'api_request'),
      str('event.timestamp', '2026-11-19T19:26:53.843Z'),
      str('prompt', 'secret prompt text'),
      str('model', 'claude-haiku-5-5'),
      int('input_tokens', input),
      int('output_tokens', output),
      int('cache_read_tokens', 100),
      int('cache_creation_tokens', 10),
      dbl('cost_usd', cost),
      str('request_id', requestId),
      str('effort', 'medium'),
      ...agentAttrs,
    ],
  };
}

function logsPayload(mission, records) {
  return {
    resourceLogs: [{
      resource: { attributes: [str('leashr.mission', mission), str('service.name', 'claude-code')] },
      scopeLogs: [{ scope: { name: 'com.anthropic.claude_code' }, logRecords: records }],
    }],
  };
}

function metricsPayload(mission, points) {
  return {
    resourceMetrics: [{
      resource: { attributes: [str('leashr.mission', mission)] },
      scopeMetrics: [{
        metrics: [{
          name: 'claude_code.cost.usage',
          sum: {
            aggregationTemporality: 1,
            isMonotonic: true,
            dataPoints: points.map(({ cost, agent }) => ({
              timeUnixNano: '1795116413843000000',
              asDouble: cost,
              attributes: [...common(mission), str('model', 'claude-haiku-5-5'), ...(agent ? [str('agent.name', agent)] : [])],
            })),
          },
        }],
      }],
    }],
  };
}

async function withCollector(events, fn) {
  const server = createCollector({ events });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (url, body, type = 'application/json') => fetch(url, { method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });

const REQUESTS = [
  { mission: 'alpha', requestId: 'req_1', cost: 0.00082928, input: 2, output: 409 },
  { mission: 'alpha', requestId: 'req_2', cost: 0.003406765, input: 2, output: 134, agent: 'general-purpose' },
  { mission: 'alpha', requestId: 'req_3', cost: 0.00184949, input: 2, output: 7, agent: 'general-purpose' },
  { mission: 'alpha', requestId: 'req_4', cost: 0.00077838, input: 2, output: 22 },
  { mission: 'beta', requestId: 'req_5', cost: 0.0101, input: 5, output: 50 },
];

async function seed(events) {
  await withCollector(events, async (base) => {
    for (const request of REQUESTS) {
      assert.equal((await post(`${base}/v1/logs`, logsPayload(request.mission, [apiRequest(request)]))).status, 200);
    }
    assert.equal((await post(`${base}/v1/logs`, logsPayload('alpha', [apiRequest(REQUESTS[0])]))).status, 200);
    const alpha = REQUESTS.filter((r) => r.mission === 'alpha').map((r) => ({ cost: r.cost, agent: r.agent }));
    assert.equal((await post(`${base}/v1/metrics`, metricsPayload('alpha', alpha))).status, 200);
  });
}

test('collector writes one cost.request per api_request with mission, model and agent', async () => {
  const events = path.join(tempDir(), '.mission', 'events.jsonl');
  await seed(events);
  const lines = fs.readFileSync(events, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const requests = lines.filter((e) => e.type === 'cost.request');
  assert.equal(requests.length, 6);
  assert.deepEqual(requests[1].mission, 'alpha');
  assert.equal(requests[1].agent, 'general-purpose');
  assert.equal(requests[0].agent, 'main');
  assert.equal(requests[0].source, 'otel');
  assert.equal(requests[0].tokens_cache_read, 100);
  assert.equal(lines.filter((e) => e.type === 'cost.metric').length, 4);
});

test('personal fields and prompt text never reach events.jsonl', async () => {
  const events = path.join(tempDir(), 'events.jsonl');
  await seed(events);
  const raw = fs.readFileSync(events, 'utf8');
  for (const key of Object.keys(FAKE_PERSONAL)) assert.ok(PERSONAL_KEYS.includes(key), `${key} not declared personal`);
  for (const value of Object.values(FAKE_PERSONAL)) assert.ok(!raw.includes(value), `leaked ${value}`);
  for (const key of PERSONAL_KEYS) assert.ok(!raw.includes(`"${key}"`), `leaked key ${key}`);
  assert.ok(!raw.includes('secret prompt text'));
});

test('report: totals equal the sum of lines, duplicates skipped, metric gap shown', async () => {
  const dir = tempDir();
  const events = path.join(dir, 'events.jsonl');
  await seed(events);
  const report = run({ events, mission: null, expect: null, transcript: null });
  assert.equal(report.requests, 5);
  assert.equal(report.duplicates_skipped, 1);
  for (const check of report.checks) assert.ok(check.equal, check.name);
  const expectedNano = REQUESTS.reduce((sum, r) => sum + Math.round(r.cost * 1e9), 0);
  assert.equal(report.total.cost_nano, expectedNano);
  assert.equal(report.groups.mission.find((row) => row.key === 'alpha').requests, 4);
  assert.ok(report.groups.agent.some((row) => row.key.startsWith('general-purpose')));
  assert.equal(report.metric_cross_check.points, 4);
  const betaNano = Math.round(0.0101 * 1e9);
  assert.equal(Math.round(report.metric_cross_check.gap_usd * 1e9), -betaNano);
});

test('report filtered by mission matches the replayed Claude Code session total', async () => {
  const events = path.join(tempDir(), 'events.jsonl');
  await seed(events);
  const report = run({ events, mission: 'alpha', expect: 0.006863915, transcript: null });
  assert.equal(report.requests, 4);
  assert.equal(report.expected.gap_usd, 0);
  assert.equal(report.metric_cross_check.gap_usd, 0);
  assert.match(formatReport(report), /gap \+0\.000000000/);
});

test('collector rejects protobuf, invalid JSON and non-POST', async () => {
  const events = path.join(tempDir(), 'events.jsonl');
  await withCollector(events, async (base) => {
    assert.equal((await post(`${base}/v1/logs`, 'x', 'application/x-protobuf')).status, 415);
    assert.equal((await post(`${base}/v1/logs`, '{not json')).status, 400);
    assert.equal((await fetch(`${base}/v1/logs`)).status, 405);
  });
  assert.ok(!fs.existsSync(events));
});

test('a running collector keeps a heartbeat that lsh-cap reads as liveness', async () => {
  const dir = tempDir();
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'collector.js'), '--dir', dir, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const file = path.join(dir, '.leashr', 'state', 'collector.json');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  child.kill();
  const beat = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Date.now() - beat.updated_at < 5000);
  assert.equal(beat.pid, child.pid);
});

test('no signal: report says so and estimates nothing', () => {
  const report = run({ events: path.join(tempDir(), 'missing.jsonl'), mission: null, expect: null, transcript: null });
  assert.equal(report.requests, 0);
  assert.equal(report.cost_available, false);
  assert.match(formatReport(report), /Nothing is estimated without a signal/);
});

function transcriptLine(sessionId, id, usage, extra = {}) {
  return JSON.stringify({ type: 'assistant', sessionId, timestamp: '2026-11-19T20:00:00Z', message: { id, model: 'claude-haiku-5-5', usage }, ...extra });
}

test('transcript fallback dedupes by message.id, includes subagents, never invents cost', () => {
  const dir = tempDir();
  const session = 'sess-fallback';
  const main = path.join(dir, `${session}.jsonl`);
  const usage = (input, output) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 10, cache_creation_input_tokens: 1 });
  fs.writeFileSync(main, [
    JSON.stringify({ type: 'user', sessionId: session, message: { content: 'hi' } }),
    transcriptLine(session, 'msg_A', usage(2, 5)),
    transcriptLine(session, 'msg_A', usage(2, 40)),
    transcriptLine(session, 'msg_A', usage(2, 40)),
    transcriptLine(session, 'msg_B', usage(3, 7)),
    '{broken',
  ].join('\n'));
  const sub = path.join(dir, session, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-abc123.jsonl'), [
    transcriptLine(session, 'msg_C', usage(4, 9), { isSidechain: true }),
    transcriptLine(session, 'msg_C', usage(4, 9), { isSidechain: true }),
  ].join('\n'));
  fs.writeFileSync(path.join(sub, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'Explore' }));
  const events = path.join(dir, 'events.jsonl');
  fs.writeFileSync(events, `${JSON.stringify({ type: 'mission.session', mission: 'gamma', session })}\n`);

  const report = run({ events, mission: null, expect: null, transcript: main });
  assert.equal(report.source, 'transcript');
  assert.equal(report.requests, 3);
  assert.equal(report.total.tokens_out, 40 + 7 + 9);
  assert.equal(report.total.tokens_in, 2 + 3 + 4);
  assert.equal(report.unparsable_lines, 1);
  assert.equal(report.duplicates_skipped, 3);
  assert.equal(report.otel_token_cross_check, null);
  assert.equal(report.cost_available, false);
  assert.equal(report.groups.mission[0].key, 'gamma');
  assert.ok(report.groups.agent.some((row) => row.key === 'Explore (abc123)'));
  const text = formatReport(report);
  assert.match(text, /FALLBACK/);
  assert.match(text, /n\/a/);
});

test('requests without mission attribute are attributed through mission.session links', () => {
  const dir = tempDir();
  const events = path.join(dir, 'events.jsonl');
  const lines = [
    { type: 'mission.session', mission: 'delta', session: 's-linked', source: 'lsh-mission' },
    { type: 'cost.request', mission: null, session: 's-linked', request_id: 'r1', model: 'm', cost_usd_est: 0.5, tokens_in: 1, tokens_out: 1 },
    { type: 'cost.request', mission: null, session: 's-other', request_id: 'r2', model: 'm', cost_usd_est: 0.25, tokens_in: 1, tokens_out: 1 },
  ];
  fs.writeFileSync(events, lines.map((line) => JSON.stringify(line)).join('\n'));
  const report = run({ events, mission: null, expect: null, transcript: null });
  const keys = report.groups.mission.map((row) => row.key).sort();
  assert.deepEqual(keys, ['(none)', 'delta']);
  assert.equal(run({ events, mission: 'delta', expect: null, transcript: null }).total.cost_nano, 500000000);
});

test('transcript fallback is cross-checked against OpenTelemetry for the same session', () => {
  const dir = tempDir();
  const session = 'sess-x';
  const main = path.join(dir, `${session}.jsonl`);
  const usage = { input_tokens: 2, output_tokens: 30, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 };
  fs.writeFileSync(main, [transcriptLine(session, 'msg_1', usage), transcriptLine(session, 'msg_1', usage)].join('\n'));
  const events = path.join(dir, 'events.jsonl');
  const otel = { type: 'cost.request', session, request_id: 'r1', mission: 'm', model: 'claude-haiku-5-5', tokens_in: 2, tokens_out: 31, tokens_cache_read: 5, tokens_cache_write: 1, cost_usd_est: 0.001 };
  fs.writeFileSync(events, `${JSON.stringify(otel)}\n`);
  const report = run({ events, mission: null, expect: null, transcript: main });
  assert.equal(report.otel_token_cross_check.equal, false);
  assert.equal(report.otel_token_cross_check.gaps.tokens_out, -1);
  assert.equal(report.otel_token_cross_check.gaps.requests, 0);
  assert.match(formatReport(report), /DIFFERENT/);
});

test('attribute parsing drops personal keys before any event is built', () => {
  const parsed = attributes([...common('alpha'), str('model', 'm')]);
  for (const key of PERSONAL_KEYS) assert.equal(key in parsed, false, key);
  assert.equal(parsed.model, 'm');
  assert.equal(parsed['leashr.mission'], 'alpha');
});

test('B5: a collector given a function appends to the file it returns at each request (day change)', async () => {
  const dir = tempDir();
  const files = [path.join(dir, 'a.jsonl'), path.join(dir, 'b.jsonl')];
  let current = 0;
  await withCollector(() => files[current], async (base) => {
    assert.equal((await post(`${base}/v1/logs`, logsPayload('alpha', [apiRequest(REQUESTS[0])]))).status, 200);
    current = 1;
    assert.equal((await post(`${base}/v1/logs`, logsPayload('alpha', [apiRequest(REQUESTS[1])]))).status, 200);
  });
  assert.equal(fs.readFileSync(files[0], 'utf8').trim().split('\n').length, 1);
  assert.equal(fs.readFileSync(files[1], 'utf8').trim().split('\n').length, 1);
});

test('CA-18 the report adds a table per agent name, aggregated over agent ids, whose sum equals the total', () => {
  const dir = tempDir();
  const events = path.join(dir, 'events.jsonl');
  const request = (id, cost, agent, agentId) => ({ type: 'cost.request', session: 's1', request_id: id, mission: 'alpha', model: 'm', cost_usd_est: cost, tokens_in: 1, tokens_out: 2, agent, agent_id: agentId });
  const lines = [
    request('r1', 0.000000001, 'main', null), request('r2', 0.1, 'lsh:standard', 'a1'), request('r3', 0.2, 'lsh:standard', 'a2'),
    request('r4', 0.123456789, 'lsh:review', 'b1'), request('r5', 0.3, undefined, null), request('r6', 0.05, 'custom', 'c1'),
  ];
  fs.writeFileSync(events, lines.map((line) => JSON.stringify(line)).join('\n'));
  const report = run({ events, mission: null, expect: null, transcript: null });
  const byName = Object.fromEntries(report.groups.agent_name.map((row) => [row.key, row]));
  assert.deepEqual(Object.keys(byName).sort(), ['custom', 'lsh:review', 'lsh:standard', 'main']);
  assert.equal(byName['lsh:standard'].requests, 2, 'two runs of lsh:standard are one line');
  assert.equal(byName['lsh:standard'].cost_nano, 300000000);
  assert.equal(byName.main.requests, 2, 'no agent field = main session');
  const check = report.checks.find((c) => c.name === 'agent_name');
  assert.ok(check.equal);
  assert.equal(report.groups.agent_name.reduce((sum, row) => sum + row.cost_nano, 0), report.total.cost_nano);
  const text = formatReport(report);
  assert.match(text, /By agent name \(main = main session/);
  assert.match(text, /by agent_name: sum of lines .* -> OK/);
});

test('B5: the report of a project reads the legacy journal and every day file', () => {
  const dir = tempDir();
  const { dayFile, legacyEventsFile } = require('../scripts/events.js');
  const request = (id, cost, mission) => ({ type: 'cost.request', session: 's1', request_id: id, mission, model: 'm', cost_usd_est: cost, tokens_in: 1, tokens_out: 1 });
  fs.mkdirSync(path.dirname(dayFile(dir, '2026-11-19')), { recursive: true });
  fs.mkdirSync(path.dirname(legacyEventsFile(dir)), { recursive: true });
  fs.writeFileSync(legacyEventsFile(dir), `${JSON.stringify(request('r0', 0.5, 'alpha'))}\n`);
  fs.writeFileSync(dayFile(dir, '2026-11-19'), `${JSON.stringify(request('r1', 0.25, 'alpha'))}\n`);
  fs.writeFileSync(dayFile(dir, '2026-11-20'), `${JSON.stringify(request('r2', 0.125, 'alpha'))}\n`);
  const report = run({ dir, events: null, mission: 'alpha', session: null, transcript: null, expect: null });
  assert.equal(report.requests, 3);
  assert.equal(report.total.cost_nano, 875000000);
});
