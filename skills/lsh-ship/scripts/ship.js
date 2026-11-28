#!/usr/bin/env node
'use strict';
// State machine of the delivery chain, on disk so that an interrupted run resumes where it stopped.
//   node ship.js init <slug> [--prd specs/<slug>.md] [--source "#12"] [--base main] [--branch <name>] [--author-model <id>]
//   node ship.js next|status <slug> [--json]
//   node ship.js scoped <slug>                      scoping -> awaiting-approval (PRD lints --strict)
//   node ship.js approve <slug> --by <name>         GATE 1, after the user's explicit approval: PRD approved, sha recorded
//   node ship.js phase-result <slug> <P> --proof <proof.json>
//   node ship.js review-result <slug> --review <review.json>
//   node ship.js fix-result <slug> --proof <proof.json>
//   node ship.js pr-opened <slug> (--url <url> | --local)
//   node ship.js merged <slug>                     after the user merged (GATE 2)
//   node ship.js block <slug> --reason <text> | unblock <slug>
// State: <project>/.ship/<slug>/state.json, written atomically. Every transition appends a ship.stage event to the journal.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const events = require('./events.js');

const PRD_SCRIPT = path.join(__dirname, '..', '..', 'lsh-prd', 'scripts', 'prd.js');
const STAGES = ['scoping', 'awaiting-approval', 'building', 'reviewing', 'fixing', 'pr', 'awaiting-merge', 'done', 'blocked'];
const MAX_PHASE_ATTEMPTS = 5;
const MAX_REVIEW_ROUNDS = 3;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEYS = ['version', 'slug', 'prd', 'source', 'base', 'branch', 'author_model', 'stage', 'phase', 'phases', 'attempts', 'review_round', 'review_verdict', 'prd_sha256', 'approved_by', 'pr', 'blocked_reason', 'blocked_from', 'history', 'created_at', 'updated_at'];

const fail = (message, code = 1) => Object.assign(new Error(message), { code });

function prdModule() {
  if (!fs.existsSync(PRD_SCRIPT)) throw fail('lsh-ship needs the lsh-prd skill next to it (same plugin)', 2);
  return require(PRD_SCRIPT);
}

const stateFile = (cwd, slug) => path.join(cwd, '.ship', slug, 'state.json');

function load(cwd, slug) {
  if (!SLUG.test(slug || '')) throw fail(`slug "${slug}" must match ${SLUG}`, 2);
  const file = stateFile(cwd, slug);
  if (!fs.existsSync(file)) throw fail(`no run for ${slug}: start with ship.js init ${slug}`, 2);
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail(`${file} is not valid JSON: fix or remove it by hand`, 2); }
  const unknown = Object.keys(state).filter((k) => !KEYS.includes(k));
  if (state.version !== 1 || unknown.length || !STAGES.includes(state.stage)) throw fail(`${file} is not a version 1 state (${unknown.length ? `unknown keys ${unknown.join(', ')}` : `stage ${state.stage}`}): fix it by hand`, 2);
  return state;
}

function save(cwd, state) {
  const file = stateFile(cwd, state.slug);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  state.updated_at = new Date().toISOString();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function move(cwd, state, stage, extra = {}) {
  const from = state.stage;
  Object.assign(state, extra, { stage });
  state.history.push({ stage, phase: state.phase, at: new Date().toISOString() });
  save(cwd, state);
  try {
    events.appendEvent(events.eventsFile(cwd), { mission: events.resolveMission(cwd, process.env).mission, slug: state.slug, type: 'ship.stage', source: 'lsh-ship', from, stage, phase: state.phase, review_round: state.review_round, reason: state.stage === 'blocked' ? state.blocked_reason : undefined });
  } catch { /* the journal is optional: the state file is the source of truth */ }
  return state;
}

function readPrd(cwd, state) {
  const file = path.resolve(cwd, state.prd);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const prd = prdModule();
  return { text, file, sha: prd.sha256(text), linted: prd.lint(text) };
}

// An approved PRD edited afterwards sends the run back to gate 1.
function checkDrift(cwd, state) {
  if (!state.prd_sha256 || ['awaiting-approval', 'scoping', 'done'].includes(state.stage)) return null;
  const prd = readPrd(cwd, state);
  if (prd && prd.sha === state.prd_sha256) return null;
  move(cwd, state, 'awaiting-approval', { prd_sha256: null, approved_by: null, blocked_reason: null, blocked_from: null });
  return 'the PRD changed after approval: back to gate 1';
}

function requireStage(state, ...stages) {
  if (!stages.includes(state.stage)) throw fail(`${state.slug} is at stage ${state.stage}, not ${stages.join(' or ')}`);
}

function readJson(cwd, file, what) {
  if (!file) throw fail(`--${what} <file> is required`, 2);
  try { return JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8')); } catch (e) { throw fail(`cannot read ${what} ${file}: ${e.message}`, 2); }
}

const phaseInfo = (prd, id) => (prd ? prd.linted.prd.phases.find((p) => p.id === id) : null);

function init(cwd, slug, { prd = null, source = null, base = 'main', branch = null, authorModel = null } = {}) {
  if (!SLUG.test(slug || '')) throw fail(`slug "${slug}" must match ${SLUG}`, 2);
  if (fs.existsSync(stateFile(cwd, slug))) throw fail(`a run for ${slug} already exists: ship.js next ${slug}`);
  const now = new Date().toISOString();
  const state = {
    version: 1, slug, prd: (prd || `specs/${slug}.md`).replace(/\\/g, '/'), source: source || 'request', base, branch: branch || `feat/${slug}`,
    author_model: authorModel, stage: 'scoping', phase: null, phases: [], attempts: {}, review_round: 0, review_verdict: null,
    prd_sha256: null, approved_by: null, pr: null, blocked_reason: null, blocked_from: null, history: [{ stage: 'scoping', phase: null, at: now }], created_at: now, updated_at: now,
  };
  save(cwd, state);
  return state;
}

function scoped(cwd, state) {
  requireStage(state, 'scoping');
  const prd = readPrd(cwd, state);
  if (!prd) throw fail(`${state.prd} does not exist yet`);
  const problems = [...prd.linted.errors, ...prd.linted.warnings.filter((w) => /open question/.test(w))];
  if (problems.length) throw fail(`the PRD is not ready for the gate:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  return move(cwd, state, 'awaiting-approval');
}

function approve(cwd, state, by) {
  requireStage(state, 'awaiting-approval');
  if (!by) throw fail('--by <who approved> is required: approval comes from the user, in the conversation', 2);
  const file = path.resolve(cwd, state.prd);
  const r = prdModule().approve(file);
  if (!r.ok) throw fail(`not approved:\n${r.errors.map((e) => `  - ${e}`).join('\n')}`);
  const prd = readPrd(cwd, state);
  const phases = prd.linted.prd.phases.map((p) => p.id);
  // Re-approval after an edit keeps the phase reached when it still exists.
  const phase = phases.includes(state.phase) ? state.phase : phases[0];
  return move(cwd, state, 'building', { prd_sha256: r.sha256, approved_by: String(by).slice(0, 60), phases, phase, attempts: {} });
}

// Outcome of a proof for the current scope: pass (nothing failing or denied), else fail.
function proofOutcome(state, proof, scope) {
  if (proof.prd_sha256 !== state.prd_sha256) throw fail('the proof was run on another version of the PRD than the approved one');
  if (scope && proof.scope !== scope) throw fail(`the proof covers ${proof.scope}, not ${scope}`);
  return proof.summary.fail || proof.summary.denied ? 'fail' : 'pass';
}

function phaseResult(cwd, state, phase, proof) {
  requireStage(state, 'building');
  if (phase !== state.phase) throw fail(`the current phase is ${state.phase}, not ${phase}`);
  const outcome = proofOutcome(state, proof, phase);
  if (outcome === 'fail') {
    const attempts = (state.attempts[phase] || 0) + 1;
    state.attempts = { ...state.attempts, [phase]: attempts };
    if (attempts >= MAX_PHASE_ATTEMPTS) return move(cwd, state, 'blocked', { blocked_reason: `${phase} still fails after ${attempts} attempts`, blocked_from: 'building' });
    save(cwd, state);
    return state;
  }
  const next = state.phases[state.phases.indexOf(phase) + 1];
  if (next) return move(cwd, state, 'building', { phase: next });
  return move(cwd, state, 'reviewing', { phase: null });
}

function reviewResult(cwd, state, review) {
  requireStage(state, 'reviewing');
  if (!['merge', 'human-review', 'fix'].includes(review.verdict)) throw fail('the review file has no final verdict: run lsh-review verdict first', 2);
  if (review.prd_sha256 && review.prd_sha256 !== state.prd_sha256) throw fail('the review was made against another version of the PRD');
  const round = state.review_round + 1;
  if (review.verdict === 'fix' && round < MAX_REVIEW_ROUNDS) return move(cwd, state, 'fixing', { review_round: round, review_verdict: 'fix' });
  const verdict = review.verdict === 'fix' ? 'human-review' : review.verdict;
  return move(cwd, state, 'pr', { review_round: round, review_verdict: verdict });
}

function fixResult(cwd, state, proof) {
  requireStage(state, 'fixing');
  const outcome = proofOutcome(state, proof, 'all');
  if (outcome === 'fail') {
    const attempts = (state.attempts.fix || 0) + 1;
    state.attempts = { ...state.attempts, fix: attempts };
    if (attempts >= MAX_PHASE_ATTEMPTS) return move(cwd, state, 'blocked', { blocked_reason: `fixes still fail the proof after ${attempts} attempts`, blocked_from: 'fixing' });
    save(cwd, state);
    return state;
  }
  return move(cwd, state, 'reviewing');
}

// Commands are printed with absolute script paths so that any model can paste them as they are.
const script = (skill, file) => `node "${path.join(__dirname, '..', '..', skill, 'scripts', file).replace(/\\/g, '/')}"`;
const TIER_FAMILY = { fast: 'haiku', standard: 'sonnet', expert: 'opus' };
const REVIEWER_FOR = { haiku: 'sonnet', sonnet: 'opus', opus: 'sonnet' };

// Who wrote code: the model of each phase tier, plus the orchestrator when it was declared with --author-model.
function authorFamilies(state, prd) {
  const fams = new Set((prd ? prd.linted.prd.phases : []).map((p) => TIER_FAMILY[p.tier || 'standard'] || p.tier));
  if (state.author_model) fams.add(state.author_model);
  return [...fams];
}

function reviewerFamily(authors) {
  const families = authors.map((a) => (/(haiku|sonnet|opus)/i.exec(a) || [])[1]).filter(Boolean).map((f) => f.toLowerCase());
  return ['opus', 'sonnet', 'haiku'].find((f) => !families.includes(f)) || null;
}

function hasRemote(cwd) {
  const r = spawnSync('git', ['remote'], { cwd, encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim().length > 0;
}

function nextStep(state, prd, cwd = process.cwd()) {
  const s = state.slug;
  const dir = `.ship/${s}`;
  const SHIP = script('lsh-ship', 'ship.js');
  const PRD = script('lsh-prd', 'prd.js');
  const PROVE = script('lsh-prove', 'prove.js');
  const REVIEW = script('lsh-review', 'review.js');
  const PR = script('lsh-pr', 'pr.js');
  switch (state.stage) {
    case 'scoping': return `Write ${state.prd} with lsh-prd (source: ${state.source}; skeleton: ${PRD} template ${s}); decide what you can and list each decision as an open question with its default. Then: ${PRD} lint ${state.prd} --strict (fix until exit 0), and ${SHIP} scoped ${s}`;
    case 'awaiting-approval': return `GATE 1. Show the user the goal, each CA with its Verify command, the phases and the open questions of ${state.prd}, then STOP. Only after the user explicitly approves: ${SHIP} approve ${s} --by <user>`;
    case 'building': {
      const info = phaseInfo(prd, state.phase) || {};
      const cas = (info.criteria || []).join(', ');
      const attempt = (state.attempts[state.phase] || 0) + 1;
      const first = state.phase === state.phases[0] && attempt === 1 ? `First, if ${state.prd} is not committed yet: commit it alone ("PRD: ${s} (approved)"). ` : '';
      return `${first}Build ${state.phase} "${info.label || ''}" (${cas}) at tier ${info.tier || 'standard'}, attempt ${attempt}/${MAX_PHASE_ATTEMPTS}, on branch ${state.branch}. Write the tests of its CA first, then the code; commit "${state.phase}: <summary> (${cas})". Then: ${PROVE} run ${state.prd} --phase ${state.phase} --out ${dir}/${state.phase}.proof.json, and ${SHIP} phase-result ${s} ${state.phase} --proof ${dir}/${state.phase}.proof.json`;
    }
    case 'reviewing': {
      const authors = authorFamilies(state, prd);
      const reviewer = reviewerFamily(authors);
      const who = reviewer ? `model ${reviewer} (the code was written by ${authors.join(', ')})` : `a model of another family than ${authors.join(', ')} (none of haiku, sonnet, opus is free: the verdict will be human-review)`;
      return `Round ${state.review_round + 1}/${MAX_REVIEW_ROUNDS}. 1) ${PROVE} run ${state.prd} --out ${dir}/proof.json. 2) ${REVIEW} pack --prd ${state.prd} --base ${state.base} --out ${dir}/pack.json --brief ${dir}/brief.md. 3) Launch a reviewer subagent in a fresh context with ${who}, read-only, with the prompt: "Read ${dir}/brief.md and follow it. Read-only: no Edit, no Write, no commit, no push. Your reviewer_model is the model you run on." 4) Save its answer as is to ${dir}/answer.md. 5) ${REVIEW} verdict ${dir}/answer.md --pack ${dir}/pack.json --author-model ${authors.join(',')} --out ${dir}/review.json. 6) ${SHIP} review-result ${s} --review ${dir}/review.json`;
    }
    case 'fixing': return `Fix the unmet CA and the blocker or major findings of ${dir}/review.json (round ${state.review_round}/${MAX_REVIEW_ROUNDS}), nothing else; commit "fix: <summary> (CA-xx)". Then: ${PROVE} run ${state.prd} --out ${dir}/proof.json, and ${SHIP} fix-result ${s} --proof ${dir}/proof.json`;
    case 'pr': return `Review verdict ${state.review_verdict}. 1) ${PR} body --prd ${state.prd} --proof ${dir}/proof.json --review ${dir}/review.json${/^#\d+$/.test(state.source) ? ` --issue ${state.source.slice(1)}` : ''} --out ${dir}/body.md [--cost-usd <measured>]. 2) ${PR} check ${dir}/body.md --prd ${state.prd} --proof ${dir}/proof.json. 3) ${hasRemote(cwd)
      ? `Unless the user already asked for the pull request, ask before pushing. Then push ${state.branch} (never the default branch), gh pr create --draft --base ${state.base} --head ${state.branch} --title "<PRD title>" --body-file ${dir}/body.md, ${PR} record --url <url>, then ${SHIP} pr-opened ${s} --url <url>`
      : `This repository has no git remote, so there is nothing to push: run ${SHIP} pr-opened ${s} --local now`}`;
    case 'awaiting-merge': return `GATE 2. Tell the user the PR ${state.pr === 'local' ? `body ${dir}/body.md` : state.pr} is ready with verdict ${state.review_verdict}, and STOP. Merging is the user's decision: never run a merge command. After they merge: ${SHIP} merged ${s}`;
    case 'done': return 'Done. Nothing left to do.';
    case 'blocked': return `BLOCKED (${state.blocked_reason}). Tell the user why and what would unblock it, then STOP. When it is solved: ${SHIP} unblock ${s}`;
    default: return 'Unknown stage.';
  }
}

function summary(state, prd, notice, cwd) {
  return { slug: state.slug, stage: state.stage, phase: state.phase, phases: state.phases, attempts: state.attempts, review_round: state.review_round, review_verdict: state.review_verdict, pr: state.pr, blocked_reason: state.blocked_reason, notice: notice || null, next: nextStep(state, prd, cwd) };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--local') out[a.slice(2)] = true;
    else if (a.startsWith('--')) {
      if (i + 1 >= argv.length) throw fail(`${a} needs a value`, 2);
      out[a.slice(2)] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

function main(argv, out = process.stdout, cwd = process.cwd()) {
  const args = parseArgs(argv);
  const [cmd, slug, extra] = args._;
  const dir = path.resolve(args.dir || cwd);
  if (cmd === 'init') {
    const state = init(dir, slug, { prd: args.prd, source: args.source, base: args.base, branch: args.branch, authorModel: args['author-model'] });
    out.write(`started ${slug} at stage ${state.stage}\nnext: ${nextStep(state, null, dir)}\n`);
    return 0;
  }
  const commands = ['next', 'status', 'scoped', 'approve', 'phase-result', 'review-result', 'fix-result', 'pr-opened', 'merged', 'block', 'unblock'];
  if (!commands.includes(cmd)) throw fail(`Usage: ship.js init|${commands.join('|')} <slug> [options]`, 2);
  let state = load(dir, slug);
  const notice = checkDrift(dir, state);
  if (notice && !['next', 'status'].includes(cmd)) throw fail(`${notice}. ship.js next ${slug}`);
  if (cmd === 'scoped') state = scoped(dir, state);
  else if (cmd === 'approve') state = approve(dir, state, args.by);
  else if (cmd === 'phase-result') {
    requireStage(state, 'building');
    state = phaseResult(dir, state, extra, readJson(dir, args.proof, 'proof'));
  } else if (cmd === 'review-result') {
    requireStage(state, 'reviewing');
    state = reviewResult(dir, state, readJson(dir, args.review, 'review'));
  } else if (cmd === 'fix-result') {
    requireStage(state, 'fixing');
    state = fixResult(dir, state, readJson(dir, args.proof, 'proof'));
  }
  else if (cmd === 'pr-opened') {
    requireStage(state, 'pr');
    if (!args.local && !/^https:\/\/\S+\/pull\/\d+$/.test(args.url || '')) throw fail('--url <pull request url> or --local is required', 2);
    state = move(dir, state, 'awaiting-merge', { pr: args.local ? 'local' : args.url });
  } else if (cmd === 'merged') {
    requireStage(state, 'awaiting-merge');
    state = move(dir, state, 'done');
  } else if (cmd === 'block') {
    if (!args.reason) throw fail('--reason <text> is required', 2);
    if (state.stage === 'blocked' || state.stage === 'done') throw fail(`${slug} is ${state.stage}`);
    state = move(dir, state, 'blocked', { blocked_reason: events.redact(args.reason, 200), blocked_from: state.stage });
  } else if (cmd === 'unblock') {
    requireStage(state, 'blocked');
    const back = state.blocked_from || 'scoping';
    const attempts = { ...state.attempts };
    if (back === 'building') delete attempts[state.phase];
    if (back === 'fixing') delete attempts.fix;
    state = move(dir, state, back, { blocked_reason: null, blocked_from: null, attempts });
  }
  const prd = readPrd(dir, state);
  const result = summary(state, prd, notice, dir);
  out.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${slug}: ${result.stage}${result.phase ? ` ${result.phase}` : ''}${notice ? ` (${notice})` : ''}\nnext: ${result.next}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.code || 1;
  }
}

module.exports = { init, load, scoped, approve, phaseResult, reviewResult, fixResult, nextStep, checkDrift, main, STAGES, MAX_PHASE_ATTEMPTS, MAX_REVIEW_ROUNDS };
