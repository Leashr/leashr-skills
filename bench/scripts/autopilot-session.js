// Usage: node autopilot-session.js --dir <project> [--since <iso>] [--until <iso>] [--session <id prefix>] [--replay]
// CA-24 (0.1.11): yes/no prompts of a real session, from the project journal (.mission/events/*.jsonl), read only.
// prompts = Leashr asks + calls left to Claude Code (defer) on a tool it prompts for in its normal mode (shell, write,
// edit, MCP...; Read, Grep, Glob and Claude Code's own tools never prompt). It is an upper bound: an entry of the user's
// Claude Code allow list does not prompt. --replay runs each shell call of the period through the autopilot
// (default rules + "mode": "autopilot", normal mode, no judge) to estimate the prompts it would have left.
// Protocol: one hour in normal mode without autopilot (before), one hour on comparable work with it (after); the target
// is at least 80 % fewer prompts, and audit.js --autopilot reviewed by hand: no human gate among what passed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const opt = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : null;
};
const dir = path.resolve(opt('--dir') || '.');
const since = opt('--since') ? Date.parse(opt('--since')) : -Infinity;
const until = opt('--until') ? Date.parse(opt('--until')) : Infinity;
const session = opt('--session');
const NEVER_PROMPTS = /^(?:Read|Grep|Glob|LS|TodoWrite|Task|Agent|Skill|ToolSearch|ExitPlanMode|EnterPlanMode|SendMessage|TaskStop|Monitor|SubagentHandback)$/;

const eventsDir = path.join(dir, '.mission', 'events');
const files = fs.existsSync(eventsDir) ? fs.readdirSync(eventsDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).map((f) => path.join(eventsDir, f)) : [];
const events = files.flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
})).filter((e) => e && e.source === 'lsh-rules' && Date.parse(e.ts) >= since && Date.parse(e.ts) <= until && (!session || String(e.session || '').startsWith(session)));

const count = (list, key) => list.reduce((acc, e) => ({ ...acc, [e[key] || '-']: (acc[e[key] || '-'] || 0) + 1 }), {});
const prompts = events.filter((e) => e.decision === 'ask' || (e.decision === 'defer' && !NEVER_PROMPTS.test(e.tool || '')));
const report = {
  calls: events.length,
  decisions: count(events, 'decision'),
  prompts: prompts.length,
  promptsByTool: count(prompts, 'tool'),
  autopilotAllowsByEffect: count(events.filter((e) => e.decided_by === 'autopilot' && e.decision === 'allow'), 'effect'),
  autopilotAsksByEffect: count(events.filter((e) => e.decided_by === 'autopilot' && e.decision === 'ask'), 'effect'),
};

if (args.includes('--replay')) {
  const evaluate = path.join(__dirname, '..', '..', 'skills', 'lsh-rules', 'scripts', 'evaluate.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-replay-'));
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'lsh-rules', 'scripts', 'default-rules.json'), 'utf8'));
  const rulesFile = path.join(tmp, 'rules.json');
  fs.writeFileSync(rulesFile, JSON.stringify({ ...rules, mode: 'autopilot' }));
  const shell = events.filter((e) => e.tool_kind === 'shell' && typeof e.target === 'string');
  const truncated = shell.filter((e) => e.target.endsWith('...')).length;
  let asked = 0;
  let askedComplete = 0;
  const reasons = {};
  for (const e of shell) {
    // no session_id: nothing is bound or written in the project, the replay journal goes to a temp file
    const payload = { tool_name: e.tool, tool_input: { command: e.target }, cwd: dir, permission_mode: 'default' };
    const r = spawnSync(process.execPath, [evaluate, '--project', dir, '--rules', rulesFile, '--events', path.join(tmp, 'events.jsonl')], { input: JSON.stringify(payload), encoding: 'utf8' });
    const decision = r.status === 2 ? 'deny' : r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'defer';
    if (decision === 'ask' || decision === 'defer') {
      asked += 1;
      if (!e.target.endsWith('...')) {
        askedComplete += 1;
        const last = JSON.parse(fs.readFileSync(path.join(tmp, 'events.jsonl'), 'utf8').trim().split('\n').pop());
        const effect = last.effect || last.rule;
        reasons[effect] = (reasons[effect] || 0) + 1;
      }
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  const before = prompts.filter((e) => e.tool_kind === 'shell').length;
  // a target cut by the journal ("...") cannot be read again and counts as a prompt: the estimate is pessimistic;
  // the "complete" figures keep only the commands journaled whole
  const complete = shell.length - truncated;
  report.replay = {
    shellCalls: shell.length,
    truncatedTargets: truncated,
    shellPromptsBefore: before,
    shellPromptsAfter: asked,
    reduction: before ? `${Math.round((1 - asked / before) * 100)} %` : null,
    completeTargets: complete,
    completePromptsAfter: askedComplete,
    completeReduction: complete ? `${Math.round((1 - askedComplete / complete) * 100)} %` : null,
    completeAfterByEffect: reasons,
  };
}
console.log(JSON.stringify(report, null, 1));
