#!/usr/bin/env node
'use strict';
// The PreToolUse hook lsh-init installs: the rules (evaluate.js) and the spending cap (cap.js guard) judged in one Node
// process, so a tool call starts one process instead of two (#243). Each part writes its own journal event and keeps its
// own fail-closed answers. The answers are combined as Claude Code combines two hooks: a refusal wins; a cap stop
// (continue: false) wins over a rule refusal; a cap warning is added to the rules answer.
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const STDIN_TIMEOUT_MS = 3000;

// Installed, the three scripts sit together in .leashr/bin; in the skills tree, each in its own skill.
const near = (name, skill) => (fs.existsSync(path.join(__dirname, name)) ? path.join(__dirname, name) : path.join(__dirname, '..', '..', skill, 'scripts', name));

function readStdin(stream, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve({ timedOut: true, text: '' }), timeoutMs);
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, text: Buffer.concat(chunks).toString('utf8') });
    });
    stream.on('error', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, text: '' });
    });
  });
}

const refuse = (reason) => ({ code: 2, stdout: '', stderr: `Leashr blocked this tool call: ${reason}\n` });

async function rulesPart(rules, text, env, cwd) {
  const judged = await rules.evaluateHook({ argv: [], stdin: Readable.from([Buffer.from(text)]), env, cwd });
  return { deny: judged.result.decision === 'deny', rendered: rules.render(judged) };
}

async function capPart(cap, text, env, cwd, started) {
  let payload = null;
  let format = 'claude';
  try {
    ({ payload, format } = cap.adaptInput(JSON.parse(text)));
  } catch {
    payload = null;
  }
  let result;
  try {
    result = await cap.hookDecision({ hook: 'PreToolUse', options: cap.parseArgs(['guard']), input: { timedOut: false, text }, payload, env, cwd, started });
  } catch (error) {
    result = { decision: 'deny', rule: 'crash', reason: `Leashr cap hook crashed, failing closed: ${error.message}` };
  }
  return { deny: result.decision === 'deny', stop: Boolean(result.stop), warned: result.type === 'cap.warned', rendered: cap.renderHook(result, 'PreToolUse', format) };
}

function combine(rules, cap) {
  if (cap.stop) return cap.rendered;
  if (rules.deny) return rules.rendered;
  if (cap.deny) return cap.rendered;
  if (!cap.warned || !cap.rendered.stdout) return rules.rendered;
  if (!rules.rendered.stdout) return cap.rendered;
  const output = JSON.parse(rules.rendered.stdout);
  output.systemMessage = JSON.parse(cap.rendered.stdout).systemMessage;
  return { ...rules.rendered, stdout: `${JSON.stringify(output)}\n` };
}

async function preToolUse({ stdin, env, cwd }) {
  const started = process.hrtime.bigint();
  const input = await readStdin(stdin, STDIN_TIMEOUT_MS);
  if (input.timedOut) return refuse(`no hook input received within ${STDIN_TIMEOUT_MS} ms, failing closed.`);
  let rules;
  let cap;
  try {
    rules = require(near('evaluate.js', 'lsh-rules'));
    cap = require(near('cap.js', 'lsh-cap'));
  } catch (error) {
    return refuse(`Leashr runtime incomplete, failing closed: ${error.message.split('\n')[0]}`);
  }
  const [rulesAnswer, capAnswer] = await Promise.all([rulesPart(rules, input.text, env, cwd), capPart(cap, input.text, env, cwd, started)]);
  return combine(rulesAnswer, capAnswer);
}

async function main() {
  let rendered;
  try {
    rendered = await preToolUse({ stdin: process.stdin, env: process.env, cwd: process.cwd() });
  } catch (error) {
    rendered = refuse(`Leashr hook crashed, failing closed: ${error.message}`);
  }
  if (rendered.stdout) process.stdout.write(rendered.stdout);
  if (rendered.stderr) process.stderr.write(rendered.stderr);
  process.exitCode = rendered.code;
  process.stdin.destroy();
}

if (require.main === module) main();

module.exports = { preToolUse, combine };
