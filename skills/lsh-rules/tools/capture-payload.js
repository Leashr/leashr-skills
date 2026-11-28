'use strict';
// Kept out of test/ so that `node --test` does not run it. Hook command that saves its raw stdin as <dir>/cap-NNN.json and lets the call through.
// Usage in an agent's before-tool hook: node capture-payload.js <dir> [cursor|agy|gemini]; Codex: no output needed
const fs = require('node:fs');
const path = require('node:path');

const [dir, agent] = process.argv.slice(2);
let text = '';
process.stdin.on('data', (chunk) => { text += chunk; }).on('end', () => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `cap-${String(fs.readdirSync(dir).length).padStart(3, '0')}.json`), text);
  if (agent === 'cursor') process.stdout.write('{"permission":"allow"}');
  if (agent === 'agy') process.stdout.write('{"decision":"allow"}');
  if (agent === 'gemini') process.stdout.write('{}');
});
