#!/usr/bin/env node
'use strict';
// Checks the Markdown files of the repository: every relative link or image points to a file or folder that exists,
// and no placeholder is left for the reader (the repository URL written as a placeholder, see PLACEHOLDERS).
//   node scripts/readme-check.js [dir]   (default: repository root; exit 1 with file:line on any problem)

const fs = require('node:fs');
const path = require('node:path');

// Built from parts so that this file does not match its own check.
const PLACEHOLDERS = new RegExp(['<this ' + 'repository>', '<repository' + '-url>', 'OWNER' + '/REPO'].join('|'));
const LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const HTML_SRC = /\b(?:src|href)="([^"]+)"/g;

function isExternal(target) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#') || target.startsWith('//');
}

// files: [{ path: 'docs/a.md', text }], paths: every file path of the tree (posix, relative).
function checkMarkdown(files, paths) {
  const known = new Set(paths);
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) known.add(parts.slice(0, i).join('/'));
  }
  const problems = [];
  for (const file of files.filter((f) => f.path.toLowerCase().endsWith('.md'))) {
    let fenced = false;
    file.text.split(/\r?\n/).forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced) return;
      if (PLACEHOLDERS.test(line)) problems.push({ id: 'placeholder', path: file.path, line: i + 1 });
      const targets = [...line.matchAll(LINK), ...line.matchAll(HTML_SRC)].map((m) => m[1]);
      for (const target of targets) {
        if (isExternal(target)) continue;
        const raw = target.split('#')[0].split('?')[0];
        if (!raw) continue;
        let clean = raw;
        try {
          clean = decodeURI(raw);
        } catch {}
        const resolved = path.posix.normalize(clean.startsWith('/') ? clean.slice(1) : path.posix.join(path.posix.dirname(file.path), clean)).replace(/\/$/, '');
        if (resolved.startsWith('..') || !known.has(resolved)) problems.push({ id: 'broken-link', path: file.path, line: i + 1, target });
      }
    });
  }
  return problems;
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function checkDir(dir) {
  const paths = walk(dir);
  const files = paths.filter((p) => p.toLowerCase().endsWith('.md')).map((p) => ({ path: p, text: fs.readFileSync(path.join(dir, p), 'utf8') }));
  return { markdown: files.length, problems: checkMarkdown(files, paths) };
}

module.exports = { checkMarkdown, checkDir };

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const { markdown, problems } = checkDir(dir);
  for (const p of problems) process.stdout.write(`${p.path}:${p.line}  ${p.id}${p.target ? `  ${p.target}` : ''}\n`);
  process.stdout.write(`readme-check: ${markdown} Markdown files, ${problems.length} problem(s)\n`);
  process.exitCode = problems.length ? 1 : 0;
}
