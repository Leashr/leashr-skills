#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { appendEvent, eventsFile, bindSession, MISSION_ATTRIBUTE } = require('./events.js');

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const HEARTBEAT_MS = 2000;
const COST_METRICS = { 'claude_code.cost.usage': 'cost', 'claude_code.token.usage': 'tokens' };
// Never copied into events.jsonl. Events are built from an allowlist below, this list
// documents the personal fields Claude Code exports by default and is checked in tests.
const PERSONAL_KEYS = ['user.email', 'user.account_uuid', 'user.account_id', 'user.id', 'organization.id'];

function anyValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('stringValue' in value) return value.stringValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('boolValue' in value) return value.boolValue;
  return null;
}

function attributes(list) {
  const result = {};
  for (const item of list || []) {
    if (PERSONAL_KEYS.includes(item.key)) continue;
    result[item.key] = anyValue(item.value);
  }
  return result;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function nanoToIso(nano) {
  if (!nano) return new Date().toISOString();
  return new Date(Number(BigInt(nano) / 1000000n)).toISOString();
}

function agentOf(attrs) {
  return { agent: attrs['agent.name'] || 'main', agent_id: attrs.agent_id || null };
}

function eventsFromLogs(payload) {
  const events = [];
  for (const resourceLog of payload.resourceLogs || []) {
    const resource = attributes(resourceLog.resource && resourceLog.resource.attributes);
    for (const scopeLog of resourceLog.scopeLogs || []) {
      for (const record of scopeLog.logRecords || []) {
        const attrs = attributes(record.attributes);
        const name = attrs['event.name'] || anyValue(record.body);
        if (name !== 'api_request' && name !== 'claude_code.api_request') continue;
        events.push({
          ts: attrs['event.timestamp'] || nanoToIso(record.timeUnixNano),
          mission: attrs[MISSION_ATTRIBUTE] || resource[MISSION_ATTRIBUTE] || null,
          type: 'cost.request',
          model: attrs.model || null,
          effort: attrs.effort || null,
          tokens_in: toNumber(attrs.input_tokens),
          tokens_out: toNumber(attrs.output_tokens),
          tokens_cache_read: toNumber(attrs.cache_read_tokens),
          tokens_cache_write: toNumber(attrs.cache_creation_tokens),
          cost_usd_est: toNumber(attrs.cost_usd),
          source: 'otel',
          ...agentOf(attrs),
          session: attrs['session.id'] || null,
          request_id: attrs.request_id || null,
        });
      }
    }
  }
  return events;
}

function eventsFromMetrics(payload) {
  const events = [];
  for (const resourceMetric of payload.resourceMetrics || []) {
    const resource = attributes(resourceMetric.resource && resourceMetric.resource.attributes);
    for (const scopeMetric of resourceMetric.scopeMetrics || []) {
      for (const metric of scopeMetric.metrics || []) {
        const kind = COST_METRICS[metric.name];
        if (!kind) continue;
        const data = metric.sum || metric.gauge || {};
        const temporality = data.aggregationTemporality === 2 ? 'cumulative' : 'delta';
        for (const point of data.dataPoints || []) {
          const attrs = attributes(point.attributes);
          const value = toNumber(point.asDouble !== undefined ? point.asDouble : point.asInt);
          events.push({
            ts: nanoToIso(point.timeUnixNano),
            mission: attrs[MISSION_ATTRIBUTE] || resource[MISSION_ATTRIBUTE] || null,
            type: 'cost.metric',
            model: attrs.model || null,
            effort: attrs.effort || null,
            cost_usd_est: kind === 'cost' ? value : null,
            source: 'otel',
            metric: kind,
            token_type: kind === 'tokens' ? attrs.type || null : null,
            tokens: kind === 'tokens' ? value : null,
            temporality,
            ...agentOf(attrs),
            session: attrs['session.id'] || null,
          });
        }
      }
    }
  }
  return events;
}

function handlePayload(urlPath, payload) {
  if (urlPath.endsWith('/v1/logs')) return eventsFromLogs(payload);
  if (urlPath.endsWith('/v1/metrics')) return eventsFromMetrics(payload);
  return [];
}

// Liveness signal for lsh-cap: a cap that reads OpenTelemetry cost must know the collector is up.
function heartbeatFile(projectDir) {
  return path.join(projectDir, '.leashr', 'state', 'collector.json');
}

function writeHeartbeat(file, info) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...info, pid: process.pid, updated_at: Date.now() }));
  fs.renameSync(tmp, file);
}

// events: a file, or a function returning the file to append to now (the day file changes at midnight).
// The leashr.mission attribute is fixed when the agent starts. The mission a session is bound to (see bindSession in
// events.js) is what the hooks decided on, so a request takes the binding; the attribute is kept as mission_attr when they differ.
function stampSessionMission(project, event, eventsPath) {
  if (!project || !event.session) return event;
  const bound = bindSession(project, event.session, { mission: event.mission, from: 'otel' }, { eventsPath, by: 'collector' });
  if (!bound.binding || bound.mission === event.mission) return event;
  return { ...event, mission: bound.mission, mission_attr: event.mission };
}

function createCollector({ events, log = () => {}, project = null }) {
  let warnedProtobuf = false;
  return http.createServer((request, response) => {
    const reply = (status, body) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(body));
    };
    if (request.method !== 'POST') return reply(405, { error: 'POST only' });
    const type = String(request.headers['content-type'] || '');
    if (type.includes('protobuf')) {
      if (!warnedProtobuf) log('Protobuf payload refused: set OTEL_EXPORTER_OTLP_PROTOCOL=http/json');
      warnedProtobuf = true;
      return reply(415, { error: 'use http/json' });
    }
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reply(413, { error: 'payload too large' });
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (response.writableEnded) return;
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return reply(400, { error: 'invalid JSON' });
      }
      try {
        const produced = handlePayload(request.url || '', payload);
        const target = typeof events === 'function' ? events() : events;
        for (const event of produced) appendEvent(target, stampSessionMission(project, event, target));
        reply(200, {});
      } catch (error) {
        log(`Write failed: ${error.message}`);
        reply(500, { error: 'write failed' });
      }
    });
  });
}

function parseArgs(argv) {
  const options = { dir: process.cwd(), port: 4318, host: '127.0.0.1', events: null, heartbeat: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = argv[++i];
    else if (arg === '--port') options.port = Number(argv[++i]);
    else if (arg === '--host') options.host = argv[++i];
    else if (arg === '--events') options.events = argv[++i];
    else if (arg === '--heartbeat') options.heartbeat = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.events) options.events = path.resolve(options.events);
  options.heartbeat = path.resolve(options.heartbeat || heartbeatFile(path.resolve(options.dir)));
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\nUsage: collector.js [--dir <project>] [--events <file>] [--heartbeat <file>] [--port 4318] [--host 127.0.0.1]\n`);
    process.exit(1);
  }
  const log = (message) => process.stderr.write(`${message}\n`);
  const eventsTarget = options.events || (() => eventsFile(path.resolve(options.dir)));
  const server = createCollector({ events: eventsTarget, log, project: path.resolve(options.dir) });
  const startedAt = Date.now();
  const beat = () => {
    try {
      writeHeartbeat(options.heartbeat, { started_at: startedAt, endpoint: `http://${options.host}:${options.port}` });
    } catch (error) {
      log(`Heartbeat not written: ${error.message}`);
    }
  };
  server.listen(options.port, options.host, () => {
    beat();
    setInterval(beat, HEARTBEAT_MS);
    process.stdout.write(`Leashr OTLP/HTTP collector on http://${options.host}:${options.port} -> ${options.events || path.join(path.resolve(options.dir), '.mission', 'events', '<day>.jsonl')}\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) main();

module.exports = { PERSONAL_KEYS, attributes, eventsFromLogs, eventsFromMetrics, handlePayload, createCollector, parseArgs, heartbeatFile, writeHeartbeat };
