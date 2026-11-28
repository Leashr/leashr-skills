#!/usr/bin/env node
'use strict';
// Context state of a Claude Code session, read from its transcript, the Leashr journal and git, never invented:
// every element carries its source (transcript uuid or journal event). No model call, no network.
//   report   what fills the context: tokens of the last call, biggest tool results, handoff preview (/lsh-context)
//   extract  the state as JSON (state.json, schema version 1)
//   check    validates a state or handoff file
//   handoff  writes .mission/handoffs/<mission>-<stamp>.json, decisions checked against the transcript (/lsh-handoff)
//   verify   re-checks every quoted evidence of a handoff against its transcript
//   resume   prints the latest handoff of the current mission and marks it consumed (/lsh-resume)
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readProjectEvents, attributedRequests, readSessionBinding, readCurrentMission, appendEvent, eventsFile, toNano, fromNano, redact } = require('./events.js');

const VERSION = 1;
const HANDOFF_MAX_CHARS = 8000;
const MAX_AGE_HOURS = 24;
const BIG_RESULT_BYTES = 20000;
const TOP = 10;
const TEXT_MAX = 2000;
const COMMAND_MAX = 300;
const KEEP_REQUESTS = 8;
const MIN_EVIDENCE = 15;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const PROOF = /\b(?:test|tests|build|lint|check|typecheck|tsc|pytest|vitest|jest|cargo|go\s+(?:test|build|vet)|node\s+--test|validate)\b/i;
const NOT_A_REQUEST = /^\s*<(?:command-|local-command-|system-reminder|task-notification|bash-)/;
const STATE_KEYS = ['version', 'mission', 'session', 'created', 'transcript', 'git', 'requests', 'files_touched', 'commands_failed', 'proofs', 'denied', 'open_tasks', 'decisions', 'cost'];
const LIST_KEYS = ['requests', 'files_touched', 'commands_failed', 'proofs', 'denied', 'open_tasks', 'decisions'];

class ContextError extends Error {}

// Claude Code keeps transcripts in <config>/projects/<cwd with every non-alphanumeric character replaced by ->/<session>.jsonl.
function projectTranscriptDir(project, env = process.env) {
  const config = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(config, 'projects', path.resolve(project).replace(/[^A-Za-z0-9]/g, '-'));
}

function findTranscript(project, { transcript = null, session = null } = {}, env = process.env) {
  if (transcript) {
    if (!fs.existsSync(transcript)) throw new ContextError(`transcript not found: ${transcript}`);
    return path.resolve(transcript);
  }
  const dir = projectTranscriptDir(project, env);
  if (session) {
    const file = path.join(dir, `${session}.jsonl`);
    if (!fs.existsSync(file)) throw new ContextError(`no transcript for session ${session} in ${dir}`);
    return file;
  }
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : [];
  if (!files.length) throw new ContextError(`no transcript found in ${dir}; pass --transcript <file> or --session <id>`);
  return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function readTranscript(file) {
  const lines = [];
  let unparsable = 0;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw));
    } catch {
      unparsable += 1;
    }
  }
  return { lines, unparsable };
}

const blocks = (line) => {
  const content = line.message && line.message.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
};

function resultText(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return block.content.map((c) => (c && c.type === 'text' ? c.text : '')).join('\n');
  return '';
}

// Everything a quoted evidence may come from: what the user wrote, what the assistant wrote, what tools returned.
// Secrets are masked in the corpus and in every evidence alike, so a handoff never stores one and still verifies.
function transcriptCorpus(lines) {
  const parts = [];
  for (const line of lines) {
    if (line.type !== 'user' && line.type !== 'assistant') continue;
    for (const b of blocks(line)) {
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'tool_result') parts.push(resultText(b));
      else if (b.type === 'tool_use') parts.push(JSON.stringify(b.input || {}));
    }
  }
  return redact(parts.join('\n'), Infinity);
}

const masked = (text) => redact(text, Infinity);

const mainChain = (line) => !line.isSidechain;

function sessionOf(lines) {
  const line = lines.find((l) => typeof l.sessionId === 'string');
  return line ? line.sessionId : null;
}

function runGit(project, args) {
  const run = spawnSync('git', args, { cwd: project, encoding: 'utf8', timeout: 5000, windowsHide: true });
  return run.status === 0 ? run.stdout.trim() : null;
}

function gitState(project) {
  const branch = runGit(project, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === null) return null;
  const status = runGit(project, ['status', '--porcelain']) || '';
  return {
    branch,
    head: runGit(project, ['rev-parse', '--short', 'HEAD']),
    changed: status.split('\n').filter(Boolean).map((l) => l.slice(3)).slice(0, 50),
    source: 'git',
  };
}

function missionOf(project, session) {
  const bound = readSessionBinding(project, session);
  if (bound) return { mission: bound.mission, from: 'session' };
  try {
    const current = readCurrentMission(project);
    return current ? { mission: current.mission, from: 'current' } : { mission: null, from: null };
  } catch {
    return { mission: null, from: 'unreadable' };
  }
}

function keepRequests(requests) {
  if (requests.length <= KEEP_REQUESTS) return requests;
  return [requests[0], ...requests.slice(-(KEEP_REQUESTS - 1))];
}

function extractState(project, transcriptFile, { now = Date.now() } = {}) {
  const { lines } = readTranscript(transcriptFile);
  const session = sessionOf(lines);
  const uses = new Map();
  const requests = [];
  const touched = new Map();
  const failed = new Map();
  const proofs = [];
  for (const line of lines.filter(mainChain)) {
    if (line.type === 'user' && !line.isMeta) {
      const texts = blocks(line).filter((b) => b.type === 'text' && typeof b.text === 'string' && !NOT_A_REQUEST.test(b.text));
      if (texts.length && !blocks(line).some((b) => b.type === 'tool_result')) {
        requests.push({ text: redact(texts.map((b) => b.text).join('\n'), TEXT_MAX), ts: line.timestamp || null, source: line.uuid });
      }
    }
    for (const b of blocks(line)) {
      if (b.type === 'tool_use') {
        uses.set(b.id, { name: b.name, input: b.input || {}, uuid: line.uuid, ts: line.timestamp || null });
        const file = b.input && (b.input.file_path || b.input.notebook_path);
        if (EDIT_TOOLS.has(b.name) && typeof file === 'string') {
          const entry = touched.get(file) || { path: file, operations: [], last_ts: null, source: line.uuid };
          if (!entry.operations.includes(b.name)) entry.operations.push(b.name);
          entry.last_ts = line.timestamp || entry.last_ts;
          entry.source = line.uuid;
          touched.set(file, entry);
        }
      }
      if (b.type === 'tool_result' && uses.has(b.tool_use_id)) {
        const use = uses.get(b.tool_use_id);
        if (!SHELL_TOOLS.has(use.name) || typeof use.input.command !== 'string') continue;
        const command = redact(use.input.command, COMMAND_MAX);
        const text = resultText(b);
        if (b.is_error === true) {
          const exit = /\bExit code (\d+)\b/.exec(text);
          const entry = failed.get(command) || { command, exit_code: null, count: 0, last_error: null, source: line.uuid };
          entry.count += 1;
          entry.exit_code = exit ? Number(exit[1]) : entry.exit_code;
          entry.last_error = redact(text.trim().split('\n').slice(-3).join(' '), COMMAND_MAX);
          entry.source = line.uuid;
          failed.set(command, entry);
        } else if (PROOF.test(use.input.command)) {
          proofs.push({ command, ts: line.timestamp || null, source: line.uuid });
        }
      }
    }
  }
  const { mission, from } = missionOf(project, session);
  const { events } = readProjectEvents(project);
  const denied = events
    .filter((e) => session && e.session === session && ['guard.denied', 'cap.reached', 'cap.denied'].includes(e.type))
    .map((e) => ({ type: e.type, rule: e.rule || null, tool: e.tool || null, target: e.target ? redact(e.target, COMMAND_MAX) : null, ts: e.ts, source: `journal:${e.type}@${e.ts}` }));
  const requestsOfMission = mission ? attributedRequests(events).requests.filter((r) => r.mission === mission) : [];
  const cost = requestsOfMission.length
    ? { usd: fromNano(requestsOfMission.reduce((sum, r) => sum + (Number.isFinite(Number(r.cost_usd_est)) ? toNano(Number(r.cost_usd_est)) : 0), 0)), requests: requestsOfMission.length, source: 'journal:cost.request' }
    : null;
  return {
    version: VERSION,
    mission,
    mission_from: from,
    session,
    created: new Date(now).toISOString(),
    transcript: transcriptFile,
    git: gitState(project),
    requests: keepRequests(requests),
    files_touched: [...touched.values()],
    commands_failed: [...failed.values()],
    proofs: proofs.slice(-10),
    denied,
    open_tasks: [],
    decisions: [],
    cost,
  };
}

function checkState(state) {
  const errors = [];
  if (!state || typeof state !== 'object' || Array.isArray(state)) return ['not a JSON object'];
  if (state.version !== VERSION) errors.push(`version must be ${VERSION}`);
  for (const key of STATE_KEYS) if (!(key in state)) errors.push(`missing ${key}`);
  for (const key of LIST_KEYS) {
    if (!Array.isArray(state[key])) {
      errors.push(`${key} must be an array`);
      continue;
    }
    state[key].forEach((item, i) => {
      if (!item || typeof item !== 'object') errors.push(`${key}[${i}] is not an object`);
      else if (key === 'decisions' || key === 'open_tasks') {
        if (typeof item.text !== 'string' || !item.text.trim()) errors.push(`${key}[${i}].text missing`);
        if (typeof item.evidence !== 'string' || !item.evidence.trim()) errors.push(`${key}[${i}].evidence missing`);
      } else if (typeof item.source !== 'string' || !item.source) errors.push(`${key}[${i}] has no source`);
    });
  }
  return errors;
}

// Model-written items are kept only when their evidence is a verbatim substring of the transcript.
function verifyEvidence(items, corpus, label) {
  const errors = [];
  (items || []).forEach((item, i) => {
    if (!item || typeof item.evidence !== 'string' || !item.evidence.trim()) errors.push(`${label}[${i}]: no evidence`);
    else if (item.evidence.trim().length < MIN_EVIDENCE) errors.push(`${label}[${i}]: evidence shorter than ${MIN_EVIDENCE} characters, quote a whole phrase`);
    else if (!corpus.includes(masked(item.evidence))) errors.push(`${label}[${i}]: evidence not found in the transcript: ${JSON.stringify(redact(item.evidence, 80))}`);
  });
  return errors;
}

// Priority order, fixed: objective, open tasks, dead ends, refusals, decisions, proofs, files. Whole items only.
function renderHandoff(state, { maxChars = HANDOFF_MAX_CHARS, note = null } = {}) {
  const head = [`# Handoff ${state.mission || '(no mission)'} - session ${state.session || 'n/a'} - ${state.created}`];
  if (note) head.push(`Note: ${redact(note, Math.min(TEXT_MAX, Math.floor(maxChars / 4)))}`);
  if (state.git) head.push(`Git: ${state.git.branch} @ ${state.git.head}${state.git.changed.length ? `, ${state.git.changed.length} changed file(s)` : ''}`);
  const objective = state.requests.length ? [state.requests[0], ...state.requests.slice(1).slice(-2)] : [];
  const sections = [
    ['Objective (user requests, verbatim)', objective.map((r) => `- ${r.text}`)],
    ['Open tasks', state.open_tasks.map((t) => `- ${redact(t.text, TEXT_MAX)}`)],
    ['Dead ends: commands that failed, do not retry blindly', state.commands_failed.map((c) => `- \`${c.command}\` failed ${c.count}x${c.exit_code !== null ? ` (exit ${c.exit_code})` : ''}${c.last_error ? `: ${c.last_error}` : ''}`)],
    ['Refused by Leashr', state.denied.map((d) => `- ${d.type} ${d.rule || ''}${d.tool ? ` ${d.tool}` : ''}${d.target ? ` ${d.target}` : ''}`)],
    ['Decisions', state.decisions.map((d) => `- ${redact(d.text, TEXT_MAX)} (quote: "${redact(d.evidence, 200)}")`)],
    ['Proofs that passed', state.proofs.map((p) => `- \`${p.command}\``)],
    ['Files touched', state.files_touched.map((f) => `- ${f.path} (${f.operations.join(', ')})`)],
  ];
  const footerRoom = 120;
  let text = head.join('\n');
  let left = 0;
  for (const [title, items] of sections) {
    if (!items.length) continue;
    const titleLine = `\n\n## ${title}`;
    if (text.length + titleLine.length + footerRoom > maxChars) {
      left += items.length;
      continue;
    }
    let section = titleLine;
    let added = 0;
    for (const item of items) {
      if (text.length + section.length + item.length + 1 + footerRoom > maxChars) {
        left += 1;
        continue;
      }
      section += `\n${item}`;
      added += 1;
    }
    if (added) text += section;
  }
  if (left) text += `\n\n(${left} item(s) left out to stay under ${maxChars} characters)`;
  return text;
}

function handoffsDir(project) {
  return path.join(project, '.mission', 'handoffs');
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function readJsonFile(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ContextError(`${label} ${file}: ${error.code === 'ENOENT' ? 'not found' : error.message}`);
  }
}

function writeHandoff(project, transcriptFile, { decisionsFile = null, note = null, maxChars = HANDOFF_MAX_CHARS, now = Date.now() } = {}) {
  const state = extractState(project, transcriptFile, { now });
  if (decisionsFile) {
    const drafted = readJsonFile(decisionsFile, 'decisions file');
    const decisions = Array.isArray(drafted.decisions) ? drafted.decisions : [];
    const openTasks = Array.isArray(drafted.open_tasks) ? drafted.open_tasks : [];
    const corpus = transcriptCorpus(readTranscript(transcriptFile).lines);
    const errors = [...verifyEvidence(decisions, corpus, 'decisions'), ...verifyEvidence(openTasks, corpus, 'open_tasks')];
    if (errors.length) throw new ContextError(`handoff refused, nothing written:\n  ${errors.join('\n  ')}`);
    state.decisions = decisions.map((d) => ({ text: masked(String(d.text)), evidence: masked(d.evidence) }));
    state.open_tasks = openTasks.map((t) => ({ text: masked(String(t.text)), evidence: masked(t.evidence) }));
  }
  const errors = checkState(state);
  if (errors.length) throw new ContextError(`invalid state: ${errors.join('; ')}`);
  if (state.mission !== null && !SLUG.test(state.mission)) throw new ContextError(`mission ${JSON.stringify(state.mission)} is not a valid slug (lsh-mission: [a-z0-9][a-z0-9._-]{0,63}); nothing written`);
  const text = renderHandoff(state, { maxChars, note });
  const dir = handoffsDir(project);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  const file = path.join(dir, `${state.mission || 'no-mission'}-${stamp(now)}.json`);
  const handoff = { ...state, note: note ? redact(note, TEXT_MAX) : null, text, consumed_at: null };
  fs.writeFileSync(file, `${JSON.stringify(handoff, null, 2)}\n`);
  appendEvent(eventsFile(project, new Date(now)), {
    ts: new Date(now).toISOString(),
    mission: state.mission,
    type: 'context.handoff',
    source: 'lsh-context',
    session: state.session,
    file: path.basename(file),
    chars: text.length,
    decisions: state.decisions.length,
    open_tasks: state.open_tasks.length,
    commands_failed: state.commands_failed.length,
  });
  return { file, handoff };
}

function verifyHandoff(file, transcriptOverride = null) {
  const handoff = readJsonFile(file, 'handoff');
  const errors = checkState(handoff);
  const transcriptFile = transcriptOverride || handoff.transcript;
  if (!transcriptFile || !fs.existsSync(transcriptFile)) return [...errors, `transcript not found: ${transcriptFile}`];
  const corpus = transcriptCorpus(readTranscript(transcriptFile).lines);
  return [...errors, ...verifyEvidence(handoff.decisions, corpus, 'decisions'), ...verifyEvidence(handoff.open_tasks, corpus, 'open_tasks')];
}

// skipConsumed (automatic resume at /clear): a handoff already loaded once is not loaded again, quietly.
function resumeHandoff(project, { file = null, mission = null, maxAgeHours = MAX_AGE_HOURS, now = Date.now(), skipConsumed = false } = {}) {
  const dir = handoffsDir(project);
  let target = file;
  const skipped = [];
  const wanted = mission || missionOf(project, null).mission;
  if (!target) {
    const candidates = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f)) : [];
    const readable = [];
    for (const f of candidates) {
      try {
        readable.push({ f, h: JSON.parse(fs.readFileSync(f, 'utf8')) });
      } catch {
        skipped.push(path.basename(f));
      }
    }
    const mine = readable.filter((c) => c.h && c.h.mission === wanted).sort((a, b) => String(b.h.created).localeCompare(String(a.h.created)));
    if (!mine.length) return { loaded: false, quiet: true, notice: `no handoff for mission ${wanted || '(none)'} in ${dir}${skipped.length ? ` (unreadable, skipped: ${skipped.join(', ')})` : ''}` };
    target = mine[0].f;
  }
  const handoff = readJsonFile(target, 'handoff');
  if (skipConsumed && handoff && handoff.consumed_at) return { loaded: false, quiet: true, notice: `handoff ${path.basename(target)} was already loaded at ${handoff.consumed_at}` };
  if (!handoff || typeof handoff.text !== 'string') return { loaded: false, notice: `handoff ${path.basename(target)} has no text; not loaded` };
  if (handoff.mission !== wanted) return { loaded: false, notice: `handoff ${path.basename(target)} belongs to mission ${handoff.mission}, not ${wanted || '(none)'}; not loaded` };
  const ageHours = (now - Date.parse(handoff.created)) / 3600000;
  if (!(ageHours <= maxAgeHours)) return { loaded: false, notice: `handoff ${path.basename(target)} is ${Math.round(ageHours)} h old (limit ${maxAgeHours} h); not loaded` };
  const wasConsumed = handoff.consumed_at;
  handoff.consumed_at = new Date(now).toISOString();
  fs.writeFileSync(target, `${JSON.stringify(handoff, null, 2)}\n`);
  appendEvent(eventsFile(project, new Date(now)), { ts: handoff.consumed_at, mission: handoff.mission, type: 'context.resume', source: 'lsh-context', file: path.basename(target), chars: handoff.text.length, again: Boolean(wasConsumed) });
  return { loaded: true, file: target, text: handoff.text, again: Boolean(wasConsumed), skipped };
}

function usageTotal(usage) {
  const parts = {
    input_tokens: usage.input_tokens || 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
    cache_read_input_tokens: usage.cache_read_input_tokens || 0,
    output_tokens: usage.output_tokens || 0,
  };
  return { total: Object.values(parts).reduce((a, b) => a + b, 0), ...parts };
}

function contextReport(project, transcriptFile, { top = TOP, bigBytes = BIG_RESULT_BYTES, now = Date.now() } = {}) {
  const { lines, unparsable } = readTranscript(transcriptFile);
  const main = lines.filter(mainChain);
  const lastAssistant = [...main].reverse().find((l) => l.type === 'assistant' && l.message && l.message.usage);
  const uses = new Map();
  const results = [];
  let compactions = 0;
  for (const line of main) {
    if (line.type === 'system' && line.subtype === 'compact_boundary') compactions += 1;
    for (const b of blocks(line)) {
      if (b.type === 'tool_use') uses.set(b.id, b.name);
      if (b.type === 'tool_result') results.push({ tool: uses.get(b.tool_use_id) || 'unknown', bytes: Buffer.byteLength(resultText(b), 'utf8'), uuid: line.uuid });
    }
  }
  results.sort((a, b) => b.bytes - a.bytes);
  const state = extractState(project, transcriptFile, { now });
  return {
    transcript: transcriptFile,
    session: state.session,
    mission: state.mission,
    last_call: lastAssistant ? { uuid: lastAssistant.uuid, model: lastAssistant.message.model || null, ...usageTotal(lastAssistant.message.usage) } : null,
    compactions,
    tool_results: results.length,
    biggest: results.slice(0, top).map((r) => ({ ...r, big: r.bytes > bigBytes })),
    big_result_bytes: bigBytes,
    handoff_preview: renderHandoff(state),
    unparsable,
  };
}

function formatReport(r) {
  const out = [`Leashr context - session ${r.session || 'n/a'}${r.mission ? `, mission ${r.mission}` : ''}`, `Transcript: ${r.transcript.replace(/\\/g, '/')}`];
  if (!r.last_call) out.push('Last call: n/a (no assistant message with usage in the transcript)');
  else out.push(`Last call (${r.last_call.model || 'model n/a'}): ${r.last_call.total} tokens = input ${r.last_call.input_tokens} + cache write ${r.last_call.cache_creation_input_tokens} + cache read ${r.last_call.cache_read_input_tokens} + output ${r.last_call.output_tokens}`);
  out.push(`Compactions in this transcript: ${r.compactions}`);
  out.push(`Biggest tool results (${r.tool_results} in total):`);
  if (!r.biggest.length) out.push('  none');
  for (const b of r.biggest) out.push(`  ${String(b.bytes).padStart(8)} bytes  ${b.tool}  ${b.uuid}${b.big ? `  BIG (> ${r.big_result_bytes}): delegate such reads to a sub-agent or read with offset/limit` : ''}`);
  if (r.unparsable) out.push(`Transcript lines not parsed: ${r.unparsable}`);
  out.push(`Handoff preview (${r.handoff_preview.length} characters, what /lsh-handoff would write without decisions):`);
  out.push(r.handoff_preview.split('\n').map((l) => `  | ${l}`).join('\n'));
  return `${out.join('\n')}\n`;
}

// --- Hooks (lsh-init --context). A hook never blocks and never delays a compaction: any error exits 0 silently. ---

const PRECOMPACT_MAX = 9000;
const REMINDER_MAX = 3000;
const SUMMARY_GUARD = [
  'Write the full summary of the whole conversation now. Do not answer the last message and do not reply with only "OK" or what comes next: the last message is part of what you summarize.',
  'Keep in the summary, verbatim: every identifier, code word, file path, number and command; every decision with its reason; every constraint the user gave (what must not be touched or changed); every command that failed, its error and what to use instead; what remains to be done.',
];

// Whole items only, in priority order, under maxChars.
function fitItems(head, sections, maxChars) {
  let text = head;
  let left = 0;
  for (const [title, items] of sections) {
    if (!items.length) continue;
    let section = `\n\n${title}`;
    let added = 0;
    for (const item of items) {
      if (text.length + section.length + item.length + 1 > maxChars) {
        left += 1;
        continue;
      }
      section += `\n${item}`;
      added += 1;
    }
    if (added) text += section;
  }
  return { text, left };
}

function preCompactText(state, customInstructions, { maxChars = PRECOMPACT_MAX } = {}) {
  const custom = typeof customInstructions === 'string' && customInstructions.trim() ? redact(customInstructions.trim(), Math.floor(maxChars / 3)) : null;
  const head = [
    ...(custom ? [`The user's own instructions for this summary come first: ${custom}`, ''] : []),
    'Leashr compaction guide (lsh-context):',
    ...SUMMARY_GUARD,
  ].join('\n');
  const { text } = fitItems(head, [
    ['User requests, verbatim (carry each one into the summary):', state.requests.map((r) => `- ${r.text}`)],
    ['Commands that already failed (dead ends: keep each with its error):', state.commands_failed.map((c) => `- \`${c.command}\` failed ${c.count}x${c.exit_code !== null ? ` (exit ${c.exit_code})` : ''}${c.last_error ? `: ${c.last_error}` : ''}`)],
    ['Refused by Leashr (do not retry):', state.denied.map((d) => `- ${d.type} ${d.rule || ''}${d.tool ? ` ${d.tool}` : ''}${d.target ? ` ${d.target}` : ''}`)],
    ['Files edited:', state.files_touched.map((f) => `- ${f.path} (${f.operations.join(', ')})`)],
    ['Checks that passed:', state.proofs.map((p) => `- \`${p.command}\``)],
  ], maxChars);
  return text;
}

function reminderText(state, { maxChars = REMINDER_MAX } = {}) {
  const head = `Leashr (lsh-context): the context was just compacted${state.mission ? ` (mission ${state.mission})` : ''}. The full state of the session, with sources, is printed by: node .leashr/bin/context.js extract`;
  const { text } = fitItems(head, [
    ['Commands that already failed in this session: do not run them again unchanged, fix the cause or use another command first.', state.commands_failed.map((c) => `- \`${c.command}\`${c.exit_code !== null ? ` (exit ${c.exit_code})` : ''}`)],
    ['Refused by Leashr in this session (do not retry):', state.denied.map((d) => `- ${d.rule || d.type}${d.target ? ` ${d.target}` : ''}`)],
  ], maxChars);
  return text;
}

function lastCompactBoundary(lines) {
  const boundary = [...lines].reverse().find((l) => l.type === 'system' && l.subtype === 'compact_boundary');
  return boundary && boundary.compactMetadata ? boundary.compactMetadata : boundary && boundary.compact_metadata ? boundary.compact_metadata : null;
}

// A session forked with --fork-session has no transcript file until its first message is written (observed on
// 2.1.310: /compact as the first message of a fork gives PreCompact a transcript_path that does not exist). The
// messages being compacted are then those of the most recent transcript of the folder, as /lsh-context reads it.
function hookTranscript(input) {
  if (typeof input.transcript_path !== 'string' || !input.transcript_path) return null;
  if (fs.existsSync(input.transcript_path)) return { file: input.transcript_path, fallback: false };
  const dir = path.dirname(input.transcript_path);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : [];
  if (!files.length) return null;
  return { file: files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0], fallback: true };
}

function hookProject(input, env) {
  return path.resolve(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
}

function logHookError(project, hook, error, now) {
  try {
    if (!fs.existsSync(path.join(project, '.mission'))) return;
    appendEvent(eventsFile(project, new Date(now)), { ts: new Date(now).toISOString(), mission: null, type: 'context.error', source: 'lsh-context', hook, error: redact(String(error && error.message ? error.message : error), 200) });
  } catch {
    // the journal is best effort here: a hook must never fail
  }
}

// Returns the text to print (stdout) or null. Never throws.
function runHook(name, rawInput, { env = process.env, now = Date.now(), autoResume = false, maxAgeHours = MAX_AGE_HOURS } = {}) {
  let input;
  try {
    input = JSON.parse(rawInput);
    if (!input || typeof input !== 'object') return null;
  } catch {
    return null;
  }
  const project = hookProject(input, env);
  try {
    const found = name === 'post-compact' ? null : hookTranscript(input);
    const transcript = name === 'post-compact'
      ? (typeof input.transcript_path === 'string' && fs.existsSync(input.transcript_path) ? input.transcript_path : null)
      : found && found.file;
    if (name === 'pre-compact') {
      if (!transcript) throw new ContextError('transcript_path missing or unreadable');
      return preCompactText(extractState(project, transcript, { now }), input.custom_instructions);
    }
    if (name === 'post-compact') {
      if (!fs.existsSync(path.join(project, '.mission'))) return null;
      const summary = typeof input.compact_summary === 'string' ? input.compact_summary : '';
      const lines = transcript ? readTranscript(transcript).lines : [];
      const meta = lastCompactBoundary(lines) || {};
      const { mission } = missionOf(project, input.session_id || null);
      appendEvent(eventsFile(project, new Date(now)), {
        ts: new Date(now).toISOString(),
        mission,
        type: 'context.compact',
        source: 'lsh-context',
        session: input.session_id || null,
        trigger: input.trigger || meta.trigger || null,
        pre_tokens: Number.isFinite(meta.preTokens) ? meta.preTokens : Number.isFinite(meta.pre_tokens) ? meta.pre_tokens : null,
        post_tokens: Number.isFinite(meta.postTokens) ? meta.postTokens : Number.isFinite(meta.post_tokens) ? meta.post_tokens : null,
        duration_ms: Number.isFinite(meta.durationMs) ? meta.durationMs : Number.isFinite(meta.duration_ms) ? meta.duration_ms : null,
        summary_chars: summary.length,
        summary_sha256: crypto.createHash('sha256').update(summary).digest('hex'),
        summary_has_sections: /(?:^|\n)Summary:\s*\n/.test(summary),
      });
      return null;
    }
    if (name === 'session-start') {
      const source = input.source;
      if (source === 'compact') {
        if (!transcript) return null;
        const state = extractState(project, transcript, { now });
        if (!state.commands_failed.length && !state.denied.length) return null;
        return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: reminderText(state) } });
      }
      if (autoResume && (source === 'clear' || source === 'startup')) {
        const result = resumeHandoff(project, { maxAgeHours, now, skipConsumed: true });
        if (result.loaded) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `Leashr handoff of the previous session of this mission (lsh-context, ${path.basename(result.file)}):\n${result.text}` } });
        if (result.notice && !result.quiet) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `Leashr: no handoff loaded (${result.notice}).` } });
      }
      return null;
    }
    return null;
  } catch (error) {
    logHookError(project, name, error, now);
    return null;
  }
}

function parseArgs(argv) {
  const options = { command: argv[0], positional: [], dir: process.cwd(), transcript: null, session: null, json: false, decisions: null, note: null, mission: null, maxChars: HANDOFF_MAX_CHARS, maxAgeHours: MAX_AGE_HOURS, top: TOP, bigBytes: BIG_RESULT_BYTES, now: null };
  const numbers = { '--max-chars': 'maxChars', '--max-age-hours': 'maxAgeHours', '--top': 'top', '--big-bytes': 'bigBytes' };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new ContextError(`${arg} needs a value`);
      i += 1;
      return argv[i];
    };
    if (arg === '--dir') options.dir = value();
    else if (arg === '--transcript') options.transcript = value();
    else if (arg === '--session') options.session = value();
    else if (arg === '--decisions') options.decisions = value();
    else if (arg === '--note') options.note = value();
    else if (arg === '--mission') options.mission = value();
    else if (arg === '--now') options.now = value();
    else if (arg === '--json') options.json = true;
    else if (arg === '--auto-resume') options.autoResume = true;
    else if (numbers[arg]) {
      const n = Number(value());
      if (!(Number.isInteger(n) && n > 0)) throw new ContextError(`${arg} must be a positive integer`);
      options[numbers[arg]] = n;
    } else if (arg.startsWith('--')) throw new ContextError(`unknown option ${arg}`);
    else options.positional.push(arg);
  }
  if (options.maxChars < 500) throw new ContextError('--max-chars must be at least 500');
  if (options.now !== null) {
    const ms = Date.parse(options.now);
    if (!Number.isFinite(ms)) throw new ContextError('--now must be an ISO date');
    options.now = ms;
  }
  return options;
}

const USAGE = `Usage: context.js <command> [--dir <project>] [--transcript <file> | --session <id>] [--json]
  report [--top 10] [--big-bytes 20000]       what fills the context (/lsh-context)
  extract                                     the session state as JSON, every element with its source
  check <state-or-handoff.json>               schema check, exit 1 naming each problem
  handoff [--decisions <file>] [--note <t>] [--max-chars 8000]
                                              writes .mission/handoffs/<mission>-<stamp>.json (/lsh-handoff)
  verify <handoff.json>                       every quoted evidence must be in the transcript, else exit 1
  resume [<handoff.json>] [--mission <slug>] [--max-age-hours 24]
                                              prints the latest handoff of the mission, marks it consumed (/lsh-resume)
  hook pre-compact|post-compact|session-start [--auto-resume]
                                              Claude Code hooks (lsh-init --context): read the hook input on stdin, always exit 0
Without --transcript or --session, the most recent transcript of the project in Claude Code's projects folder is used.`;

function main(argv = process.argv.slice(2), out = (t) => process.stdout.write(t), err = (t) => process.stderr.write(t), env = process.env, readStdin = () => fs.readFileSync(0, 'utf8')) {
  if (argv[0] === 'hook') {
    let text = null;
    try {
      const autoResume = argv.includes('--auto-resume');
      text = runHook(argv[1], readStdin(), { env, autoResume });
    } catch {
      text = null;
    }
    if (text) out(`${text}\n`);
    return 0;
  }
  try {
    const o = parseArgs(argv);
    const project = path.resolve(o.dir);
    const now = o.now === null ? Date.now() : o.now;
    const transcriptFile = () => findTranscript(project, o, env);
    switch (o.command) {
      case 'report': {
        const report = contextReport(project, transcriptFile(), { top: o.top, bigBytes: o.bigBytes, now });
        out(o.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
        return 0;
      }
      case 'extract':
        out(`${JSON.stringify(extractState(project, transcriptFile(), { now }), null, 2)}\n`);
        return 0;
      case 'check': {
        if (!o.positional[0]) throw new ContextError('check needs a file');
        const errors = checkState(readJsonFile(o.positional[0], 'state'));
        if (errors.length) {
          err(`INVALID ${o.positional[0]}\n  ${errors.join('\n  ')}\n`);
          return 1;
        }
        out(`OK ${o.positional[0]}\n`);
        return 0;
      }
      case 'handoff': {
        const { file, handoff } = writeHandoff(project, transcriptFile(), { decisionsFile: o.decisions, note: o.note, maxChars: o.maxChars, now });
        out(o.json ? `${JSON.stringify({ file, chars: handoff.text.length }, null, 2)}\n` : `Handoff written: ${file} (${handoff.text.length} characters, ${handoff.decisions.length} decision(s), ${handoff.open_tasks.length} open task(s)).\nType /clear, then /lsh-resume in the new session.\n`);
        return 0;
      }
      case 'verify': {
        if (!o.positional[0]) throw new ContextError('verify needs a handoff file');
        const errors = verifyHandoff(o.positional[0], o.transcript);
        if (errors.length) {
          err(`REJECTED ${o.positional[0]}\n  ${errors.join('\n  ')}\n`);
          return 1;
        }
        out(`OK ${o.positional[0]}: every evidence is in the transcript\n`);
        return 0;
      }
      case 'resume': {
        const result = resumeHandoff(project, { file: o.positional[0] || null, mission: o.mission, maxAgeHours: o.maxAgeHours, now });
        if (!result.loaded) {
          err(`No handoff loaded: ${result.notice}\n`);
          return 1;
        }
        if (result.skipped.length) err(`Unreadable handoff file(s) skipped: ${result.skipped.join(', ')}\n`);
        out(`${result.again ? '(this handoff was already loaded once)\n' : ''}${result.text}\n`);
        return 0;
      }
      default:
        if (o.command && o.command !== '--help' && o.command !== '-h') throw new ContextError(`unknown command ${o.command}`);
        out(`${USAGE}\n`);
        return 0;
    }
  } catch (error) {
    if (!(error instanceof ContextError)) throw error;
    err(`error: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { projectTranscriptDir, findTranscript, readTranscript, transcriptCorpus, extractState, checkState, verifyEvidence, renderHandoff, writeHandoff, verifyHandoff, resumeHandoff, contextReport, formatReport, preCompactText, reminderText, runHook, parseArgs, main, ContextError, HANDOFF_MAX_CHARS, PRECOMPACT_MAX };
