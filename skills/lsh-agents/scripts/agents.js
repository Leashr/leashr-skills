#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const defaults = require('./default-agents.json');
const { appendEvent, eventsFile, resolveMission, attributedRequests, readEvents, readProjectEvents } = require('./events.js');

const PLUGIN = 'lsh';
const MARKETPLACE = 'lsh-local';
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODEL = /^claude-[a-z0-9][a-z0-9.-]*$/;
const TOOL = /^([A-Za-z][A-Za-z0-9_]*)(\([^),\n]*\))?$/;
const AGENT_FIELDS = ['tier', 'description', 'model', 'effort', 'instructions', 'tools'];
const OVERRIDE_FIELDS = ['model', 'effort'];
const REVIEW_FORBIDDEN_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
const MARKER = /^<!-- lsh-agents:generated sha256=([0-9a-f]{64}) -->$/;
const PROJECT = /^[^\r\n\u0000-\u001f]{1,60}$/;
const SUMMARY = '<summary>';
const EXIT = { ok: 0, invalid: 1, drift: 3 };

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const rel = (project, file) => path.relative(project, file).split(path.sep).join('/');

function configFile(project) {
  return path.join(project, '.leashr', 'agents.json');
}

function marketplaceDir(project) {
  return path.join(project, '.leashr', 'marketplace');
}

function pluginDir(project) {
  return path.join(marketplaceDir(project), 'plugins', PLUGIN);
}

function agentsDir(project) {
  return path.join(pluginDir(project), 'agents');
}

// JSON.parse keeps the last of two equal keys; two agents with the same name must be an error.
function findDuplicateKeys(text) {
  const duplicates = [];
  let i = 0;
  const space = () => {
    while (/\s/.test(text[i])) i += 1;
  };
  const string = () => {
    const start = i;
    i += 1;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
    return JSON.parse(text.slice(start, i));
  };
  const value = (where) => {
    space();
    const c = text[i];
    if (c === '{') {
      i += 1;
      const seen = new Set();
      space();
      if (text[i] === '}') {
        i += 1;
        return;
      }
      for (;;) {
        space();
        const key = string();
        const here = where ? `${where}.${key}` : key;
        if (seen.has(key)) duplicates.push(here);
        seen.add(key);
        space();
        i += 1;
        value(here);
        space();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        i += 1;
        return;
      }
    }
    if (c === '[') {
      i += 1;
      space();
      if (text[i] === ']') {
        i += 1;
        return;
      }
      for (;;) {
        value(where);
        space();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        i += 1;
        return;
      }
    }
    if (c === '"') {
      string();
      return;
    }
    while (i < text.length && !/[,\]}\s]/.test(text[i])) i += 1;
  };
  value('');
  return duplicates;
}

function readInstructions(project, agent, errors, label) {
  const text = agent.instructions;
  if (typeof text !== 'string' || !text.trim()) {
    errors.push(`${label}: instructions must be a non-empty string`);
    return null;
  }
  if (!text.startsWith('@')) return text;
  const target = text.slice(1);
  const resolved = path.resolve(project, target);
  const inside = path.relative(project, resolved);
  if (!target || path.isAbsolute(target) || inside.startsWith('..') || path.isAbsolute(inside)) {
    errors.push(`${label}: instructions file "${target}" must be a relative path inside the project`);
    return null;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    errors.push(`${label}: instructions file "${target}" not found`);
    return null;
  }
  return fs.readFileSync(resolved, 'utf8');
}

function checkFields(object, allowed, label, errors) {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) errors.push(`${label}: unknown field "${key}"`);
}

function checkModelEffort(entry, label, errors) {
  if ('effort' in entry && !EFFORTS.includes(entry.effort)) errors.push(`${label}: effort must be one of ${EFFORTS.join('|')}`);
  if ('model' in entry && !(typeof entry.model === 'string' && MODEL.test(entry.model))) {
    errors.push(`${label}: model must be a full model ID starting with "claude-" (no alias)`);
  }
}

// Returns { errors, agents } where agents is name -> resolved definition (no mission override applied).
function validate(raw, project) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['agents.json must be a JSON object'], agents: {} };
  checkFields(raw, ['version', 'project', 'agents', 'missions'], 'agents.json', errors);
  if (raw.version !== 1) errors.push(`agents.json: unsupported version ${JSON.stringify(raw.version)} (expected 1)`);
  if ('project' in raw && !(typeof raw.project === 'string' && PROJECT.test(raw.project))) errors.push('agents.json: "project" must be a name of 1 to 60 characters on one line (used in the run label "<project> · <summary>")');
  if (!raw.agents || typeof raw.agents !== 'object' || Array.isArray(raw.agents)) {
    errors.push('agents.json: "agents" must be an object');
    return { errors, agents: {} };
  }
  const agents = {};
  for (const [name, agent] of Object.entries(raw.agents)) {
    const label = `agent "${name}"`;
    if (!NAME.test(name)) errors.push(`${label}: name must match ${NAME} (lowercase letters, digits and hyphens; no ":", ".", capitals or spaces)`);
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) {
      errors.push(`${label}: must be an object`);
      continue;
    }
    checkFields(agent, AGENT_FIELDS, label, errors);
    const tier = defaults.tiers[agent.tier];
    if (!tier) {
      errors.push(`${label}: tier ${JSON.stringify(agent.tier)} is unknown (use ${Object.keys(defaults.tiers).join('|')})`);
      continue;
    }
    checkModelEffort(agent, label, errors);
    if ('description' in agent && !(typeof agent.description === 'string' && agent.description.trim() && agent.description.length <= 1024)) {
      errors.push(`${label}: description must be a non-empty string of at most 1024 characters`);
    }
    let tools = tier.tools;
    if ('tools' in agent) {
      if (!Array.isArray(agent.tools) || !agent.tools.length) errors.push(`${label}: tools must be a non-empty array`);
      else {
        for (const tool of agent.tools) {
          const match = typeof tool === 'string' ? TOOL.exec(tool) : null;
          if (!match) errors.push(`${label}: invalid tool ${JSON.stringify(tool)}`);
          else if (match[1] === 'Agent') errors.push(`${label}: tools cannot include Agent (agents do not launch sub-agents)`);
          else if (agent.tier === 'review' && REVIEW_FORBIDDEN_TOOLS.includes(match[1])) errors.push(`${label}: a review agent cannot have ${match[1]}`);
        }
        tools = agent.tools;
      }
    }
    const instructions = 'instructions' in agent ? readInstructions(project, agent, errors, label) : null;
    agents[name] = {
      name,
      project: typeof raw.project === 'string' ? raw.project : null,
      tier: agent.tier,
      description: agent.description || tier.description,
      model: agent.model || tier.model,
      effort: agent.effort || tier.effort || null,
      tools,
      instructions,
    };
  }
  if (raw.missions !== undefined) {
    if (!raw.missions || typeof raw.missions !== 'object' || Array.isArray(raw.missions)) errors.push('agents.json: "missions" must be an object');
    else {
      for (const [slug, byAgent] of Object.entries(raw.missions)) {
        if (!SLUG.test(slug)) errors.push(`mission "${slug}": slug must match ${SLUG}`);
        if (!byAgent || typeof byAgent !== 'object' || Array.isArray(byAgent)) {
          errors.push(`mission "${slug}": must be an object of agent overrides`);
          continue;
        }
        for (const [name, override] of Object.entries(byAgent)) {
          const label = `mission "${slug}", agent "${name}"`;
          if (!(name in raw.agents)) errors.push(`${label}: no such agent in "agents"`);
          if (!override || typeof override !== 'object' || Array.isArray(override)) {
            errors.push(`${label}: must be an object`);
            continue;
          }
          checkFields(override, OVERRIDE_FIELDS, label, errors);
          checkModelEffort(override, label, errors);
        }
      }
    }
  }
  return { errors, agents };
}

function load(project) {
  const file = configFile(project);
  if (!fs.existsSync(file)) return { errors: [`${rel(project, file)} not found`] };
  const text = fs.readFileSync(file, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { errors: [`${rel(project, file)} is not valid JSON: ${error.message}`] };
  }
  const result = validate(raw, project);
  for (const key of findDuplicateKeys(text)) {
    const parts = key.split('.');
    result.errors.push(parts[0] === 'agents' && parts.length === 2 ? `agent "${parts[1]}": defined more than once` : `agents.json: duplicate key "${key}"`);
  }
  return { ...result, raw };
}

function applyMission(loaded, slug) {
  const overrides = (slug && loaded.raw.missions && loaded.raw.missions[slug]) || {};
  const agents = {};
  for (const [name, agent] of Object.entries(loaded.agents)) agents[name] = { ...agent, ...(overrides[name] || {}) };
  return agents;
}

// The run label: the caller passes it as the Agent tool "description" (shown in the agents panel); the agent
// repeats it as the first line of its report. Only a project name set in agents.json is written into the
// versioned agent files, so they do not depend on the folder a developer cloned into.
function labelLine(agent) {
  const name = agent.project || '<project>';
  const where = agent.project ? '' : ', where <project> is the name of the repository (its top folder)';
  return `First line of your final report: \`${name} · <what you did, at most 6 words>\`${where}. Then the report.`;
}

function body(agent) {
  const review = agent.tier === 'review';
  const lines = [...(review ? defaults.reviewDiscipline : defaults.discipline), labelLine(agent)];
  const role = defaults.tiers[agent.tier].role;
  const parts = [`You are ${PLUGIN}:${agent.name}, ${role}`, '', ...lines.map((line) => `- ${line}`)];
  if (agent.instructions) parts.push('', '## Instructions', '', agent.instructions.trim());
  return parts.join('\n');
}

function render(agent) {
  const front = ['---', `name: ${agent.name}`, `description: ${JSON.stringify(agent.description)}`, `model: ${agent.model}`];
  if (agent.effort) front.push(`effort: ${agent.effort}`);
  if (agent.tools) front.push(`tools: ${agent.tools.join(', ')}`);
  front.push('disallowedTools: Agent', '---');
  const unmarked = `${front.join('\n')}\n${body(agent)}\n`;
  const marker = `<!-- lsh-agents:generated sha256=${sha(unmarked)} -->`;
  return `${front.join('\n')}\n${marker}\n${body(agent)}\n`;
}

// 'generated' (marker and hash agree), 'drift' (marker, hash differs) or 'foreign' (no marker).
function classify(text) {
  const lines = text.split('\n');
  const index = lines.findIndex((line) => MARKER.test(line));
  if (index < 0) return { kind: 'foreign' };
  const stored = MARKER.exec(lines[index])[1];
  const unmarked = lines.filter((_, i) => i !== index).join('\n');
  return { kind: sha(unmarked) === stored ? 'generated' : 'drift' };
}

function lineDiff(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || table[i][j + 1] >= table[i + 1][j])) {
      out.push(`+ ${b[j]}`);
      j += 1;
    } else {
      out.push(`- ${a[i]}`);
      i += 1;
    }
  }
  return out.join('\n');
}

function manifestFiles(project) {
  const marketplace = {
    name: MARKETPLACE,
    owner: { name: 'leashr' },
    plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, description: 'Leashr agents declared in .leashr/agents.json' }],
  };
  const plugin = { name: PLUGIN, version: '1.0.0', description: 'Leashr agents declared in .leashr/agents.json. Generated by lsh-agents sync.' };
  return [
    { file: path.join(marketplaceDir(project), '.claude-plugin', 'marketplace.json'), text: `${JSON.stringify(marketplace, null, 2)}\n` },
    { file: path.join(pluginDir(project), '.claude-plugin', 'plugin.json'), text: `${JSON.stringify(plugin, null, 2)}\n` },
  ];
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function plan(project, agents) {
  const items = [];
  for (const manifest of manifestFiles(project)) {
    const current = fs.existsSync(manifest.file) ? fs.readFileSync(manifest.file, 'utf8') : null;
    items.push({ kind: 'manifest', file: manifest.file, text: manifest.text, current, status: current === null ? 'new' : current === manifest.text ? 'unchanged' : 'update' });
  }
  const dir = agentsDir(project);
  for (const agent of Object.values(agents)) {
    const file = path.join(dir, `${agent.name}.md`);
    const text = render(agent);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    let status;
    if (current === null) status = 'new';
    else if (current === text) status = 'unchanged';
    else {
      const state = classify(current).kind;
      status = state === 'generated' ? 'update' : state === 'drift' ? 'DRIFT' : 'CONFLICT';
    }
    items.push({ kind: 'agent', name: agent.name, file, text, current, status });
  }
  const wanted = new Set(Object.keys(agents));
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
      const name = entry.slice(0, -3);
      if (wanted.has(name)) continue;
      const file = path.join(dir, entry);
      const current = fs.readFileSync(file, 'utf8');
      if (classify(current).kind === 'foreign') continue;
      items.push({ kind: 'orphan', name, file, current, status: classify(current).kind === 'drift' ? 'orphan-drift' : 'orphan' });
    }
  }
  return items;
}

function fail(out, message) {
  out.err(message);
  return EXIT.invalid;
}

function loadOrFail(project, out) {
  const loaded = load(project);
  if (loaded.errors.length) {
    for (const error of loaded.errors) out.err(`error: ${error}`);
    return { code: EXIT.invalid };
  }
  return { loaded };
}

function missionSlug(options, project, env) {
  if (!options.mission) return null;
  if (options.mission !== 'current') return options.mission;
  const resolved = resolveMission(project, env);
  return resolved.mission;
}

function cmdCheck(project, options, out) {
  const { loaded, code } = loadOrFail(project, out);
  if (code) return code;
  const names = Object.keys(loaded.agents);
  if (options.json) out.log(JSON.stringify({ ok: true, agents: names.map((n) => `${PLUGIN}:${n}`) }));
  else out.log(`OK: ${names.length} agent(s): ${names.map((n) => `${PLUGIN}:${n}`).join(', ') || 'none'}`);
  return EXIT.ok;
}

// Project name for the run label: "project" of agents.json, else the repository's top folder (the same for every
// worktree), else the project folder.
function projectName(project, agent) {
  if (agent.project) return agent.project;
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: project, encoding: 'utf8' });
  if (!git.error && git.status === 0 && git.stdout.trim()) {
    const common = path.resolve(git.stdout.trim());
    return path.basename(path.basename(common) === '.git' ? path.dirname(common) : common.replace(/\.git$/, ''));
  }
  return path.basename(project);
}

function summary(agent, items) {
  const item = items && items.find((i) => i.kind === 'agent' && i.name === agent.name);
  const projectLabel = items ? projectName(items.project, agent) : agent.project;
  return {
    name: `${PLUGIN}:${agent.name}`,
    project: projectLabel,
    label: `${projectLabel} · ${SUMMARY}`,
    tier: agent.tier,
    model: agent.model,
    effort: agent.effort,
    tools: agent.tools,
    description: agent.description,
    file: item ? rel(items.project, item.file) : null,
    status: item ? item.status : null,
  };
}

function cmdList(project, options, out, env) {
  const { loaded, code } = loadOrFail(project, out);
  if (code) return code;
  const agents = applyMission(loaded, missionSlug(options, project, env));
  const items = plan(project, agents);
  items.project = project;
  const rows = Object.values(agents).map((agent) => summary(agent, items));
  if (options.json) out.log(JSON.stringify(rows, null, 2));
  else {
    for (const row of rows) out.log(`${row.name.padEnd(18)} ${row.tier.padEnd(9)} ${row.model.padEnd(18)} effort=${(row.effort || '-').padEnd(7)} ${row.status}`);
    if (rows.length) out.log(`run label (Agent tool "description"): ${rows[0].label}`);
  }
  return EXIT.ok;
}

function cmdShow(project, options, out, env) {
  const { loaded, code } = loadOrFail(project, out);
  if (code) return code;
  const name = options.positional[0];
  const agents = applyMission(loaded, missionSlug(options, project, env));
  if (!name || !agents[name]) return fail(out, `error: unknown agent "${name || ''}" (known: ${Object.keys(agents).join(', ')})`);
  out.log(render(agents[name]).trimEnd());
  return EXIT.ok;
}

function cmdSync(project, options, out, env) {
  const { loaded, code } = loadOrFail(project, out);
  if (code) return code;
  const slug = missionSlug(options, project, env);
  if (options.mission === 'current' && !slug) return fail(out, 'error: --mission current, but no current mission (start one with lsh-mission)');
  const agents = applyMission(loaded, slug);
  const items = plan(project, agents);
  let exit = EXIT.ok;
  const written = [];
  const removed = [];
  for (const item of items) {
    const label = rel(project, item.file);
    if (item.kind === 'orphan') {
      if (options.prune) {
        out.log(`${options.dryRun ? 'would remove' : 'removed'}  ${label}`);
        if (!options.dryRun) {
          fs.rmSync(item.file);
          removed.push(item.name);
        }
      } else out.log(`orphan    ${label} (not in agents.json; use --prune to remove)`);
      continue;
    }
    if (item.status === 'orphan-drift') {
      if (options.prune && options.force) {
        out.log(`${options.dryRun ? 'would remove' : 'removed'}  ${label} (edited by hand, kept as .user-backup)`);
        if (!options.dryRun) {
          fs.writeFileSync(`${item.file}.user-backup`, item.current);
          fs.rmSync(item.file);
          removed.push(item.name);
        }
      } else {
        out.log(`DRIFT     ${label} (generated file edited by hand, not in agents.json; needs --prune --force)`);
        if (options.prune) exit = EXIT.drift;
      }
      continue;
    }
    if (item.status === 'unchanged') {
      out.log(`unchanged ${label}`);
      continue;
    }
    if (item.status === 'CONFLICT') {
      out.log(`CONFLICT  ${label} (not generated by lsh-agents, never overwritten)`);
      exit = EXIT.drift;
      continue;
    }
    if (item.status === 'DRIFT' && !options.force) {
      out.log(`DRIFT     ${label} (generated file edited by hand; --force overwrites it and keeps .user-backup)`);
      if (options.dryRun) out.log(lineDiff(item.current, item.text));
      exit = EXIT.drift;
      continue;
    }
    out.log(`${options.dryRun ? 'would ' : ''}${item.status === 'new' ? 'create' : 'update'}   ${label}`);
    if (options.dryRun) out.log(lineDiff(item.current || '', item.text));
    else {
      if (item.status === 'DRIFT') fs.writeFileSync(`${item.file}.user-backup`, item.current);
      atomicWrite(item.file, item.text);
      written.push(item.name || label);
    }
  }
  if (!options.dryRun && (written.length || removed.length)) {
    try {
      appendEvent(eventsFile(project), {
        mission: slug,
        type: 'agents.sync',
        source: 'lsh-agents',
        agents: Object.values(agents).map((a) => ({ name: `${PLUGIN}:${a.name}`, tier: a.tier, model: a.model, effort: a.effort })),
        written: written.length,
        removed: removed.length,
      });
    } catch {
      // the journal is optional: a read-only .mission must not fail a sync
    }
  }
  return exit;
}

function claude(args) {
  const direct = spawnSync('claude', args, { encoding: 'utf8' });
  if (!direct.error) return direct;
  return spawnSync('claude', args, { encoding: 'utf8', shell: true });
}

function cmdInstall(project, options, out) {
  const { loaded, code } = loadOrFail(project, out);
  if (code) return code;
  if (!Object.keys(loaded.agents).length) return fail(out, 'error: no agents to install');
  const manifest = path.join(marketplaceDir(project), '.claude-plugin', 'marketplace.json');
  if (!fs.existsSync(manifest)) return fail(out, `error: ${rel(project, manifest)} missing: run "agents.js sync" first`);
  const scope = options.scope || 'local';
  if (!['local', 'project', 'user'].includes(scope)) return fail(out, `error: --scope must be local, project or user (got ${scope})`);
  const steps = [
    ['plugin', 'marketplace', 'add', marketplaceDir(project), '--scope', scope],
    ['plugin', 'install', `${PLUGIN}@${MARKETPLACE}`, '--scope', scope],
  ];
  if (options.dryRun) {
    for (const step of steps) out.log(`would run: claude ${step.map((s) => (/\s/.test(s) ? JSON.stringify(s) : s)).join(' ')}`);
    return EXIT.ok;
  }
  const listed = claude(['plugin', 'list', '--json']);
  if (listed.status === 0) {
    try {
      const other = JSON.parse(listed.stdout).filter((p) => p.id.startsWith(`${PLUGIN}@`) && p.id !== `${PLUGIN}@${MARKETPLACE}`);
      if (other.length) return fail(out, `error: a plugin named "${PLUGIN}" is already installed from another marketplace (${other.map((p) => p.id).join(', ')}); uninstall it first`);
    } catch {
      // unreadable list: let the install report its own error
    }
  }
  for (const step of steps) {
    const result = claude(step);
    if (result.error || result.status !== 0) return fail(out, `error: claude ${step.slice(0, 3).join(' ')} failed: ${(result.stderr || result.stdout || (result.error && result.error.message) || '').trim()}`);
    out.log((result.stdout || '').trim().split('\n').pop());
  }
  out.log(`Plugin ${PLUGIN}@${MARKETPLACE} is enabled (scope ${scope}). Start a new Claude Code session; agents appear as ${PLUGIN}:<name>.`);
  return EXIT.ok;
}

// Does the review run on a different model than the work it reviews?
function reviewCheck(requests) {
  const review = requests.filter((r) => r.agent === `${PLUGIN}:review`);
  const others = requests.filter((r) => r.agent !== `${PLUGIN}:review`);
  const facts = { review_requests: review.length, review_models: [...new Set(review.map((r) => r.model).filter(Boolean))].sort(), other_models: {} };
  for (const r of others) {
    if (!r.model) continue;
    const bucket = (facts.other_models[r.model] = facts.other_models[r.model] || new Set());
    bucket.add(r.agent || 'main');
  }
  for (const model of Object.keys(facts.other_models)) facts.other_models[model] = [...facts.other_models[model]].sort();
  const masked = others.filter((r) => r.agent === 'custom').length;
  const shared = facts.review_models.filter((model) => facts.other_models[model]);
  const warnings = [];
  if (!review.length) {
    return { ...facts, masked_requests: masked, warnings, verdict: masked ? 'review.unidentified' : 'review.none' };
  }
  for (const model of shared) warnings.push({ code: 'review.same_model', model, shared_with: facts.other_models[model] });
  return { ...facts, masked_requests: masked, warnings, verdict: warnings.length ? 'review.same_model' : 'review.independent' };
}

function cmdReviewCheck(project, options, out, env) {
  const slug = options.mission || resolveMission(project, env).mission;
  if (!slug) return fail(out, 'error: no mission: pass --mission <slug> or start one with lsh-mission');
  const { events } = options.events ? readEvents(options.events) : readProjectEvents(project);
  const { requests } = attributedRequests(events);
  const result = reviewCheck(requests.filter((r) => r.mission === slug));
  result.mission = slug;
  if (options.json) out.log(JSON.stringify(result, null, 2));
  else {
    out.log(`mission ${slug}: ${result.review_requests} request(s) by ${PLUGIN}:review, models ${result.review_models.join(', ') || 'none'}`);
    for (const [model, who] of Object.entries(result.other_models)) out.log(`  other requests on ${model}: ${who.join(', ')}`);
    if (result.verdict === 'review.none') out.log('no review ran in this mission: nothing to compare.');
    if (result.verdict === 'review.unidentified') out.log(`no ${PLUGIN}:review request found, but ${result.masked_requests} request(s) have a masked agent name ("custom"): set OTEL_LOG_TOOL_DETAILS=1 for the agent.`);
    if (result.verdict === 'review.independent') out.log('review model differs from every other model used in the mission.');
    for (const w of result.warnings) out.log(`warning review.same_model: ${PLUGIN}:review runs on ${w.model}, same as ${w.shared_with.join(', ')}. A review on the author's model is a weak check.`);
  }
  return result.verdict === 'review.same_model' && options.strict ? EXIT.drift : EXIT.ok;
}

function parseArgs(argv) {
  const options = { positional: [], dir: process.cwd() };
  const value = (i) => {
    if (i >= argv.length) throw new Error(`${argv[i - 1]} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') options.dir = value(++i);
    else if (arg === '--mission') options.mission = value(++i);
    else if (arg === '--scope') options.scope = value(++i);
    else if (arg === '--events') options.events = value(++i);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--prune') options.prune = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--json') options.json = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else options.positional.push(arg);
  }
  return options;
}

const USAGE = 'Usage: agents.js <check|list|show <name>|sync|install|review-check> [--dir <project>] [--mission <slug|current>] [--dry-run] [--prune] [--force] [--json] [--scope local|project|user] [--strict]';

function run(argv, env = process.env, out = { log: (m) => process.stdout.write(`${m}\n`), err: (m) => process.stderr.write(`${m}\n`) }) {
  let options;
  try {
    options = parseArgs(argv.slice(1));
  } catch (error) {
    out.err(`${error.message}\n${USAGE}`);
    return EXIT.invalid;
  }
  const project = path.resolve(options.dir);
  const commands = { check: cmdCheck, list: cmdList, show: cmdShow, sync: cmdSync, install: cmdInstall, 'review-check': cmdReviewCheck };
  const command = commands[argv[0]];
  if (!command) {
    out.err(USAGE);
    return EXIT.invalid;
  }
  return command(project, options, out, env);
}

if (require.main === module) {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; }); // reader closed early (| head): finish quietly, keep the exit code
  process.exit(run(process.argv.slice(2)));
}

module.exports = { run, validate, load, render, classify, findDuplicateKeys, reviewCheck, plan, applyMission, PLUGIN, MARKETPLACE, defaults };
