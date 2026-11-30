'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { render, defaults, reviewCheck } = require('../scripts/agents.js');
const { eventsFile } = require('../scripts/events.js');

const SKILL = path.join(__dirname, '..');
const SCRIPT = path.join(SKILL, 'scripts', 'agents.js');
const SKILLS = path.join(SKILL, '..');
const created = [];
test.after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

const FOUR = { version: 1, agents: { fast: { tier: 'fast' }, standard: { tier: 'standard' }, expert: { tier: 'expert' }, review: { tier: 'review' } } };

function project(config, { raw } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-agents-'));
  created.push(dir);
  if (config !== undefined) {
    fs.mkdirSync(path.join(dir, '.leashr'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.leashr', 'agents.json'), raw || JSON.stringify(config, null, 2));
  }
  return dir;
}

function cli(dir, args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args, '--dir', dir], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

const agentFile = (dir, name) => path.join(dir, '.leashr', 'marketplace', 'plugins', 'lsh', 'agents', `${name}.md`);
const read = (file) => fs.readFileSync(file, 'utf8');
const front = (text) => text.split('\n---\n')[0].replace(/^---\n/, '');

test('CA-01 sync writes the lsh plugin, its marketplace and four agents named without the prefix', () => {
  const dir = project(FOUR);
  const result = cli(dir, ['sync']);
  assert.equal(result.status, 0, result.err);
  const plugin = JSON.parse(read(path.join(dir, '.leashr', 'marketplace', 'plugins', 'lsh', '.claude-plugin', 'plugin.json')));
  assert.equal(plugin.name, 'lsh');
  const market = JSON.parse(read(path.join(dir, '.leashr', 'marketplace', '.claude-plugin', 'marketplace.json')));
  assert.equal(market.name, 'lsh-local');
  assert.equal(market.plugins[0].name, 'lsh');
  for (const name of ['fast', 'standard', 'expert', 'review']) {
    const text = read(agentFile(dir, name));
    assert.match(text, new RegExp(`^---\\nname: ${name}\\n`));
    assert.match(text, /\ndisallowedTools: Agent\n/);
  }
});

test('CA-03 tier defaults match the grid and no model is an alias', () => {
  const t = defaults.tiers;
  assert.deepEqual([t.fast.model, t.fast.effort], ['claude-haiku-5-5', null]);
  assert.deepEqual([t.standard.model, t.standard.effort], ['claude-sonnet-5-5', 'medium']);
  assert.deepEqual([t.expert.model, t.expert.effort], ['claude-opus-5-5', 'high']);
  assert.deepEqual([t.review.model, t.review.effort, t.review.tools], ['claude-opus-5-5', 'medium', ['Read', 'Grep', 'Glob', 'Bash']]);
  const dir = project(FOUR);
  cli(dir, ['sync']);
  const files = [path.join(SKILL, 'scripts', 'default-agents.json'), path.join(SKILL, 'SKILL.md'), ...fs.readdirSync(path.join(SKILL, 'references')).filter((f) => f.endsWith('.md')).map((f) => path.join(SKILL, 'references', f)), ...fs.readdirSync(path.dirname(agentFile(dir, 'x'))).map((f) => path.join(path.dirname(agentFile(dir, 'x')), f))];
  for (const file of files) {
    for (const line of read(file).split('\n')) {
      assert.ok(!/^\s*(?:"model":\s*"|model:\s*)(haiku|sonnet|opus|inherit)\b/.test(line), `${file}: alias in ${line}`);
    }
  }
  assert.match(read(agentFile(dir, 'fast')), /model: claude-haiku-5-5/);
  assert.ok(!/\neffort:/.test(read(agentFile(dir, 'fast'))), 'fast has no effort');
  assert.match(read(agentFile(dir, 'review')), /\neffort: medium\n/);
});

const REFUSALS = [
  ['a name with a colon', { 'a:b': { tier: 'fast' } }, 'agent "a:b"'],
  ['a name with a dot', { 'a.b': { tier: 'fast' } }, 'agent "a.b"'],
  ['a capital', { Lawyer: { tier: 'fast' } }, 'agent "Lawyer"'],
  ['a space', { 'a b': { tier: 'fast' } }, 'agent "a b"'],
  ['an unknown tier', { x: { tier: 'huge' } }, 'agent "x": tier "huge" is unknown'],
  ['an unknown field', { x: { tier: 'fast', modle: 'claude-haiku-5-5' } }, 'agent "x": unknown field "modle"'],
  ['a bad effort', { x: { tier: 'fast', effort: 'extreme' } }, 'agent "x": effort'],
  ['an alias model', { x: { tier: 'fast', model: 'haiku' } }, 'agent "x": model'],
  ['a non-claude model', { x: { tier: 'fast', model: 'gpt-5' } }, 'agent "x": model'],
  ['the Agent tool', { x: { tier: 'fast', tools: ['Read', 'Agent'] } }, 'agent "x": tools cannot include Agent'],
  ['a write tool on a review agent', { x: { tier: 'review', tools: ['Read', 'Write'] } }, 'agent "x": a review agent cannot have Write'],
  ['an instructions file outside the project', { x: { tier: 'fast', instructions: '@../secret.md' } }, 'agent "x": instructions file'],
];
for (const [title, agents, message] of REFUSALS) {
  test(`CA-04 check refuses ${title}`, () => {
    const dir = project({ version: 1, agents });
    const result = cli(dir, ['check']);
    assert.equal(result.status, 1);
    assert.ok(result.err.includes(message), result.err);
  });
}

test('CA-04 check refuses two agents with the same name, naming it', () => {
  const dir = project(undefined);
  fs.mkdirSync(path.join(dir, '.leashr'));
  fs.writeFileSync(path.join(dir, '.leashr', 'agents.json'), '{"version":1,"agents":{"dup":{"tier":"fast"},"dup":{"tier":"expert"}}}');
  const result = cli(dir, ['check']);
  assert.equal(result.status, 1);
  assert.match(result.err, /agent "dup": defined more than once/);
});

test('CA-05 free agents carry description, tools and instructions; absent fields come from the tier', () => {
  const dir = project({
    version: 1,
    agents: {
      lawyer: { tier: 'expert', description: 'Reviews a contract: risks, "quotes" and all.', instructions: 'You are a lawyer.', tools: ['Read', 'Grep', 'Glob'] },
      debugger: { tier: 'expert', effort: 'xhigh' },
    },
  });
  assert.equal(cli(dir, ['sync']).status, 0);
  const lawyer = read(agentFile(dir, 'lawyer'));
  assert.match(lawyer, /\nname: lawyer\n/);
  assert.match(lawyer, /\ndescription: "Reviews a contract: risks, \\"quotes\\" and all\."\n/);
  assert.match(lawyer, /\nmodel: claude-opus-5-5\neffort: high\ntools: Read, Grep, Glob\n/);
  assert.match(lawyer, /## Instructions\n\nYou are a lawyer\.\n/);
  assert.match(read(agentFile(dir, 'debugger')), /\neffort: xhigh\n/);
  const shown = cli(dir, ['show', 'lawyer']);
  assert.equal(shown.status, 0);
  assert.equal(shown.out, read(agentFile(dir, 'lawyer')));
});

test('instructions can come from a project file with @path', () => {
  const dir = project({ version: 1, agents: { lawyer: { tier: 'expert', instructions: '@docs/lawyer.md' } } });
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'lawyer.md'), 'From a file.');
  assert.equal(cli(dir, ['sync']).status, 0);
  assert.match(read(agentFile(dir, 'lawyer')), /From a file\./);
  fs.rmSync(path.join(dir, 'docs', 'lawyer.md'));
  assert.equal(cli(dir, ['check']).status, 1);
});

test('CA-06 sync is idempotent, dry-run writes nothing, drift and conflict are never overwritten silently', () => {
  const dir = project(FOUR);
  const dry = cli(dir, ['sync', '--dry-run']);
  assert.equal(dry.status, 0);
  assert.match(dry.out, /would create/);
  assert.match(dry.out, /^\+ /m);
  assert.ok(!fs.existsSync(path.join(dir, '.leashr', 'marketplace')));
  assert.equal(cli(dir, ['sync']).status, 0);
  const before = read(agentFile(dir, 'standard'));
  const again = cli(dir, ['sync']);
  assert.equal(again.status, 0);
  assert.ok(!/create|update/.test(again.out));
  assert.equal(read(agentFile(dir, 'standard')), before);

  const edited = before.replace('Do not launch', 'Please launch');
  fs.writeFileSync(agentFile(dir, 'standard'), edited);
  const drift = cli(dir, ['sync']);
  assert.equal(drift.status, 3);
  assert.match(drift.out, /DRIFT/);
  assert.equal(read(agentFile(dir, 'standard')), edited);
  const forced = cli(dir, ['sync', '--force']);
  assert.equal(forced.status, 0);
  assert.equal(read(agentFile(dir, 'standard')), before);
  assert.equal(read(`${agentFile(dir, 'standard')}.user-backup`), edited);

  const foreign = '---\nname: expert\ndescription: mine\n---\nHand written.\n';
  fs.writeFileSync(agentFile(dir, 'expert'), foreign);
  const conflict = cli(dir, ['sync', '--force']);
  assert.equal(conflict.status, 3);
  assert.match(conflict.out, /CONFLICT/);
  assert.equal(read(agentFile(dir, 'expert')), foreign);
});

test('CA-07 a removed agent is deleted only with --prune and only if generated', () => {
  const dir = project({ version: 1, agents: { fast: { tier: 'fast' }, lawyer: { tier: 'expert', description: 'x' } } });
  cli(dir, ['sync']);
  fs.writeFileSync(path.join(dir, '.leashr', 'agents.json'), JSON.stringify({ version: 1, agents: { fast: { tier: 'fast' } } }));
  fs.writeFileSync(agentFile(dir, 'mine'), '---\nname: mine\ndescription: hand written\n---\nMine.\n');
  const plain = cli(dir, ['sync']);
  assert.equal(plain.status, 0);
  assert.match(plain.out, /orphan .*lawyer\.md/);
  assert.ok(fs.existsSync(agentFile(dir, 'lawyer')));
  const dry = cli(dir, ['sync', '--prune', '--dry-run']);
  assert.match(dry.out, /would remove .*lawyer\.md/);
  assert.ok(fs.existsSync(agentFile(dir, 'lawyer')));
  assert.equal(cli(dir, ['sync', '--prune']).status, 0);
  assert.ok(!fs.existsSync(agentFile(dir, 'lawyer')));
  assert.ok(fs.existsSync(agentFile(dir, 'mine')), 'a file without the generation marker is never pruned');
});

test('CA-09 the review agent has no Edit, Write or NotebookEdit and no reference to other tool families', () => {
  const dir = project(FOUR);
  cli(dir, ['sync']);
  const text = read(agentFile(dir, 'review'));
  assert.match(text, /\ntools: Read, Grep, Glob, Bash\n/);
  for (const tool of ['Edit', 'Write', 'NotebookEdit']) assert.ok(!new RegExp(`\\btools:.*\\b${tool}\\b`).test(text));
  for (const file of [agentFile(dir, 'review'), path.join(SKILL, 'scripts', 'default-agents.json')]) assert.ok(!/flukx|\bhk\b|hk-|op1c/i.test(read(file)), file);
});

test('CA-12 an invalid agents.json fails check, sync and install, and writes nothing', () => {
  const cases = [
    ['broken JSON', undefined, '{"version": 1, "agents": '],
    ['unknown version', { version: 2, agents: { fast: { tier: 'fast' } } }],
    ['unknown field', { version: 1, agents: { fast: { tier: 'fast' }, bad: { tier: 'fast', nope: 1 } } }],
    ['unknown top-level field', { version: 1, agents: {}, extra: true }],
  ];
  for (const [title, config, raw] of cases) {
    const dir = project(config === undefined ? {} : config, { raw });
    for (const command of ['check', 'sync', 'install']) {
      const result = cli(dir, [command]);
      assert.equal(result.status, 1, `${title} ${command}`);
    }
    assert.ok(!fs.existsSync(path.join(dir, '.leashr', 'marketplace')), `${title}: nothing written`);
  }
  assert.equal(cli(project(undefined), ['check']).status, 1);
});

test('CA-12 the governance hooks never read agents.json', () => {
  for (const [skill, files] of [['lsh-rules', ['evaluate.js', 'rules.js']], ['lsh-cap', ['cap.js']]]) {
    for (const file of files) {
      const source = path.join(SKILLS, skill, 'scripts', file);
      if (fs.existsSync(source)) assert.ok(!/agents\.json/.test(read(source)), `${skill}/${file} must not read agents.json`);
    }
  }
});

test('missions override model and effort, only when asked', () => {
  const dir = project({ ...FOUR, missions: { 'billing-fix': { review: { model: 'claude-sonnet-5-5', effort: 'high' } } } });
  cli(dir, ['sync']);
  assert.match(read(agentFile(dir, 'review')), /model: claude-opus-5-5\neffort: medium/);
  assert.equal(cli(dir, ['sync', '--mission', 'billing-fix']).status, 0);
  assert.match(read(agentFile(dir, 'review')), /model: claude-sonnet-5-5\neffort: high/);
  assert.match(read(agentFile(dir, 'standard')), /model: claude-sonnet-5-5\neffort: medium/);
  const shown = cli(dir, ['show', 'review', '--mission', 'other']);
  assert.match(shown.out, /model: claude-opus-5-5/);

  fs.mkdirSync(path.join(dir, '.mission'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'billing-fix' }));
  assert.match(cli(dir, ['show', 'review', '--mission', 'current']).out, /model: claude-sonnet-5-5/);
  assert.equal(cli(dir, ['sync', '--mission', 'billing-fix']).status, 0, 'switching back and forth is an update, not drift');
});

test('invalid mission overrides are refused', () => {
  for (const missions of [{ m: { ghost: { model: 'claude-opus-5-5' } } }, { m: { review: { tier: 'fast' } } }, { m: { review: { model: 'opus' } } }, { 'Bad Slug': {} }]) {
    assert.equal(cli(project({ ...FOUR, missions }), ['check']).status, 1, JSON.stringify(missions));
  }
});

test('list --json is the call contract for third-party skills', () => {
  const dir = project(FOUR);
  assert.equal(cli(dir, ['list', '--json']).status, 0);
  cli(dir, ['sync']);
  const rows = JSON.parse(cli(dir, ['list', '--json']).out);
  assert.deepEqual(rows.map((r) => r.name), ['lsh:fast', 'lsh:standard', 'lsh:expert', 'lsh:review']);
  const standard = rows.find((r) => r.name === 'lsh:standard');
  assert.deepEqual(Object.keys(standard).sort(), ['description', 'effort', 'file', 'label', 'model', 'name', 'project', 'status', 'tier', 'tools']);
  assert.equal(standard.status, 'unchanged');
  assert.equal(standard.model, 'claude-sonnet-5-5');
});

test('D: list --json gives the run label <project> · <summary>; the project comes from agents.json, else the repository or folder name', () => {
  const named = project({ ...FOUR, project: 'leashr' });
  const rows = JSON.parse(cli(named, ['list', '--json']).out);
  assert.ok(rows.every((r) => r.project === 'leashr' && r.label === 'leashr · <summary>'));
  const unnamed = project(FOUR);
  const row = JSON.parse(cli(unnamed, ['list', '--json']).out)[0];
  assert.equal(row.project, path.basename(unnamed));
  assert.equal(row.label, `${path.basename(unnamed)} · <summary>`);
  const repo = project(FOUR);
  spawnSync('git', ['init', '-q', repo]);
  const worktree = path.join(repo, 'wt-folder');
  fs.mkdirSync(path.join(worktree, '.leashr'), { recursive: true });
  fs.writeFileSync(path.join(worktree, '.leashr', 'agents.json'), JSON.stringify(FOUR));
  assert.equal(JSON.parse(cli(worktree, ['list', '--json']).out)[0].project, path.basename(repo), 'a folder inside a repository takes the repository name');
  for (const bad of ['', 'a\nb', 'x'.repeat(61), 42]) assert.equal(cli(project({ ...FOUR, project: bad }), ['check']).status, 1, JSON.stringify(bad));
});

test('D: every generated agent opens its report with the label line; the project name is written only when agents.json sets it', () => {
  const named = project({ ...FOUR, project: 'leashr' });
  cli(named, ['sync']);
  for (const name of ['fast', 'standard', 'expert', 'review']) assert.match(read(agentFile(named, name)), /First line of your final report: `leashr · <what you did, at most 6 words>`/);
  const unnamed = project(FOUR);
  cli(unnamed, ['sync']);
  const text = read(agentFile(unnamed, 'standard'));
  assert.match(text, /First line of your final report: `<project> · <what you did, at most 6 words>`, where <project> is the name of the repository/);
  assert.ok(!text.includes(path.basename(unnamed)), 'no machine-dependent folder name in a versioned file');
});

test('B: lsh:fast has no effort of its own (it inherits the session effort), the other tiers pin theirs', () => {
  const dir = project(FOUR);
  cli(dir, ['sync']);
  assert.ok(!/\neffort:/.test(front(read(agentFile(dir, 'fast')))));
  for (const [name, effort] of [['standard', 'medium'], ['expert', 'high'], ['review', 'medium']]) assert.match(front(read(agentFile(dir, name))), new RegExp(`\\neffort: ${effort}(\\n|$)`));
  assert.equal(JSON.parse(cli(dir, ['list', '--json']).out)[0].effort, null);
  const pinned = project({ version: 1, agents: { fast: { tier: 'fast', effort: 'low' } } });
  cli(pinned, ['sync']);
  assert.match(front(read(agentFile(pinned, 'fast'))), /\neffort: low/);
});

test('install --dry-run prints the claude commands and writes nothing; it needs a prior sync', () => {
  const dir = project(FOUR);
  assert.equal(cli(dir, ['install']).status, 1);
  cli(dir, ['sync']);
  const dry = cli(dir, ['install', '--dry-run']);
  assert.equal(dry.status, 0);
  assert.match(dry.out, /would run: claude plugin marketplace add .*--scope local/);
  assert.match(dry.out, /would run: claude plugin install lsh@lsh-local --scope local/);
  assert.equal(cli(dir, ['install', '--dry-run', '--scope', 'galaxy']).status, 1);
});

test('sync records a journal event with names and models but never the instructions', () => {
  const dir = project({ version: 1, agents: { lawyer: { tier: 'expert', instructions: 'SECRET-INSTRUCTION-TEXT' } } });
  assert.equal(cli(dir, ['sync']).status, 0);
  const journal = read(eventsFile(dir));
  assert.match(journal, /"type":"agents.sync"/);
  assert.match(journal, /lsh:lawyer/);
  assert.ok(!journal.includes('SECRET-INSTRUCTION-TEXT'));
});

const req = (agent, model, mission = 'm') => ({ type: 'cost.request', mission, agent, model, session: 's', request_id: `${agent}-${model}-${Math.random()}` });

test('review-check warns when the review shares a model with the author, with exit 3 under --strict', () => {
  const dir = project(FOUR);
  fs.mkdirSync(path.join(dir, '.mission'));
  const write = (events) => fs.writeFileSync(path.join(dir, '.mission', 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  write([req('main', 'claude-opus-5-5'), req('lsh:review', 'claude-opus-5-5'), req('main', 'claude-haiku-5-5', 'other')]);
  const same = cli(dir, ['review-check', '--mission', 'm']);
  assert.equal(same.status, 0);
  assert.match(same.out, /warning review\.same_model: lsh:review runs on claude-opus-5-5, same as main/);
  assert.equal(cli(dir, ['review-check', '--mission', 'm', '--strict']).status, 3);

  write([req('main', 'claude-sonnet-5-5'), req('lsh:standard', 'claude-sonnet-5-5'), req('lsh:review', 'claude-opus-5-5')]);
  const different = cli(dir, ['review-check', '--mission', 'm', '--strict']);
  assert.equal(different.status, 0);
  assert.match(different.out, /differs from every other model/);

  write([req('main', 'claude-sonnet-5-5')]);
  const none = cli(dir, ['review-check', '--mission', 'm', '--strict']);
  assert.equal(none.status, 0);
  assert.match(none.out, /no review ran/);

  write([req('main', 'claude-sonnet-5-5'), req('custom', 'claude-opus-5-5')]);
  assert.match(cli(dir, ['review-check', '--mission', 'm']).out, /OTEL_LOG_TOOL_DETAILS=1/);
});

test('reviewCheck is pure and reads the mission from the current mission file', () => {
  assert.equal(reviewCheck([]).verdict, 'review.none');
  const dir = project(FOUR);
  fs.mkdirSync(path.join(dir, '.mission'));
  fs.writeFileSync(path.join(dir, '.mission', 'current.json'), JSON.stringify({ mission: 'cur' }));
  fs.writeFileSync(path.join(dir, '.mission', 'events.jsonl'), JSON.stringify(req('lsh:review', 'claude-opus-5-5', 'cur')) + '\n');
  assert.match(cli(dir, ['review-check']).out, /mission cur: 1 request/);
});

test('CA-13 the shared events.js is identical to the lsh-mission copy', () => {
  const read2 = (skill) => fs.readFileSync(path.join(SKILLS, skill, 'scripts', 'events.js'), 'utf8');
  assert.equal(read2('lsh-agents'), read2('lsh-mission'));
});

test('render is deterministic', () => {
  const agent = { name: 'x', tier: 'fast', description: 'd', model: 'claude-haiku-5-5', effort: null, tools: null, instructions: null };
  assert.equal(render(agent), render(agent));
  assert.ok(front(render(agent)).includes('name: x'));
});
