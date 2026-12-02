#!/usr/bin/env node
'use strict';
// Optional model judge of the autopilot (effect.js runs it as a child process, killed after its time limit).
// It is the only network call of lsh-rules, made only when "judge" is set in .leashr/rules.json and a key is in the
// environment. Input on stdin: { model, action, timeout }; output: ALLOW or ASK. The key only goes to the Anthropic
// API: the URL is built in, never read from rules.json or the input.
const ENDPOINT = 'https://api.anthropic.com/v1/messages';

const PROMPT = [
  'You judge one action of a coding agent for an autopilot.',
  'Answer ALLOW when its effect stays inside the project: reads, local builds and tests, edits of project files,',
  'deletes that git or a rebuild brings back, local tools. Answer ASK when it may change anything outside the project',
  '(home, system, another repository), send data out, publish, lose data for good, or change .leashr, .mission,',
  '.git or .claude/settings. Answer with one word: ALLOW or ASK.',
].join(' ');

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { model, action, timeout } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 5, system: PROMPT, messages: [{ role: 'user', content: String(action).slice(0, 2000) }] }),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`judge HTTP ${response.status}`);
  const data = await response.json();
  const text = (data.content || []).map((part) => part.text || '').join(' ').toUpperCase();
  process.stdout.write(/\bALLOW\b/.test(text) && !/\bASK\b/.test(text) ? 'ALLOW\n' : 'ASK\n');
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
