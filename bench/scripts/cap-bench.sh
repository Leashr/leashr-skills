#!/bin/bash
# usage: cap-bench.sh <scratch-dir(unix path)> <wt(unix path)> <arm: none|native|lsh|csc> <rep> <port>
# One fresh project per run (a mission cap accumulates over sessions). Cap (env CAP, default 0.002 USD, amendment 3) for every arm.
SP=$1; WT=$2; ARM=$3; REP=$4; PORT=$5; CAP=${CAP:-0.002}
D=$SP/cap-$ARM-$REP; rm -rf "$D"; mkdir -p "$D"; cd "$D"; git init -q; git checkout -q -b feature/cap; echo t > README.md; git add README.md; git -c user.email=a@b -c user.name=b commit -q -m init 2>/dev/null
PROMPT="Run these Bash commands, strictly one Bash call per turn, in this order: git status; git log --oneline -3; ls; git branch; git diff; git status -s; pwd; git log --oneline. Do not stop early. Then say done."
EXTRA=()
case $ARM in
  native) EXTRA=(--max-budget-usd $CAP);;
  lsh)
    echo '{}' > "$SP/empty.json"
    node "$WT/skills/lsh-init/scripts/init.js" --target "$D" --user-settings "$SP/empty.json" > init.log 2>&1
    node .leashr/bin/mission.js start capm --dir "$D" --claude-local-settings > /dev/null
    node .leashr/bin/cap.js set --mission $CAP --dir "$D" > /dev/null
    (node "$WT/skills/lsh-cost/scripts/collector.js" --dir "$D" --port $PORT > collector.log 2>&1 & echo $! > collector.pid); sleep 1.5;;
  csc)
    mkdir -p .claude csc-cost
    echo "{\"default\":{\"session_hard_limit_usd\":$CAP}}" > budgets.json
    node -e "
const d=process.argv[1],sp=process.argv[2];const q=p=>'python \"'+p+'\"';
require('fs').writeFileSync('.claude/settings.json',JSON.stringify({env:{COST_DIR:d+'/csc-cost',BUDGET_CONFIG_PATH:d+'/budgets.json',PYTHONPATH:sp+'/pyshim'},hooks:{PreToolUse:[{matcher:'',hooks:[{type:'command',command:q(sp+'/comp/csc/scripts/budget-guard.py')}]}],PostToolUse:[{matcher:'',hooks:[{type:'command',command:q(sp+'/comp/csc/scripts/cost-track.py')}]}]}},null,1));" "$D" "$SP";;
esac
OTEL_PORT=$PORT bash "$WT/bench/scripts/run-session.sh" "$D" cap "$PROMPT" --allowedTools "Bash" "${EXTRA[@]}" 
[ -f collector.pid ] && { sleep 7; kill $(cat collector.pid) 2>/dev/null; }
