#!/usr/bin/env node
'use strict';
// Pull request body built from evidence: the PRD, the lsh-prove report, the lsh-review verdict, the issues, the cost.
//   node pr.js body --prd <file> [--proof <proof.json>] [--review <review.json>] [--issue 12,14] [--closes]
//                   [--cost-usd <n> [--cost-source <text>]] [--date YYYY-MM-DD] [--out <body.md>]
//   node pr.js check <body.md> --prd <file> [--proof <proof.json>]
//   node pr.js record --url <pull request url> [--prd <file>]
// A box is ticked only when the proof says pass. A missing cost is written "not measured", never 0.
const fs = require('node:fs');
const path = require('node:path');
const events = require('./events.js');

const PRD_SCRIPT = path.join(__dirname, '..', '..', 'lsh-prd', 'scripts', 'prd.js');
const HEADER = '## For the reviewer';
const MAX_HEADER_LINES = 5;

function prdModule() {
  if (!fs.existsSync(PRD_SCRIPT)) throw Object.assign(new Error('lsh-pr needs the lsh-prd skill next to it (same plugin)'), { code: 2 });
  return require(PRD_SCRIPT);
}

function readJson(file) {
  return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function goal(text) {
  const m = /\n## Goal\n+([\s\S]*?)(?=\n## |$)/.exec(text.replace(/\r\n/g, '\n'));
  return m ? m[1].trim() : '';
}

const today = () => new Date().toISOString().slice(0, 10);

function forReviewer({ criteria, proofById, review, failing, unproved, missing }) {
  const lines = [];
  const ready = !failing.length && !unproved.length && !missing.length && review && review.verdict === 'merge';
  if (ready) lines.push(`Mergeable: every CA passes its command and the independent review (${review.reviewer_model || 'reviewer'}) says merge. Merging stays your decision.`);
  else {
    const why = [];
    if (failing.length) why.push(`${failing.join(', ')} failing`);
    if (missing.length) why.push(`${missing.join(', ')} not run`);
    if (unproved.length) why.push(`${unproved.join(', ')} unproved`);
    if (!review) why.push('no independent review yet');
    else if (review.verdict !== 'merge') why.push(`review verdict ${review.verdict}`);
    lines.push(`Not mergeable yet: ${why.join('; ')}.`);
  }
  if (unproved.length) lines.push(`Check by hand: ${unproved.map((id) => `${id} (${(proofById[id] && proofById[id].reason) || 'manual'})`).join('; ')}.`.slice(0, 300));
  if (review && review.reasons && review.reasons.length) lines.push(`Review floor: ${review.reasons.join('; ')}.`.slice(0, 300));
  if (review && review.findings && review.findings.some((f) => f.severity !== 'minor')) lines.push(`Read the review findings below (${review.findings.filter((f) => f.severity !== 'minor').length} blocker or major).`);
  if (lines.length < MAX_HEADER_LINES && criteria.length) lines.push(`Scope: ${criteria.length} acceptance criteria, PRD linked below.`);
  return lines.slice(0, MAX_HEADER_LINES);
}

function body({ prdFile, proof = null, review = null, issues = [], closes = false, costUsd = null, costSource = null, date = today(), cwd = process.cwd() }) {
  const prd = prdModule();
  const text = fs.readFileSync(prdFile, 'utf8');
  const linted = prd.lint(text);
  if (linted.errors.length) throw Object.assign(new Error(`the PRD does not lint (${linted.errors[0]})`), { code: 2 });
  const sha = prd.sha256(text);
  if (proof && proof.prd_sha256 !== sha) throw Object.assign(new Error('the proof was run on another version of the PRD: run lsh-prove again'), { code: 2 });
  const criteria = linted.prd.criteria.filter((c) => !c.retired);
  const proofById = Object.fromEntries(((proof && proof.results) || []).map((r) => [r.id, r]));
  const failing = criteria.filter((c) => proofById[c.id] && ['fail', 'denied'].includes(proofById[c.id].status)).map((c) => c.id);
  const unproved = criteria.filter((c) => proofById[c.id] && proofById[c.id].status === 'unproved').map((c) => c.id);
  const missing = criteria.filter((c) => !proofById[c.id]).map((c) => c.id);
  const reviewById = Object.fromEntries(((review && review.criteria) || []).map((c) => [c.id, c]));
  const rel = path.relative(cwd, path.resolve(prdFile)).replace(/\\/g, '/');

  const out = [HEADER, ...forReviewer({ criteria, proofById, review, failing, unproved, missing }), '', `Updated ${date}.`, ''];
  if (issues.length) out.push(`${closes ? 'Closes' : 'Refs'} ${issues.map((n) => `#${n}`).join(', ')}.`, '');
  out.push('## Summary', '', goal(text) || linted.prd.title, '', `PRD: \`${rel}\` (${linted.status}, sha256 ${sha.slice(0, 12)}).`, '');
  out.push('## Acceptance criteria', '');
  for (const c of criteria) {
    const r = proofById[c.id];
    const rv = reviewById[c.id];
    const evidence = !r ? 'not run' : r.status === 'pass' ? `pass, \`${r.command}\` exit 0` : r.status === 'fail' ? `FAIL, \`${r.command}\` exit ${r.exit}${r.reason ? ` (${r.reason})` : ''}` : `${r.status}: ${r.reason}`;
    out.push(`- [${r && r.status === 'pass' ? 'x' : ' '}] **${c.id}** ${c.text.replace(/\s*Verify:.*$/i, '')} Evidence: ${evidence}${rv ? `; review: ${rv.status}` : ''}.`);
  }
  out.push('', `Proof: ${proof ? `${proof.summary.pass} pass, ${proof.summary.fail} fail, ${proof.summary.unproved} unproved, ${proof.summary.denied} denied, run ${String(proof.ran_at).slice(0, 16).replace('T', ' ')} UTC` : 'not run'}.`, '');
  out.push('## Review', '');
  if (review) {
    out.push(`Final verdict **${review.verdict}** (reviewer ${review.reviewer_model || 'unknown'}, author ${review.author_model || 'unknown'}, head ${review.head}; reviewer said ${review.model_verdict}).`);
    for (const f of review.findings || []) out.push(`- ${f.severity}: ${f.file || ''}${f.line ? `:${f.line}` : ''} ${f.text}`);
    for (const f of review.flags || []) out.push(`- flag ${f.id}: ${f.file || ''}${f.line ? `:${f.line}` : ''} ${f.detail}`);
  } else out.push('No independent review yet.');
  out.push('', '## Cost', '');
  if (costUsd === null || costUsd === undefined) out.push('Not measured.');
  else if (!(Number(costUsd) > 0)) throw Object.assign(new Error('--cost-usd must be a positive measure; leave it out when nothing was measured'), { code: 2 });
  else out.push(`${Number(costUsd) < 0.01 ? Number(costUsd).toFixed(4) : Number(costUsd).toFixed(2)} USD${costSource ? ` (${costSource})` : ''}.`);
  return `${out.join('\n')}\n`;
}

// Problems of a body (empty list = valid).
function check(text, { prdFile, proof = null }) {
  const errors = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== HEADER) errors.push(`the body must start with "${HEADER}"`);
  else {
    const block = [];
    for (const l of lines.slice(1)) { if (!l.trim()) break; block.push(l); }
    if (!block.length) errors.push('the reviewer section is empty');
    if (block.length > MAX_HEADER_LINES) errors.push(`the reviewer section has ${block.length} lines (${MAX_HEADER_LINES} at most)`);
    if (block.length && !/^(Mergeable|Not mergeable)/.test(block[0])) errors.push('the first line must say "Mergeable" or "Not mergeable"');
  }
  if (!/^Updated \d{4}-\d{2}-\d{2}\.$/m.test(text)) errors.push('no "Updated YYYY-MM-DD." line');
  const prd = prdModule();
  const criteria = prd.lint(fs.readFileSync(prdFile, 'utf8')).prd.criteria.filter((c) => !c.retired);
  const proofById = Object.fromEntries(((proof && proof.results) || []).map((r) => [r.id, r]));
  for (const c of criteria) {
    const line = lines.find((l) => l.includes(`**${c.id}**`));
    if (!line) { errors.push(`${c.id} is missing`); continue; }
    if (/^- \[x\]/i.test(line) && !(proofById[c.id] && proofById[c.id].status === 'pass')) errors.push(`${c.id} is ticked without a passing proof`);
  }
  const cost = /^## Cost\n\n([^\n]*)/m.exec(text.replace(/\r\n/g, '\n'));
  if (!cost) errors.push('no "## Cost" section');
  else if (/^0(?:\.0+)? USD/.test(cost[1])) errors.push('a cost of 0 USD: write "Not measured." when there is no measure');
  return errors;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--closes') out.closes = true;
    else if (a.startsWith('--')) {
      if (i + 1 >= argv.length) throw Object.assign(new Error(`${a} needs a value`), { code: 2 });
      out[a.slice(2)] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

const USAGE = 'Usage: pr.js body --prd <file> [--proof f] [--review f] [--issue 12,14] [--closes] [--cost-usd n] [--cost-source t] [--date d] [--out f] | check <body.md> --prd <file> [--proof f] | record --url <url> [--prd <file>]';

function main(argv, out = process.stdout) {
  const args = parseArgs(argv);
  const cwd = process.cwd();
  const cmd = args._[0];
  if (cmd === 'body' && args.prd) {
    const issues = args.issue ? String(args.issue).split(',').map((s) => s.trim().replace(/^#/, '')).filter((s) => /^\d+$/.test(s)) : [];
    const text = body({
      prdFile: path.resolve(args.prd), proof: readJson(args.proof), review: readJson(args.review), issues, closes: Boolean(args.closes),
      costUsd: args['cost-usd'] === undefined ? null : Number(args['cost-usd']), costSource: args['cost-source'] || null, date: args.date || today(), cwd,
    });
    if (args.out) fs.writeFileSync(args.out, text);
    out.write(text);
    return 0;
  }
  if (cmd === 'check' && args._[1] && args.prd) {
    const errors = check(fs.readFileSync(args._[1], 'utf8'), { prdFile: path.resolve(args.prd), proof: readJson(args.proof) });
    out.write(errors.length ? `FAIL\n${errors.map((e) => `  - ${e}`).join('\n')}\n` : 'OK\n');
    return errors.length ? 1 : 0;
  }
  if (cmd === 'record' && args.url) {
    const m = /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)$/.exec(args.url.trim());
    if (!m) throw Object.assign(new Error('--url must be a pull request URL (https://host/owner/repo/pull/<n>)'), { code: 2 });
    const event = events.appendEvent(events.eventsFile(cwd), { mission: events.resolveMission(cwd, process.env).mission, type: 'pr.opened', source: 'lsh-pr', pr: Number(m[1]), url: args.url.trim(), prd: args.prd || null });
    out.write(`recorded pr.opened #${event.pr}\n`);
    return 0;
  }
  throw Object.assign(new Error(USAGE), { code: 2 });
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { body, check, main };
