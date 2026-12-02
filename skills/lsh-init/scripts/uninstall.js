#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {
  RUNTIME, OPTIONAL_RUNTIME, contextHooks, advisorHooks, BIN, LEGACY_BIN, SESSION_START, GITIGNORE: INIT_GITIGNORE, GITATTRIBUTES, OVERLAY_RULES, STATUS_LINE, DEFAULT_RULES, InitError, readJson, json, slash, assertInside, writeAtomic, lineDiff, runtimeHash, loadKnownRuntime, isOurStatusLine,
} = require('./init.js');

const OPTIONAL_COMMANDS = [...contextHooks(), ...contextHooks({ autoResume: true }), ...advisorHooks()].flatMap(([, group]) => group.hooks.map((hook) => hook.command));
// The commands of this version and of the versions before 0.1.11 (plain "node ...", see init.js migrateHooks).
const OUR_COMMANDS = new Set([
  ...[BIN, LEGACY_BIN].flatMap((bin) => [bin('evaluate.js'), `${bin('cap.js')} guard`, `${bin('cap.js')} prompt`, `${bin('learn.js')} record`, `${bin('mission.js')} session-start`, bin('hook.js')]),
  SESSION_START,
  ...OPTIONAL_COMMANDS,
  ...OPTIONAL_COMMANDS.map((command) => command.replace(/^.*\|\| exit 0; /, '')),
]);
const GITIGNORE = ['state/\n', 'state/\n*.user-backup\n', INIT_GITIGNORE];
// The cap statusLine runs cap.js (through statusline.sh), which requires ./events.js: they stay while that statusLine stays.
const CAP_RUNTIME = new Set(['cap.js', 'events.js', 'statusline.sh']);
const lf = (text) => text.replace(/\r\n/g, '\n');
const isOurHook = (hook) => Boolean(hook) && typeof hook.command === 'string' && OUR_COMMANDS.has(slash(hook.command));

function restoreStatusLine(settings, chainFile) {
  if (!isOurStatusLine(settings.statusLine)) return { kept: Boolean(settings.statusLine) };
  if (!fs.existsSync(chainFile)) {
    delete settings.statusLine;
    return { removed: true };
  }
  let chain;
  try {
    chain = JSON.parse(fs.readFileSync(chainFile, 'utf8'));
  } catch {
    return { conflict: `${slash(path.basename(chainFile))} is not valid JSON, so the original statusLine cannot be restored; statusLine left as it is` };
  }
  if (chain && chain.from === '.claude/settings.json') {
    const saved = chain.statusLine && typeof chain.statusLine === 'object'
      ? chain.statusLine
      : { type: 'command', command: chain.command };
    if (saved.command !== chain.command) {
      return { conflict: `${slash(path.basename(chainFile))}: the saved statusLine runs another command than the chained one, so it is not restored; statusLine left as it is` };
    }
    settings.statusLine = saved;
    return { restored: true };
  }
  delete settings.statusLine;
  return { removed: true };
}

// Pure function over a parsed settings object: removes what init added and nothing else.
function removeFromSettings(settings, chainFile) {
  const out = JSON.parse(JSON.stringify(settings));
  const notes = [];
  let conflict = null;
  if (out.hooks !== undefined) {
    if (!out.hooks || typeof out.hooks !== 'object' || Array.isArray(out.hooks)) throw new InitError('"hooks" in settings is not an object.');
    let removedHooks = 0;
    for (const event of Object.keys(out.hooks)) {
      if (!Array.isArray(out.hooks[event])) continue;
      let touched = false;
      out.hooks[event] = out.hooks[event].filter((group) => {
        if (!group || !Array.isArray(group.hooks)) return true;
        const kept = group.hooks.filter((hook) => !isOurHook(hook));
        if (kept.length === group.hooks.length) return true;
        removedHooks += group.hooks.length - kept.length;
        touched = true;
        group.hooks = kept;
        return kept.length > 0;
      });
      if (touched && out.hooks[event].length === 0) delete out.hooks[event];
    }
    if (removedHooks) notes.push(`${removedHooks} hook${removedHooks > 1 ? 's' : ''}`);
    if (removedHooks && Object.keys(out.hooks).length === 0) delete out.hooks;
  }
  const status = restoreStatusLine(out, chainFile);
  if (status.restored) notes.push('statusLine restored');
  if (status.removed) notes.push('statusLine');
  if (status.conflict) conflict = status.conflict;
  return { settings: out, notes, conflict, changed: JSON.stringify(out) !== JSON.stringify(settings) };
}

function uninstallPlan(root, { purgeAudit }) {
  const plan = [];
  const removed = new Set();
  const remove = (step) => {
    plan.push(step);
    removed.add(step.file);
  };
  const at = (...parts) => path.join(root, ...parts);
  const leashr = at('.leashr');
  const mission = at('.mission');

  let capStillUsed = false;
  const settingsFile = at('.claude', 'settings.json');
  const current = readJson(settingsFile);
  if (current.exists) {
    const result = removeFromSettings(current.data, at('.leashr', 'statusline-chain.json'));
    if (!result.changed) plan.push({ kind: 'same', file: settingsFile });
    else if (Object.keys(result.settings).length === 0) remove({ kind: 'delete', file: settingsFile, previous: current.text, content: '', note: `removed: ${result.notes.join(', ')}; nothing else was in the file` });
    else plan.push({ kind: 'write', file: settingsFile, previous: current.text, content: json(result.settings), diff: true, note: `removed: ${result.notes.join(', ')}` });
    if (result.conflict) plan.push({ kind: 'conflict', file: at('.leashr', 'statusline-chain.json'), note: result.conflict });
    capStillUsed = Boolean(result.conflict);
  }

  const known = loadKnownRuntime();
  for (const item of [...RUNTIME, ...OPTIONAL_RUNTIME]) {
    const file = at(item.to);
    if (!fs.existsSync(file)) continue;
    if (capStillUsed && CAP_RUNTIME.has(path.basename(item.to))) {
      plan.push({ kind: 'keep', file, note: 'still run by the statusLine that was kept' });
      continue;
    }
    const previous = fs.readFileSync(file, 'utf8');
    const shipped = runtimeHash(fs.readFileSync(item.from, 'utf8')) === runtimeHash(previous);
    if (shipped || (known[path.basename(item.to)] || []).includes(runtimeHash(previous))) remove({ kind: 'delete', file });
    else plan.push({ kind: 'conflict', file, note: 'not a version Leashr shipped (modified?); kept' });
  }

  const rules = at('.leashr', 'rules.json');
  if (fs.existsSync(rules)) {
    if (lf(fs.readFileSync(rules, 'utf8')) === lf(fs.readFileSync(DEFAULT_RULES, 'utf8'))) remove({ kind: 'delete', file: rules, note: 'identical to the default rules' });
    else if (lf(fs.readFileSync(rules, 'utf8')) === OVERLAY_RULES) remove({ kind: 'delete', file: rules, note: 'no rule of your own' });
    else plan.push({ kind: 'keep', file: rules, note: 'yours (differs from the default rules)' });
  }
  const gitignore = at('.leashr', '.gitignore');
  if (fs.existsSync(gitignore)) {
    if (GITIGNORE.includes(lf(fs.readFileSync(gitignore, 'utf8')))) remove({ kind: 'delete', file: gitignore });
    else plan.push({ kind: 'keep', file: gitignore, note: 'not the file init wrote' });
  }
  const attributes = at('.leashr', '.gitattributes');
  if (fs.existsSync(attributes)) {
    if (lf(fs.readFileSync(attributes, 'utf8')) === GITATTRIBUTES) remove({ kind: 'delete', file: attributes });
    else plan.push({ kind: 'keep', file: attributes, note: 'not the file init wrote' });
  }
  const chain = at('.leashr', 'statusline-chain.json');
  if (fs.existsSync(chain) && !plan.some((step) => step.file === chain)) remove({ kind: 'delete', file: chain });
  const state = at('.leashr', 'state');
  if (fs.existsSync(state)) remove({ kind: 'delete', file: state, tree: true, note: 'runtime state' });
  for (const name of ['cap.json', 'kill.json', 'learn.json', 'advisor.json']) {
    if (fs.existsSync(at('.leashr', name))) plan.push({ kind: 'keep', file: at('.leashr', name), note: 'your setting; delete it by hand if you want it gone' });
  }

  const events = at('.mission', 'events');
  if (fs.existsSync(events)) {
    if (purgeAudit) remove({ kind: 'delete', file: events, tree: true, note: 'audit journal, --purge-audit' });
    else plan.push({ kind: 'keep', file: events, note: 'audit journal kept; --purge-audit removes it' });
  }

  const emptiable = (dir) => fs.readdirSync(dir).every((name) => removed.has(path.join(dir, name)));
  for (const dir of [at('.leashr', 'bin'), leashr, mission, at('.claude')]) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() && emptiable(dir)) remove({ kind: 'rmdir', file: dir });
  }
  return plan;
}

function uninstall({ target, dryRun = false, purgeAudit = false }) {
  if (!target) throw new InitError('--target <dir> is required.');
  const root = path.resolve(target);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new InitError(`Target is not an existing directory: ${root}`);
  const plan = uninstallPlan(root, { purgeAudit });
  for (const step of plan) assertInside(root, step.file);
  const lines = [`Leashr uninstall -> ${slash(root)}${dryRun ? ' [dry run]' : ''}`];
  const labels = { write: 'update', delete: 'delete', rmdir: 'delete', same: 'unchanged', keep: 'kept', conflict: 'CONFLICT' };
  for (const step of plan) {
    const isDir = step.kind === 'rmdir' || step.tree;
    lines.push(`  ${labels[step.kind].padEnd(9)} ${slash(path.relative(root, step.file))}${isDir ? '/' : ''}${step.note ? `  (${step.note})` : ''}`);
  }
  if (!plan.length) lines.push('  nothing to remove');
  if (dryRun) {
    for (const step of plan.filter((s) => s.previous !== undefined)) {
      const rel = slash(path.relative(root, step.file));
      lines.push('', `--- ${rel} (current)`, `+++ ${rel} (planned${step.kind === 'delete' ? ': file removed' : ''})`);
      lines.push(...(step.kind === 'delete' ? lf(step.previous).replace(/\n$/, '').split('\n').map((l) => `- ${l}`) : lineDiff(step.previous, step.content)));
    }
    lines.push('', 'Dry run: nothing was written.');
  } else {
    for (const step of plan) {
      if (step.kind === 'write') writeAtomic(step.file, step.content);
      else if (step.kind === 'delete') fs.rmSync(step.file, { recursive: Boolean(step.tree), force: true });
      else if (step.kind === 'rmdir') fs.rmdirSync(step.file);
    }
  }
  const conflicts = plan.filter((s) => s.kind === 'conflict').length;
  if (conflicts && !dryRun) lines.push('', `Exit code 3: everything else Leashr added was removed or kept as listed, but ${conflicts} item${conflicts > 1 ? 's were' : ' was'} left untouched (see CONFLICT above). Resolve ${conflicts > 1 ? 'them' : 'it'} and re-run, or accept it as is.`);
  if (!conflicts && !dryRun && plan.some((s) => s.kind !== 'same')) lines.push('', 'Done: only what Leashr added was removed, your own hooks, rules and settings are untouched. Restart Claude Code in the project to unload the hooks.');
  return { plan, conflicts, text: `${lines.join('\n')}\n` };
}

function parseArgs(argv) {
  const options = { target: null, dryRun: false, purgeAudit: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') options.target = argv[++i];
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--purge-audit') options.purgeAudit = true;
    else throw new InitError(`Unknown option: ${arg}`);
  }
  return options;
}

function main() {
  process.stdout.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
  try {
    const result = uninstall(parseArgs(process.argv.slice(2)));
    process.stdout.write(result.text);
    process.exit(result.conflicts ? 3 : 0);
  } catch (error) {
    if (!(error instanceof InitError)) throw error;
    process.stderr.write(`${error.message}\nUsage: uninstall.js --target <dir> [--dry-run] [--purge-audit]\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { uninstall, parseArgs, removeFromSettings, STATUS_LINE };
