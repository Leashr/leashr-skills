// Probe for data/stop-continue-false-2026-11-26.json: does Claude Code stop on a PreToolUse continue:false?
// Copy into a throwaway project, register it as its PreToolUse hook on Bash ("node <dir>/stop-continue-probe.js" in
// .claude/settings.json), then run-session.sh with a prompt of three Bash calls. It counts its calls in calls.txt next to
// itself; from the second one it answers continue:false with a deny.
const fs = require('fs');
const f = __dirname + '/calls.txt';
let input = '';
process.stdin.on('data', (c) => (input += c)).on('end', () => {
  const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;
  fs.writeFileSync(f, String(n));
  const cmd = JSON.parse(input).tool_input.command;
  fs.appendFileSync(__dirname + '/seen.txt', `${n} ${cmd}\n`);
  if (n >= 2) {
    process.stdout.write(JSON.stringify({ continue: false, stopReason: 'STOPTEST cap reached', hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'STOPTEST denied' } }) + '\n');
  }
});
