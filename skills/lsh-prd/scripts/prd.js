#!/usr/bin/env node
'use strict';
// PRD tooling for the delivery chain: skeleton, lint, criteria extraction, approval. Zero dependency.
//   node prd.js template <slug> [--title <text>] [--source <ref>]
//   node prd.js lint <file> [--strict] [--json]
//   node prd.js criteria <file> [--phase P1] [--json]
//   node prd.js approve <file> [--by <name>]
//   node prd.js hash <file>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATUSES = ['draft', 'approved'];
const REQUIRED_SECTIONS = ['Goal', 'Out of scope', 'Acceptance criteria', 'Phases'];
const TIERS = ['fast', 'standard', 'expert'];
const CA_LINE = /^\s*[-*] \*\*(CA-(\d+))\*\*\s?(.*)$/;
const PHASE_ROW = /^\|\s*(P\d+)\b([^|]*)\|(.*)$/;
const SECTION = /^##\s+(.+?)\s*$/;
const VERIFY = /\bVerify:\s*(.*)$/i;
const VAGUE = ['fast', 'quick', 'quickly', 'easy', 'easily', 'simple', 'simply', 'clean', 'intuitive', 'smooth', 'robust', 'nice', 'user-friendly', 'efficient', 'properly', 'correctly', 'well'];
const VAGUE_RE = new RegExp(`(?<![\\p{L}-])(${VAGUE.join('|')})(?![\\p{L}-])`, 'iu');
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const pad = (n) => `CA-${String(n).padStart(2, '0')}`;

// "CA-01 to CA-03", "CA-01, CA-02", "CA-04" -> normalized ids.
function ids(text) {
  const out = [];
  for (const m of String(text).matchAll(/CA-(\d+)(?:\s*(?:to|-|–)\s*(?:CA-)?(\d+))?/g)) {
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    for (let n = from; n <= to && n - from < 200; n++) out.push(pad(n));
  }
  return out;
}

function frontmatter(lines) {
  if (lines[0] !== '---') return { status: null, bodyStart: 0, error: 'no frontmatter: the file must start with ---, status: draft, ---' };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { status: null, bodyStart: 0, error: 'frontmatter is not closed by ---' };
  let status = null;
  for (const line of lines.slice(1, end)) {
    const m = /^status:\s*(.*?)\s*$/.exec(line);
    if (m) status = m[1];
  }
  return { status, bodyStart: end + 1, error: null };
}

// Splits the text after "Verify:" into a command (first backticked span) or a manual check.
function parseVerify(text) {
  const m = VERIFY.exec(text);
  if (!m) return { verify: null, manual: false };
  const rest = m[1].trim();
  if (/^manual\b/i.test(rest)) return { verify: rest, manual: true };
  const cmd = /`([^`]+)`/.exec(rest);
  return { verify: cmd ? cmd[1].trim() : null, manual: false };
}

function parse(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const fm = frontmatter(lines);
  const sections = [];
  const criteria = [];
  const phases = [];
  const questions = [];
  let title = null;
  let section = null;
  for (let i = fm.bodyStart; i < lines.length; i++) {
    const line = lines[i];
    if (!title && /^#\s+\S/.test(line)) title = line.replace(/^#\s+/, '').trim();
    const s = SECTION.exec(line);
    if (s) {
      section = s[1];
      sections.push(section);
      continue;
    }
    if (/^#{3,6}\s/.test(line)) continue;
    const ca = CA_LINE.exec(line);
    if (ca) {
      let body = ca[3];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !CA_LINE.test(lines[i + 1])) body += ` ${lines[++i].trim()}`;
      criteria.push({ id: pad(Number(ca[2])), raw: ca[1], text: body.trim(), section, retired: /^Retired\b/i.test(body.trim()), ...parseVerify(body) });
      continue;
    }
    if (section === 'Phases') {
      const row = PHASE_ROW.exec(line);
      if (row) {
        const cells = line.split('|').slice(1, -1).map((c) => c.trim());
        const label = cells[0];
        const caIds = ids(cells.slice(1).join(' '));
        const tierCell = cells.slice(1).find((c) => TIERS.includes(c.toLowerCase()) || /^claude-[a-z0-9-]+$/.test(c));
        phases.push({ id: row[1], label, criteria: caIds, tier: tierCell ? tierCell.toLowerCase() : null });
      }
    }
    if (section === 'Open questions') {
      const q = /^\s*(\d+)\.\s+(.*)$/.exec(line);
      if (q) questions.push({ n: Number(q[1]), text: q[2], hasDefault: /\(default:\s*[^)]+\)/i.test(q[2]) });
    }
  }
  for (const ca of criteria) ca.phase = (phases.find((p) => p.criteria.includes(ca.id)) || {}).id || null;
  return { status: fm.status, frontmatterError: fm.error, title, sections, criteria, phases, questions };
}

// Returns { status, errors, warnings, prd }. errors block an approved PRD (or any PRD with --strict).
function lint(text) {
  const prd = parse(text);
  const errors = [];
  const warnings = [];
  if (prd.frontmatterError) errors.push(prd.frontmatterError);
  else if (!STATUSES.includes(prd.status)) errors.push(`status "${prd.status}" must be one of ${STATUSES.join(', ')}`);
  if (!prd.title) errors.push('no "# Title" line');
  for (const name of REQUIRED_SECTIONS) if (!prd.sections.includes(name)) errors.push(`missing section "## ${name}"`);
  const seen = new Set();
  let last = 0;
  for (const ca of prd.criteria) {
    if (ca.raw !== ca.id) errors.push(`${ca.raw}: write ids with two digits (${ca.id})`);
    if (seen.has(ca.id)) errors.push(`${ca.id} is defined twice`);
    seen.add(ca.id);
    const n = Number(ca.id.slice(3));
    if (n < last) errors.push(`${ca.id} appears after ${pad(last)}: ids are stable, never renumber or reorder them`);
    last = Math.max(last, n);
    if (ca.section !== 'Acceptance criteria') errors.push(`${ca.id} is outside "## Acceptance criteria"`);
    if (ca.retired) continue;
    if (!ca.verify) errors.push(`${ca.id} has no verification: end it with Verify: \`<command>\` (or Verify: manual, <how>)`);
    else if (ca.manual && ca.verify.replace(/^manual\W*/i, '').length < 10) errors.push(`${ca.id}: a manual verification must say how (10 characters at least)`);
    else if (ca.manual) warnings.push(`${ca.id} is verified by hand: lsh-prove reports it as unproved, never as passed`);
    const vague = VAGUE_RE.exec(ca.text.replace(/`[^`]*`/g, ' '));
    if (vague && !/\d/.test(ca.text.replace(/CA-\d+/g, ''))) errors.push(`${ca.id} uses "${vague[1]}" without a measurable threshold`);
  }
  if (!prd.criteria.length) errors.push('no acceptance criterion (- **CA-01** ... Verify: `<command>`)');
  if (prd.sections.includes('Phases') && !prd.phases.length) errors.push('"## Phases" has no row | P1 <name> | CA-01, CA-02 | <tier> |');
  const covered = new Map();
  for (const phase of prd.phases) {
    if (!phase.criteria.length) errors.push(`phase ${phase.id} covers no CA`);
    for (const id of phase.criteria) {
      if (!seen.has(id)) errors.push(`phase ${phase.id} cites ${id}, which is not defined`);
      if (covered.has(id) && covered.get(id) !== phase.id) errors.push(`${id} belongs to ${covered.get(id)} and ${phase.id}: one phase per CA`);
      covered.set(id, phase.id);
    }
    if (!phase.tier) warnings.push(`phase ${phase.id} has no tier (fast, standard, expert or a model id): the orchestrator uses standard`);
  }
  if (prd.phases.length) for (const ca of prd.criteria) if (!ca.retired && !covered.has(ca.id)) errors.push(`${ca.id} belongs to no phase`);
  const phaseIds = prd.phases.map((p) => p.id);
  if (new Set(phaseIds).size !== phaseIds.length) errors.push('a phase id is used twice');
  for (const q of prd.questions) if (!q.hasDefault) warnings.push(`open question ${q.n} has no "(default: ...)": the chain cannot go on without an answer`);
  return { status: prd.status, errors: [...new Set(errors)], warnings, prd };
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');
}

function template(slug, { title = null, source = null } = {}) {
  if (!SLUG.test(slug)) throw new Error(`slug "${slug}" must match ${SLUG}`);
  return `---
status: draft
---

# ${title || slug}

Source: ${source || 'request'}

## Goal

One paragraph: what changes for the user, and how we know it is done.

## Out of scope

- What this PRD does not do.

## Acceptance criteria

- **CA-01** Observable behaviour with a threshold or an exact value. Verify: \`node --test\`

## Phases

| Phase | Criteria | Tier |
|---|---|---|
| P1 First deliverable slice | CA-01 | standard |

## Open questions

1. Question that blocks a decision? (default: the answer used if nobody replies)
`;
}

// Sets status: approved after a passing strict lint. The caller must have the user's explicit approval first.
function approve(file) {
  const text = fs.readFileSync(file, 'utf8');
  const result = lint(text);
  const blocking = [...result.errors, ...result.warnings.filter((w) => /open question/.test(w))];
  if (blocking.length) return { ok: false, errors: blocking };
  const next = text.replace(/\r\n/g, '\n').replace(/^(---\n(?:[^\n]*\n)*?)status:[^\n]*\n/, '$1status: approved\n');
  fs.writeFileSync(file, next);
  return { ok: true, sha256: sha256(next) };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--strict') out[a.slice(2)] = true;
    else if (a.startsWith('--')) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

const USAGE = 'Usage: prd.js template <slug> [--title t] [--source ref] | lint <file> [--strict] [--json] | criteria <file> [--phase P1] [--json] | approve <file> | hash <file>';

function main(argv, out = process.stdout) {
  const args = parseArgs(argv);
  const [command, target] = args._;
  const write = (s) => out.write(s);
  if (command === 'template') {
    if (!target) throw new Error(USAGE);
    write(template(target, { title: args.title, source: args.source }));
    return 0;
  }
  if (!target || !['lint', 'criteria', 'approve', 'hash'].includes(command)) throw new Error(USAGE);
  const file = path.resolve(target);
  if (!fs.existsSync(file)) throw new Error(`no such file: ${target}`);
  if (command === 'hash') {
    write(`${sha256(fs.readFileSync(file, 'utf8'))}\n`);
    return 0;
  }
  if (command === 'approve') {
    const r = approve(file);
    if (!r.ok) {
      write(`not approved: fix these first\n${r.errors.map((e) => `  - ${e}`).join('\n')}\n`);
      return 1;
    }
    write(`approved ${target} sha256 ${r.sha256}\n`);
    return 0;
  }
  const result = lint(fs.readFileSync(file, 'utf8'));
  if (command === 'criteria') {
    let list = result.prd.criteria.filter((c) => !c.retired).map(({ id, text, verify, manual, phase }) => ({ id, text, verify, manual, phase }));
    if (args.phase) list = list.filter((c) => c.phase === args.phase);
    if (args.json) write(`${JSON.stringify({ title: result.prd.title, status: result.status, phases: result.prd.phases, criteria: list }, null, 2)}\n`);
    else for (const c of list) write(`${c.id} [${c.phase || '-'}] ${c.manual ? 'manual' : c.verify || '(no verification)'}\n`);
    return 0;
  }
  const blocking = args.strict || result.status === 'approved';
  const problems = args.strict ? [...result.errors, ...result.warnings] : result.errors;
  if (args.json) write(`${JSON.stringify({ file: target, status: result.status, errors: result.errors, warnings: result.warnings, criteria: result.prd.criteria.length, phases: result.prd.phases.length }, null, 2)}\n`);
  else {
    const label = !problems.length ? 'OK' : blocking ? 'FAIL' : 'WARN';
    write(`${label} ${target}: status ${result.status || '(none)'}, ${result.prd.criteria.length} CA, ${result.prd.phases.length} phases\n`);
    for (const e of result.errors) write(`  error: ${e}\n`);
    for (const w of result.warnings) write(`  warning: ${w}\n`);
  }
  return problems.length && (blocking || result.errors.length) ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { parse, lint, ids, parseVerify, template, approve, sha256, main, STATUSES, TIERS };
