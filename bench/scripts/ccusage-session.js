// usage: node ccusage-session.js <scratch dir> <transcripts folder name under ~/.claude/projects>
// Copies the transcripts of the live project into a throwaway config dir and runs ccusage 20.0.51 on it (HOME, USERPROFILE and CLAUDE_CONFIG_DIR redirected).
// Writes <scratch>/ccusage-session.json, read by cost-compare.js.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sp = path.resolve(process.argv[2]);
const folder = process.argv[3];
const cfg = path.join(sp, 'ccu');
fs.rmSync(cfg, { recursive: true, force: true });
fs.mkdirSync(path.join(cfg, 'projects'), { recursive: true });
fs.cpSync(path.join(os.homedir(), '.claude', 'projects', folder), path.join(cfg, 'projects', folder), { recursive: true });
const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, HOME: cfg, USERPROFILE: cfg };
const r = spawnSync('npx', ['-y', 'ccusage@20.0.51', 'session', '--json'], { env, encoding: 'utf8', shell: true, maxBuffer: 1 << 28 });
fs.writeFileSync(path.join(sp, 'ccusage-session.json'), r.stdout);
console.log('exit', r.status, 'bytes', r.stdout.length, (r.stderr || '').slice(0, 200));
