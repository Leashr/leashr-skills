// Usage: node cap-transcript-fixture.js <lsh cap run dir> <destination dir>
// Copies the project of a real lsh cap run (cap-bench.sh, arm lsh), writes a fresh collector heartbeat, and builds
// <destination>/transcript.jsonl: 1 MB of earlier tool output, then the real transcript of that run, so the 512 KB tail
// read by cap.js guard is the worst case. Used for data/latency-cap-transcript-2026-11-26.json (latency-ab.js).
const fs = require('fs'), path = require('path');
const [src, dst] = process.argv.slice(2).map((p) => path.resolve(p));
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });
const sid = require(path.join(src, 'runs', 'cap.json')).session_id;
fs.writeFileSync(path.join(dst, '.leashr', 'state', 'collector.json'), JSON.stringify({ pid: 1, updated_at: Date.now() + 1e9 }));
const projects = path.join(process.env.USERPROFILE || process.env.HOME, '.claude', 'projects');
const dir = fs.readdirSync(projects).find((d) => fs.existsSync(path.join(projects, d, `${sid}.jsonl`)));
const real = fs.readFileSync(path.join(projects, dir, `${sid}.jsonl`), 'utf8');
const filler = [];
for (let i = 0; i < 256; i++) filler.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(4000) }] } }));
fs.writeFileSync(path.join(dst, 'transcript.jsonl'), filler.join('\n') + '\n' + real);
console.log(sid, fs.statSync(path.join(dst, 'transcript.jsonl')).size);
