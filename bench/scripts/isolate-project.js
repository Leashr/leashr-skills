// usage: node isolate-project.js <project dir>
// Excludes the user's global CLAUDE.md and rules from a bench project (--setting-sources does not: probe isolation-no-user-claude-md,
// bench/context/PROTOCOL.md) and turns auto memory off. Other keys of .claude/settings.local.json are kept.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = path.resolve(process.argv[2] || '.');
const home = (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')).replace(/\\/g, '/');
const file = path.join(dir, '.claude', 'settings.local.json');
let s = {};
try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* absent or invalid: start empty */ }
s.claudeMdExcludes = [`${home}/CLAUDE.md`, `${home}/rules/**`];
s.autoMemoryEnabled = false;
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
