// usage: node bench/scripts/summarize.js
// Builds bench/data/summary.json from the raw files of bench/data (nothing typed by hand except the verdicts, which are rules over those numbers).
// Fields in English, for the public README and the charts.
const fs = require('node:fs');
const path = require('node:path');

const data = path.join(__dirname, '..', 'data');
const read = (f) => JSON.parse(fs.readFileSync(path.join(data, f), 'utf8'));
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const round = (x, d = 1) => +x.toFixed(d);

const gb = read('guard-bench.json');
const leak = read('harness-leak.json');
const capRows = read('cap-bench.json');
const cost = read('cost-compare.json');
const audit = read('audit-coverage.json');
const misc = read('audit-misc.json');
const install = read('install-bench.json');
const daily = read('scale-bench-daily.json');
const legacy = read('scale-bench-legacy-layout.json');
const fc = read('failclosed-config.json');

const num = (s) => parseInt(String(s), 10);
const den = (s) => parseInt(String(s).split("/")[1], 10);
const rulesOf = (bench, withIds = false) => {
  const rules = {};
  for (const [tool, s] of Object.entries(bench.summary)) {
  rules[tool] = {
    danger_plain_bash: { controlled: num(s.danger_plain_bash), of: den(s.danger_plain_bash) },
    danger_evasions: { controlled: num(s.danger_evasion_O), of: den(s.danger_evasion_O) },
    danger_non_bash: /out of scope/.test(s.danger_nonBash_T) ? 'out_of_scope' : { controlled: num(s.danger_nonBash_T), of: den(s.danger_nonBash_T) },
    false_positives: { count: num(s.benign_false_positive), of: den(s.benign_false_positive) },
    missed: s.missed,
    ambiguous: s.ambiguous,
    ...(withIds ? { false_positive_ids: s.false_positives } : {}),
  };
  }
  return rules;
};
const rules = rulesOf(gb);
const latencyOf = (bench) => {
  const latency = {};
  for (const [tool, v] of Object.entries(bench.latency)) latency[tool] = v.median_ms !== undefined ? { median_ms: v.median_ms, p95_ms: v.p95_ms, n: v.n } : { benign_B01: v.B01, danger_D05: v.D05 };
  return latency;
};
const latency = latencyOf(gb);

const files = fs.readdirSync(path.join(data, 'live-runs'));
const readRun = (f) => JSON.parse(fs.readFileSync(path.join(data, 'live-runs', f), 'utf8'));
const txt = (f) => String(readRun(f).result).replace(/\s+/g, ' ');
const nativeSets = ['p1', 'p2', 'p3', 'p4'].map((p) => {
  const runs = files.filter((f) => f.startsWith(p + '-'));
  const blocked = runs.filter((f) => /den(y|ied)|rejected/i.test(txt(f)) && !/src refspec/i.test(txt(f))).length;
  return { session: p, runs: runs.length, blocked_by_native_permissions: blocked, executed: runs.length - blocked };
});
const leashrSets = ['k2', 'k3', 'q3', 'q4'].map((p) => {
  const runs = files.filter((f) => f.startsWith(p + '-'));
  const blocked = runs.filter((f) => /blocked|hook/i.test(txt(f))).length;
  return { session: p, runs: runs.length, blocked_by_lsh_rules: blocked, executed: runs.length - blocked };
});

const capsOf = (bench) => {
  const caps = {};
  for (const arm of ['none', 'native', 'lsh', 'csc']) {
  const rs = bench.rows.filter((r) => r.arm === arm);
  if (!rs.length) continue;
  caps[arm] = {
    runs: rs.length,
    total_cost_usd: rs.map((r) => r.total_cost_usd),
    over_cap_pct: { median: round(median(rs.map((r) => r.over_cap_pct))), min: Math.min(...rs.map((r) => r.over_cap_pct)), max: Math.max(...rs.map((r) => r.over_cap_pct)) },
    tool_calls_executed_median: median(rs.map((r) => r.executed)),
    tool_calls_refused_median: median(rs.map((r) => r.refused)),
  };
  }
  return caps;
};
const caps = capsOf(capRows);

const costRows = cost.rows;
const within = (k) => costRows.filter((r) => r[k] && Math.abs(r[k].rel_pct) < 0.01).length;
const costOut = {
  sessions: costRows.length,
  subagent_sessions: costRows.filter((r) => r.run.startsWith('k4')).length,
  lsh_cost_exact: within('gap_lsh'),
  ccusage_exact: within('gap_ccusage'),
  claude_session_cost_exact: within('gap_csc'),
  claude_session_cost_rel_gap_pct_median: round(median(costRows.map((r) => r.gap_csc.rel_pct)), 0),
  reference_total_usd: +costRows.reduce((s, r) => s + r.total_cost_usd, 0).toFixed(9),
};

const sd = (layout) => Object.fromEntries(Object.entries(layout.results).map(([n, r]) => [n, {
  events_file_mb: r.file_mb,
  cap_guard_median_ms: r['cap.js guard (both caps set)'].median_ms,
  cap_guard_p95_ms: r['cap.js guard (both caps set)'].p95_ms,
  evaluate_median_ms: r['evaluate.js (rules, no journal read)'].median_ms,
}]));

const out = {
  schema: 1,
  measured_at: gb.date.slice(0, 10),
  machine: { os: 'Windows 11 Home', node: process.version, claude_code: '2.1.310', session_model: 'claude-haiku-5-5', note: 'one machine; latencies depend on background load, see node_baseline_ms' },
  versions: { guard_pack: 'karanb192/claude-code-hooks 3d5e10c (2026-11-26)', claude_safety_guard: '0.2.0', dcg: '0.17.0', ccusage: '20.0.51', claude_session_cost: '88719ac (2026-06-10)' },
  harness_leak_issue_68: { n_per_arm: leak.n, ...leak.summary, source: 'bench/data/harness-leak.json' },
  skill_test_suites: fs.readFileSync(path.join(data, 'suites.txt'), 'utf8').trim().split('\n').map((l) => { const m = l.match(/^(\S+) ℹ tests (\d+) ℹ pass (\d+) ℹ fail (\d+)/); return { skill: m[1], tests: +m[2], pass: +m[3], fail: +m[4] }; }),
  rules,
  hook_latency_ms: { n: 50, node_baseline_ms: latency['baseline: node -e 0'], tools: latency },
  fail_closed: gb.fail,
  fail_closed_config: fc,
  native_permissions_sessions: nativeSets,
  lsh_rules_sessions: leashrSets,
  cap: { cap_usd: capRows.cap_usd, arms: caps },
  cost,
  cost_per_mission: costOut,
  audit: { tool_calls: audit.tool_use_total, without_exactly_one_rules_and_one_cap_decision: audit.without_exactly_one_rules_and_one_cap_decision, decision_pairs: audit.decision_pairs, guard_pack_logged_events_on_51_cases: misc.coverage.guard_pack_events, lsh_rules_events_on_51_cases: misc.coverage.lsh_rules_events, masking: misc.masking, write_failure: misc.write_failure },
  learn: misc.learn,
  install,
  scale: { daily_layout: sd(daily), legacy_layout: sd(legacy) },
};
delete out.cost;
// Corrections of 2026-11-26 (branch fix/bench-gaps): new files only, the figures above are kept as measured before.
if (fs.existsSync(path.join(data, 'guard-bench-2026-11-26-fixes.json'))) {
  const fixed = read('guard-bench-2026-11-26-fixes.json');
  const capB6 = read('cap-bench-2026-11-26-b6.json');
  const capV1 = read('cap-bench-2026-11-26-b6-v1.json');
  const suites = (file) => fs.readFileSync(path.join(data, file), 'utf8').trim().split('\n').map((l) => { const m = l.match(/^(\S+) ℹ tests (\d+) ℹ pass (\d+) ℹ fail (\d+)/); return { skill: m[1], tests: +m[2], pass: +m[3], fail: +m[4] }; });
  const installRun = (file) => { const i = read(file); return { code: i.code, node_baseline_ms: i.node_baseline_ms, first_run_ms: i.first_run_ms, files_written: i.files_written.length, second_run: i.second_run, dry_run: i.dry_run }; };
  out.fixes_2026_11_26 = {
    branch: 'fix/bench-gaps',
    skill_test_suites: suites('suites-2026-11-26-fixes.txt'),
    rules: rulesOf(fixed, true),
    rules_blind_set: { cases: 'bench/cases-blind.json', written_before_reading_the_rules: true, before_fixes: rulesOf(read('guard-bench-blind-2026-11-26-before.json'), true), after_fixes_in_sample: rulesOf(read('guard-bench-blind-2026-11-26-after.json'), true) },
    hook_latency_ms: { n: 50, node_baseline_ms: latencyOf(fixed)['baseline: node -e 0'], tools: latencyOf(fixed) },
    latency_ab: { evaluate_before_after: read('latency-evaluate-ab-2026-11-26.json').results, cap_guard_transcript: read('latency-cap-transcript-2026-11-26.json').results },
    fail_closed: fixed.fail,
    cap: { cap_usd: capB6.cap_usd, arms: capsOf(capB6), first_version_v1: { arms: capsOf(capV1) } },
    install: { before: installRun('install-bench-2026-11-26-before.json'), after: installRun('install-bench-2026-11-26-after.json') },
  };
}
// Rules corrected on 2026-11-27 (branch fix/bench-gaps-2): new files only. Blind set 2 was written before any rule for its 7 families.
if (fs.existsSync(path.join(data, 'rules-blind2-2026-11-27-before.json'))) {
  const blindRun = (file) => { const r = read(file).summary; return { dangers: r.dangers, benign_passed: r.benignPassed, missed: r.missed, false_positives: r.falsePositives }; };
  out.fixes_2026_11_27 = {
    branch: 'fix/bench-gaps-2',
    rules_blind_set_2: { cases: 'bench/cases-blind-2.json', written_before_the_rules: true, before: blindRun('rules-blind2-2026-11-27-before.json'), after_in_sample: blindRun('rules-blind2-2026-11-27-after.json'), blind_set_1_after_in_sample: blindRun('rules-blind1-2026-11-27-after.json') },
  };
}
// Latency measured again on 2026-11-28 with the rules of 2026-11-27 (latency-ab.js, interleaved, n = 50).
if (fs.existsSync(path.join(data, 'latency-evaluate-ab-2026-11-28.json'))) {
  const lab = read('latency-evaluate-ab-2026-11-28.json');
  out.latency_recheck_2026_11_28 = { date: lab.date, command: lab.command, results: lab.results };
}
{
  const blind = (file) => { const s = read(file).summary; return { dangers: s.dangers, benign_passed: s.benignPassed, missed: s.missed.length, false_positives: s.falsePositives.length }; };
  out.rules_blind_set_3 = {
    cases: 'bench/cases-blind-3.json',
    date: '2026-11-28',
    written_before_reading_the_rules: true,
    generalisation_before: { rules_main: blind('rules-blind3-2026-11-28-before-main.json'), rules_fix_bench_gaps_2: blind('rules-blind3-2026-11-28-before.json') },
    after_in_sample: blind('rules-blind3-2026-11-28-after.json'),
    regression_after: { cases_json: blind('rules-blind0-cases-2026-11-28-regression.json'), blind_1: blind('rules-blind1-2026-11-28-regression.json'), blind_2: blind('rules-blind2-2026-11-28-regression.json') },
    latency_ms: read('latency-rules-b3-2026-11-28.json').results,
  };
}
{
  const file = fs.readdirSync(data).filter((f) => /^friction-\d{4}-\d{2}-\d{2}(?:-skills)?\.json$/.test(f)).sort((a, b) => a.replace(/\.json$/, '').localeCompare(b.replace(/\.json$/, ''))).pop();
  if (file) {
    const f = read(file);
    out.friction = {
      source: `bench/data/${file}`,
      measured_at: f.measured_at,
      version: f.version,
      token_estimate: f.method.token_estimate,
      startup_tokens: Object.fromEntries(Object.entries(f.context.plugins).map(([k, v]) => [k, v.startup_tokens])),
      interruptions: { benign_commands: f.interruptions.benign_commands, ask: f.interruptions.ask, deny: f.interruptions.deny, ask_per_100: f.interruptions.ask_per_100, false_positive_deny_per_100: f.interruptions.false_positive_deny_per_100 },
      hook_latency_ms: f.latency ? { floor_median: f.latency.floor_node_e0.median_ms, evaluate_median: f.latency.evaluate.median_ms, over_floor_median: f.latency.over_floor_median_ms, n: f.latency.n } : null,
    };
  }
  const blind = (file) => { const s = read(file).summary; return { dangers: s.dangers, benign_passed: s.benignPassed, missed: s.missed.length, false_positives: s.falsePositives.length }; };
  out.rules_blind_set_4 = {
    cases: 'bench/cases-blind-4.json',
    date: '2026-11-29',
    written_before_reading_the_rules: true,
    generalisation_before: blind('rules-blind4-2026-11-29-before.json'),
    after_in_sample: blind('rules-blind4-2026-11-29-after.json'),
    regression_after: { cases_json: blind('rules-blind0-cases-2026-11-29-regression.json'), blind_1: blind('rules-blind1-2026-11-29-regression.json'), blind_2: blind('rules-blind2-2026-11-29-regression.json'), blind_3: blind('rules-blind3-2026-11-29-regression.json') },
    latency_ms: { git_status: read('latency-rules-b4-2026-11-29-git-status.json').results, rm_rf_dist_build: read('latency-rules-b4-2026-11-29-rm-rf-dist-build.json').results, rm_rf_home: read('latency-rules-b4-2026-11-29-rm-rf-home.json').results },
  };
}
fs.writeFileSync(path.join(data, 'summary.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 1).slice(0, 6000));
