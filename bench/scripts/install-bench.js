// Usage: node install-bench.js <scratch-dir> [--init <init.js>] [--label <text>] [--out <name.json>]
// lsh-init: duration, files written, idempotence, dry-run writes nothing, nothing written outside the target.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const sp = path.resolve(process.argv[2]);
const opt = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const init = path.resolve(opt('--init', path.join(__dirname, '..', '..', 'skills/lsh-init/scripts/init.js')));
const empty = path.join(sp, 'empty.json');
const walk = (d, base = d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name), base) : [path.relative(base, path.join(d, e.name))]);
const run = (dir, extra = []) => { const t0 = process.hrtime.bigint(); const r = spawnSync(process.execPath, [init, '--target', dir, '--user-settings', empty, ...extra], { encoding: 'utf8' }); return { ms: Number(process.hrtime.bigint() - t0) / 1e6, code: r.status, out: r.stdout }; };
const out = { code: opt('--label', 'current') };
const bare = []; for (let i = 0; i < 10; i++) { const t0 = process.hrtime.bigint(); spawnSync(process.execPath, ['-e', '0']); bare.push(Number(process.hrtime.bigint() - t0) / 1e6); } bare.sort((a, b) => a - b);
out.node_baseline_ms = { n: 10, median: +bare[5].toFixed(0) };
const times = [];
let dir;
for (let i = 0; i < 10; i++) { dir = path.join(sp, 'inst-' + i); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir); times.push(run(dir).ms); }
times.sort((a, b) => a - b);
out.first_run_ms = { n: 10, median: +times[5].toFixed(0), min: +times[0].toFixed(0), max: +times[9].toFixed(0) };
out.files_written = walk(dir).filter(f => !f.startsWith('.git' + path.sep));
const second = run(dir); out.second_run = { code: second.code, changed_lines: second.out.split('\n').filter(l => /^\s+(write|merge|update)\b/.test(l)).length, unchanged_lines: second.out.split('\n').filter(l => /unchanged|kept/.test(l)).length };
const dry = path.join(sp, 'inst-dry'); fs.rmSync(dry, { recursive: true, force: true }); fs.mkdirSync(dry); const d = run(dry, ['--dry-run']); out.dry_run = { code: d.code, files_after: walk(dry).length };
fs.writeFileSync(path.join(__dirname, '..', 'data', opt('--out', 'install-bench.json')), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
