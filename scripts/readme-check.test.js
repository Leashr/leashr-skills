'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkMarkdown } = require('./readme-check.js');

const md = (p, text) => ({ path: p, text });
const ids = (problems) => problems.map((p) => `${p.id}:${p.path}:${p.line}`);

test('relative links and images resolve to files or folders of the tree', () => {
  const paths = ['README.md', 'LICENSE', 'docs/threat-model.md', 'docs/assets/banner.png', 'skills/lsh-rules/SKILL.md'];
  const files = [
    md('README.md', '[license](LICENSE) [model](docs/threat-model.md#scope) ![b](docs/assets/banner.png) [skills](skills/) [top](#install)'),
    md('docs/threat-model.md', 'See [readme](../README.md) and [rules](../skills/lsh-rules/SKILL.md "title").'),
  ];
  assert.deepEqual(checkMarkdown(files, paths), []);
});

test('a missing target, an escape above the root and a broken HTML src are reported with file and line', () => {
  const paths = ['README.md', 'docs/a.md'];
  const files = [md('README.md', 'ok\n[conventions](CLAUDE.md)\n<img src="docs/assets/banner.png">'), md('docs/a.md', '[up](../../outside.md)')];
  assert.deepEqual(ids(checkMarkdown(files, paths)), ['broken-link:README.md:2', 'broken-link:README.md:3', 'broken-link:docs/a.md:1']);
});

test('external links, anchors and fenced code are ignored', () => {
  const files = [md('README.md', '[site](https://example.com) [mail](mailto:a@example.com) [x](#here)\n```sh\n[not a link](missing.md)\n```')];
  assert.deepEqual(checkMarkdown(files, ['README.md']), []);
});

test('a placeholder left for the repository URL is reported', () => {
  const placeholder = ['<this ', 'repository>'].join('');
  const owner = ['OWNER', '/REPO'].join('');
  const files = [md('README.md', `git clone ${placeholder}\n`), md('CONTRIBUTING.md', `https://github.com/${owner}.git`)];
  assert.deepEqual(ids(checkMarkdown(files, ['README.md', 'CONTRIBUTING.md'])), ['placeholder:README.md:1', 'placeholder:CONTRIBUTING.md:1']);
});

test('CLI exits 1 on a broken link and 0 once fixed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-check-'));
  try {
    fs.writeFileSync(path.join(dir, 'README.md'), '[guide](docs/guide.md)\n');
    const run = () => spawnSync(process.execPath, [path.join(__dirname, 'readme-check.js'), dir], { encoding: 'utf8' });
    const broken = run();
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /README\.md:1 {2}broken-link {2}docs\/guide\.md/);
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Guide\n');
    assert.equal(run().status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
