// Usage: PROJ=<project> [OUT=<file.json>] node latency-ab.js <n> "<label>=<script> [args][::VAR:=value,...]" ...
// A/B latency of hook processes, interleaved (one run of each arm in turn, after 5 warm-up runs each), same PreToolUse
// input for all; "-" as script is the node -e 0 baseline. Per arm, VAR:=value sets an environment variable, and
// ARM_TP:=<file> sets the transcript_path of that arm's input. Env: PROJ (cwd and CLAUDE_PROJECT_DIR, required),
// SID (session id), TP (transcript_path), CMD (Bash command, default git status), TOOLUSE (tool_use_id).
// Used for data/latency-evaluate-ab-2026-11-26.json and data/latency-cap-transcript-2026-11-26.json (RESULTS.md).
const { spawnSync } = require('node:child_process');
const n = Number(process.argv[2]);
const proj = process.env.PROJ;
if (!proj) throw new Error('PROJ is required');
const payload = { session_id: process.env.SID || 'bench-s', transcript_path: process.env.TP || '', cwd: proj, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: process.env.CMD || 'git status' }, tool_use_id: process.env.TOOLUSE || 'toolu_1' };
const arms = process.argv.slice(3).map((a) => { const label = a.slice(0, a.indexOf('=')), rest = a.slice(a.indexOf('=') + 1); const [script, envs] = rest.split('::'); const env = { ...process.env, CLAUDE_PROJECT_DIR: proj }; for (const kv of (envs || '').split(',').filter(Boolean)) { const [k, v] = kv.split(':='); env[k] = v; } const args = script === '-' ? ['-e', '0'] : script.split(' '); return { label, args, env, t: [], stdin: JSON.stringify({ ...payload, transcript_path: env.ARM_TP !== undefined ? env.ARM_TP : payload.transcript_path }) }; });
for (const a of arms) for (let i = 0; i < 5; i++) spawnSync(process.execPath, a.args, { input: a.stdin, cwd: proj, env: a.env });
for (let i = 0; i < n; i++) for (const a of arms) { const t0 = process.hrtime.bigint(); const r = spawnSync(process.execPath, a.args, { input: a.stdin, cwd: proj, env: a.env, encoding: 'utf8' }); a.t.push(Number(process.hrtime.bigint() - t0) / 1e6); a.last = r.status + ' ' + (r.stdout || '').slice(0, 60) + (r.stderr || '').slice(0, 100); }
const out = {};
for (const a of arms) { a.t.sort((x, y) => x - y); out[a.label] = { n, median_ms: +a.t[Math.floor(n / 2)].toFixed(1), p95_ms: +a.t[Math.floor(n * 0.95)].toFixed(1), min_ms: +a.t[0].toFixed(1) }; console.log(a.label.padEnd(28), JSON.stringify(out[a.label]), '|', a.last.replace(/\s+/g, ' ')); }
if (process.env.OUT) require('fs').writeFileSync(process.env.OUT, JSON.stringify({ date: new Date().toISOString(), command: payload.tool_input.command, transcript: Boolean(payload.transcript_path), results: out }, null, 2));
