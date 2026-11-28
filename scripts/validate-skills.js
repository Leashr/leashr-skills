#!/usr/bin/env node
'use strict';
// Checks every skills/<name>/SKILL.md against the Agent Skills frontmatter rules.
const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_KEYS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

function parseFrontmatter(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return { error: 'file must start with a --- frontmatter line' };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { error: 'frontmatter is not closed by ---' };
  const fields = {};
  const errors = [];
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z][\w-]*):(?: (.*))?$/.exec(line);
    if (!match) {
      errors.push(`unsupported frontmatter line: ${JSON.stringify(line)}`);
      continue;
    }
    fields[match[1]] = match[2] === undefined ? '' : match[2];
  }
  return { fields, errors, bodyLines: lines.length - end - 1 };
}

function plainYamlProblems(key, value) {
  const problems = [];
  if (/: /.test(value) || / #/.test(value)) problems.push(`${key} contains ": " or " #", which breaks unquoted YAML`);
  if (/^[\s'"[{>|*&!%@`-]/.test(value)) problems.push(`${key} starts with a character YAML treats specially`);
  return problems;
}

function validateSkill(dir) {
  const file = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(file)) return { name: path.basename(dir), errors: ['SKILL.md missing'] };
  return validateSkillText(fs.readFileSync(file, 'utf8'), dir);
}

// dir: the skill folder, whose name the frontmatter name must equal (it need not exist yet).
function validateSkillText(text, dir) {
  const errors = [];
  const parsed = parseFrontmatter(text);
  if (parsed.error) return { name: path.basename(dir), errors: [parsed.error] };
  errors.push(...parsed.errors);
  const { name = '', description = '', compatibility } = parsed.fields;
  for (const key of Object.keys(parsed.fields)) {
    if (!ALLOWED_KEYS.includes(key)) errors.push(`key "${key}" is not in the Agent Skills standard`);
    else errors.push(...plainYamlProblems(key, parsed.fields[key]));
    if (CONTROL.test(parsed.fields[key])) errors.push(`${key} contains control characters`);
  }
  if (name.length < 1 || name.length > 64) errors.push(`name length ${name.length} (1-64)`);
  if (!NAME.test(name)) errors.push('name must be lowercase letters, digits and single hyphens');
  if (name !== path.basename(dir)) errors.push(`name "${name}" differs from folder "${path.basename(dir)}"`);
  if (description.length < 1 || description.length > 1024) errors.push(`description length ${description.length} (1-1024)`);
  if (/[<>]/.test(description)) errors.push('description contains < or >');
  if (compatibility !== undefined && compatibility.length > 500) errors.push(`compatibility length ${compatibility.length} (max 500)`);
  if (parsed.bodyLines >= 500) errors.push(`body has ${parsed.bodyLines} lines (keep under 500)`);
  return { name, descriptionLength: description.length, bodyLines: parsed.bodyLines, errors };
}

function skillDirs(skillsDir) {
  return fs.readdirSync(skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function validateAll(skillsDir) {
  return skillDirs(skillsDir).map((name) => validateSkill(path.join(skillsDir, name)));
}

// The public set: what Leashr ships. A future package and lsh-init take their skills from publicSkills() only.
const PUBLIC_SKILLS = ['lsh-advisor', 'lsh-agents', 'lsh-audit', 'lsh-cap', 'lsh-context', 'lsh-cost', 'lsh-init', 'lsh-learn', 'lsh-mission', 'lsh-pr', 'lsh-prd', 'lsh-prove', 'lsh-quota', 'lsh-review', 'lsh-rules', 'lsh-ship', 'lsh-status', 'lsh-sync'];
// Private skills live in this repository but are never shipped; each carries leashr-skill.json {"visibility": "private"}.
const PRIVATE_SKILLS = ['lsh-custom'];
const MARKER = 'leashr-skill.json';
// A script named in SKILL.md as scripts/<file> (not <other-skill>/scripts/<file>) must exist in the skill.
const OWN_SCRIPT = /(?<![\w/.-])scripts\/([\w.-]+\.(?:js|json))\b/g;

function readMarker(dir) {
  const file = path.join(dir, MARKER);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { invalid: true };
  }
}

// public: listed in publicNames; private: listed in privateNames; generated: leashr-skill.json says lsh-custom made it.
function skillKind(dir, name, publicNames = PUBLIC_SKILLS, privateNames = PRIVATE_SKILLS) {
  if (publicNames.includes(name)) return 'public';
  if (privateNames.includes(name)) return 'private';
  const marker = readMarker(dir);
  return marker && marker.generated_by === 'lsh-custom' ? 'generated' : 'unknown';
}

function publicSkills(skillsDir, publicNames = PUBLIC_SKILLS) {
  return skillDirs(skillsDir).filter((name) => skillKind(path.join(skillsDir, name), name, publicNames) === 'public');
}

// Checks of one skill that need its folder, not only SKILL.md: documented scripts exist, tests exist.
function folderErrors(dir) {
  const errors = [];
  const file = path.join(dir, 'SKILL.md');
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const script of new Set([...text.matchAll(OWN_SCRIPT)].map((m) => m[1]))) {
      if (!fs.existsSync(path.join(dir, 'scripts', script))) errors.push(`SKILL.md names scripts/${script}, which does not exist`);
    }
  }
  const testDir = path.join(dir, 'test');
  if (!fs.existsSync(testDir) || !fs.readdirSync(testDir).some((f) => f.endsWith('.test.js'))) errors.push('no test/*.test.js');
  return errors;
}

function eventsCopies(dir, name) {
  const copies = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'events.js') {
        const where = path.relative(dir, current).replace(/\\/g, '/');
        copies.push({ name: where === 'scripts' ? name : `${name}/${where}`, text: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(dir);
  return copies;
}

// Checks that span the set: every public skill is there, every other folder is private or generated (and a generated
// one passes the lsh-custom checks), documented scripts exist, each skill has tests, and every copy of the shared
// events.js is the same file.
function validateRepository(skillsDir, publicNames = PUBLIC_SKILLS, { privateNames = PRIVATE_SKILLS } = {}) {
  const errors = [];
  const names = skillDirs(skillsDir);
  const kinds = { public: [], private: [], generated: [] };
  for (const name of publicNames) if (!names.includes(name)) errors.push(`missing skill ${name}`);
  const copies = [];
  for (const name of names) {
    const dir = path.join(skillsDir, name);
    const kind = skillKind(dir, name, publicNames, privateNames);
    const marker = readMarker(dir);
    if (kind === 'unknown') errors.push(`${name}: not a public skill, not private and not generated by lsh-custom (no valid ${MARKER})`);
    else kinds[kind].push(name);
    if (kind === 'public' && marker) errors.push(`${name}: a public skill must not have ${MARKER}`);
    if (kind === 'private' && !(marker && marker.visibility === 'private')) errors.push(`${name}: private skill without ${MARKER} {"visibility": "private"}`);
    if (kind === 'generated') {
      const { generatedErrors } = require('../skills/lsh-custom/scripts/governance.js');
      for (const error of generatedErrors(dir).errors) errors.push(`${name}: ${error}`);
    }
    for (const error of folderErrors(dir)) errors.push(`${name}: ${error}`);
    copies.push(...eventsCopies(dir, name));
  }
  const internalDir = path.join(skillsDir, '..', '.claude', 'skills');
  if (fs.existsSync(internalDir)) {
    for (const name of skillDirs(internalDir)) if (publicNames.includes(name)) errors.push(`${name}: name also used by .claude/skills/${name} (internal skills need another name)`);
  }
  if (copies.length) {
    const differing = copies.filter((copy) => copy.text !== copies[0].text).map((copy) => copy.name);
    if (differing.length) errors.push(`scripts/events.js differs from ${copies[0].name} in: ${differing.join(', ')}`);
  }
  return { errors, kinds, eventsCopies: copies.map((copy) => copy.name).sort() };
}

function main() {
  const skillsDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'skills'));
  const results = validateAll(skillsDir);
  for (const result of results) {
    const status = result.errors.length ? 'FAIL' : 'OK';
    process.stdout.write(`${status.padEnd(5)}${String(result.name).padEnd(14)}name ${String(result.name).length}/64  description ${result.descriptionLength}/1024  body ${result.bodyLines} lines\n`);
    for (const error of result.errors) process.stdout.write(`       - ${error}\n`);
  }
  const repository = validateRepository(skillsDir);
  const { kinds } = repository;
  process.stdout.write(`${repository.errors.length ? 'FAIL' : 'OK'.padEnd(4)} set: ${results.length} skills (${kinds.public.length}/${PUBLIC_SKILLS.length} public, ${kinds.private.length} private, ${kinds.generated.length} generated), events.js identical in ${repository.eventsCopies.length}\n`);
  for (const error of repository.errors) process.stdout.write(`       - ${error}\n`);
  process.exit(results.length && results.every((r) => !r.errors.length) && !repository.errors.length ? 0 : 1);
}

if (require.main === module) main();

module.exports = { parseFrontmatter, validateSkill, validateSkillText, validateAll, validateRepository, folderErrors, publicSkills, skillKind, PUBLIC_SKILLS, PRIVATE_SKILLS };
