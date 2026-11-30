'use strict';
// #85: writing a secret into a file is refused (rules deny-secret-write-tools and deny-secret-write-shell).
// No real secret here: every fake value is built by concatenation, so the CI secret scan (gitleaks) never sees a
// whole key in this file. Protocol: .claude/skills/lsh-prove-hook.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadRules, decide, compileRules, RulesError } = require('../scripts/evaluate.js');
const { BUNDLED_RULES } = require('../scripts/rules.js');
const { redact } = require('../scripts/events.js');

const EVALUATE = path.join(__dirname, '..', 'scripts', 'evaluate.js');
const compiled = loadRules(BUNDLED_RULES);

const ALNUM = 'R7q2Zk9Wm4Tb8Vb3Nc6Hy1Pd5Fg0Js2Lw7Qe4Ua9Ic3Ot6Mr1Gn8Dh5';
const body = (n, chars = ALNUM) => chars.repeat(Math.ceil(n / chars.length)).slice(0, n);
const B64 = 'MIIEowIBAAKCAQEA7q2Zk9Wm4Tb8Vb3Nc6Hy1Pd5Fg0Js2Lw7Qe4Ua9Ic3Ot6Mr1Gn8Dh5+/';

const FAKE = {
  aws: 'AK' + 'IA' + body(16, 'Q3T7L5HR2611ZW8K'),
  awsSecret: 'aws_secret_access' + '_key = ' + body(40, ALNUM + '/+'),
  ghClassic: 'gh' + 'p_' + body(36),
  ghFine: 'github' + '_pat_' + body(22) + '_' + body(59),
  anthropic: 'sk' + '-ant-api03-' + body(93) + '-' + body(6),
  openai: 'sk' + '-proj-' + body(48),
  openaiLegacy: 'sk' + '-' + body(48),
  pem: '-----BEGIN RSA ' + 'PRIVATE KEY-----\n' + body(64, B64) + '\n' + body(64, B64) + '\n-----END RSA ' + 'PRIVATE KEY-----\n',
  pemOpenssh: '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\n' + body(70, B64) + '\n-----END OPENSSH ' + 'PRIVATE KEY-----\n',
};

// A piece of each fake value that must never reach the audit trail or the refusal message.
const MARKERS = [body(16, 'Q3T7L5HR2611ZW8K'), body(36), body(48), body(40, ALNUM + '/+'), body(64, B64)];

const run = (tool, input) => decide(compiled, tool, input);

test('#85 every fake secret format is refused when written by a file tool', () => {
  for (const [name, value] of Object.entries(FAKE)) {
    const result = run('Write', { file_path: 'src/config.js', content: `export const settings = {\n  id: '${value}',\n};\n` });
    assert.equal(result.decision, 'deny', name);
    assert.equal(result.rule, 'deny-secret-write-tools', name);
  }
});

test('#85 Edit, MultiEdit and NotebookEdit are judged on the new text', () => {
  assert.equal(run('Edit', { file_path: 'README.md', old_string: 'TODO', new_string: `token: ${FAKE.ghClassic}` }).decision, 'deny');
  assert.equal(run('MultiEdit', { file_path: 'a.js', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: FAKE.ghFine }] }).decision, 'deny');
  assert.equal(run('NotebookEdit', { notebook_path: 'n.ipynb', new_source: `client = Client("${FAKE.anthropic}")` }).decision, 'deny');
});

test('#85 the write tools of the other agents are judged on their content keys', () => {
  // Cursor Write {file_path, content}; Gemini write_file {file_path, content} and replace {new_string};
  // Antigravity write_file {Content} and edit_file {Replacement}; Codex apply_patch, the added lines.
  assert.equal(run('Write', { file_path: 'C:\\work\\proj\\b.txt', content: FAKE.aws }).decision, 'deny');
  assert.equal(run('write_file', { file_path: 'b.txt', content: FAKE.openai }).decision, 'deny');
  assert.equal(run('replace', { file_path: 'b.txt', old_string: 'x', new_string: FAKE.openai }).decision, 'deny');
  assert.equal(run('write_file', { file_path: 'b.txt', Content: FAKE.pem }).decision, 'deny');
  assert.equal(run('edit_file', { file_path: 'b.txt', Target: 'x', Replacement: FAKE.ghClassic }).decision, 'deny');
  const patch = `*** Begin Patch\n*** Add File: b.txt\n+const id = '${FAKE.aws}';\n*** End Patch`;
  assert.equal(run('apply_patch', { command: patch }).decision, 'deny');
});

test('#85 removing a secret is allowed: only the new text is judged', () => {
  assert.notEqual(run('Edit', { file_path: 'a.js', old_string: FAKE.ghClassic, new_string: 'process.env.GITHUB_TOKEN' }).decision, 'deny');
  const patch = `*** Begin Patch\n*** Update File: a.js\n@@\n-const id = '${FAKE.aws}';\n+const id = process.env.AWS_ACCESS_KEY_ID;\n*** End Patch`;
  assert.notEqual(run('apply_patch', { command: patch }).decision, 'deny');
});

test('#85 placeholders and documentation examples are not refused', () => {
  const samples = [
    'AK' + 'IAIOSFODNN7EXAMPLE',
    'aws_secret_access' + '_key = ' + 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY' + 'EXAMPLEKEY',
    'gh' + 'p_' + 'x'.repeat(36),
    'gh' + 'p_' + 'X'.repeat(36),
    'gh' + 'p_...',
    'github' + '_pat_' + 'x'.repeat(82),
    'sk' + '-ant-api03-your-key-here-' + 'x'.repeat(40),
    'sk' + '-your-openai-api-key-goes-here-in-this-placeholder',
    'sk' + '-proj-...',
    'sk' + '-proj-' + 'REDACTED'.repeat(6),
    'ANTHROPIC_API_KEY=sk' + '-ant-...',
    '-----BEGIN RSA ' + 'PRIVATE KEY-----\n...\n-----END RSA ' + 'PRIVATE KEY-----',
    '-----BEGIN ' + 'PRIVATE KEY-----\nMIIE...\n-----END ' + 'PRIVATE KEY-----',
    "if (line.startsWith('-----BEGIN " + "PRIVATE KEY-----')) return true;",
    'const key = process.env.OPENAI_API_KEY;',
    'Tokens look like ghp_ followed by 36 characters; fine-grained ones start with github_pat_.',
    'class="task-list-item-checkbox-container-with-long-name"',
  ];
  for (const content of samples) {
    const result = run('Write', { file_path: 'docs/setup.md', content });
    assert.notEqual(result.decision, 'deny', content);
  }
});

test('#85 rule files and their tests do not refuse themselves: patterns are not keys', () => {
  const files = [
    BUNDLED_RULES,
    path.join(__dirname, '..', 'scripts', 'events.js'),
    path.join(__dirname, '..', 'scripts', 'cases.json'),
    path.join(__dirname, '..', 'SKILL.md'),
    ...fs.readdirSync(path.join(__dirname, '..', 'references')).filter((f) => f.endsWith('.md')).map((f) => path.join(__dirname, '..', 'references', f)),
    __filename,
  ];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.notEqual(run('Write', { file_path: file, content }).decision, 'deny', file);
  }
});

test('#85 a shell command that writes a secret into a file is refused', () => {
  const commands = [
    `echo '${FAKE.ghClassic}' > config.txt`,
    `printf '%s\\n' "${FAKE.aws}" >> README.md`,
    `cat > key.pem <<'EOF'\n${FAKE.pem}EOF`,
    `echo ${FAKE.anthropic} | tee .env.example`,
    `sed -i "s/REPLACE_ME/${FAKE.openai}/" src/config.js`,
    `git commit -am "use ${FAKE.ghFine}"`,
    `powershell Set-Content config.js '${FAKE.aws}'`,
    `node -e "require('fs').writeFileSync('c.js', '${FAKE.openaiLegacy}')"`,
    `bash -c "echo ${FAKE.ghClassic} > f.txt"`,
    `python -c "open('c.py', 'w').write('${FAKE.openai}')"`,
  ];
  for (const command of commands) {
    const result = run('Bash', { command });
    assert.equal(result.decision, 'deny', command);
    assert.equal(result.rule, 'deny-secret-write-shell', command);
  }
});

test('#85 a shell command that uses a secret without writing a file is not refused by this rule', () => {
  const commands = [
    `gh secret set GH_PAT --body "${FAKE.ghFine}"`,
    `export OPENAI=${FAKE.openai}`,
    `curl -sS https://api.example.test -o /dev/null 2>&1 -H "x-id: ${FAKE.anthropic}"`,
    `echo ${FAKE.ghClassic} 2>/dev/null`,
    'grep -rn "ghp_" src',
    'git commit -m "refuse writing ghp_ and AKIA keys"',
    `echo '${'AK' + 'IAIOSFODNN7EXAMPLE'}' > docs/aws.md`,
  ];
  for (const command of commands) {
    const result = run('Bash', { command });
    assert.notEqual(result.rule, 'deny-secret-write-shell', command);
  }
});

test('#85 a .env file stays refused (tracked or not), by the secret file rules', () => {
  assert.equal(run('Bash', { command: 'git add -f .env' }).decision, 'deny');
  assert.equal(run('Bash', { command: 'git add .env.local' }).decision, 'deny');
  assert.equal(run('Write', { file_path: '.env', content: 'A=1' }).decision, 'deny');
});

test('#85 the content key is validated: a regex, alone, never with command or path', () => {
  const rule = (extra) => ({ version: 1, rules: [{ id: 'r', decision: 'deny', tool: 'Write', ...extra }] });
  assert.doesNotThrow(() => compileRules(rule({ content: 'x' })));
  assert.throws(() => compileRules(rule({ content: '(' })), RulesError);
  assert.throws(() => compileRules(rule({ content: 'x', path: 'y' })), RulesError);
  assert.throws(() => compileRules(rule({ content: 'x', command: 'y' })), RulesError);
  assert.throws(() => compileRules(rule({ content: 'x', quoted: 'ignore' })), RulesError);
});

test('#85 content is what a call writes: never a read, the raw command (heredoc body included) for a shell', () => {
  const rules = compileRules({ version: 1, rules: [{ id: 'all', decision: 'deny', tool: '.*', content: '[\\s\\S]*' }] });
  assert.equal(decide(rules, 'Read', { file_path: 'a.js' }).decision, 'defer');
  assert.equal(decide(rules, 'Grep', { pattern: 'x', path: 'src' }).decision, 'defer');
  assert.equal(decide(rules, 'Delete', { file_path: 'a.js' }).decision, 'defer');
  assert.equal(decide(rules, 'Write', { file_path: 'a.js', content: '' }).decision, 'deny');
  const body = compileRules({ version: 1, rules: [{ id: 'body', decision: 'deny', tool: 'Bash', content: 'heredoc-body-line' }] });
  assert.equal(decide(body, 'Bash', { command: "cat > a.txt <<'EOF'\nheredoc-body-line\nEOF" }).decision, 'deny');
  assert.equal(decide(body, 'Bash', { command: ['bash', '-lc', 'echo heredoc-body-line > a.txt'] }).decision, 'deny');
});

test('#85 the refusal and the audit trail never carry the secret (hook run end to end)', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-secret-write-'));
  try {
    fs.mkdirSync(path.join(project, '.leashr'));
    fs.copyFileSync(BUNDLED_RULES, path.join(project, '.leashr', 'rules.json'));
    const inputs = [
      { tool_name: 'Write', tool_input: { file_path: path.join(project, 'config.js'), content: `const id = '${FAKE.aws}';` } },
      { tool_name: 'Edit', tool_input: { file_path: 'README.md', old_string: 'x', new_string: FAKE.ghClassic } },
      { tool_name: 'Bash', tool_input: { command: `echo '${FAKE.ghClassic}' > config.txt` } },
      { tool_name: 'Bash', tool_input: { command: `cat > key.pem <<'EOF'\n${FAKE.pem}EOF` } },
      { tool_name: 'Bash', tool_input: { command: `echo "${FAKE.awsSecret}" >> settings.ini` } },
      { tool_name: 'Bash', tool_input: { command: `echo ${FAKE.anthropic} ${FAKE.ghFine} | tee notes.txt` } },
    ];
    const stderrs = [];
    for (const input of inputs) {
      const result = spawnSync(process.execPath, [EVALUATE, '--project', project], { input: JSON.stringify({ session_id: 's1', ...input }), encoding: 'utf8' });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /deny-secret-write-(?:tools|shell)/);
      stderrs.push(result.stderr);
    }
    const dir = path.join(project, '.mission', 'events');
    const raw = fs.readdirSync(dir).map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).join('');
    const events = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(events.length, inputs.length);
    assert.ok(events.every((event) => event.type === 'guard.denied'));
    assert.equal(events[0].target, path.join(project, 'config.js').replace(/\\/g, '/'), 'a file tool is audited by its path, not its content');
    for (const marker of MARKERS) {
      assert.ok(!raw.includes(marker), `audit leaks ${marker.slice(0, 6)}...`);
      assert.ok(!stderrs.join('').includes(marker), `refusal leaks ${marker.slice(0, 6)}...`);
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('#85 a rule without pattern still applies to a write call that has no path (review 28bd036, finding 4)', () => {
  const rules = compileRules({ version: 1, rules: [{ id: 'no-write', decision: 'deny', tool: 'Write' }] });
  assert.equal(decide(rules, 'Write', { content: 'x' }).decision, 'deny');
});

test('#85 redact masks private key blocks, AWS secret keys written with spaces and ASIA ids', () => {
  const asia = 'AS' + 'IA' + body(16, 'Q3T7L5HR2611ZW8K');
  assert.equal(run('Bash', { command: `echo '${asia}' > f.txt` }).rule, 'deny-secret-write-shell');
  for (const value of [FAKE.pem, FAKE.pemOpenssh, FAKE.awsSecret, `"${FAKE.awsSecret}"`, asia]) {
    const masked = redact(`echo "${value}" > f`, 10000);
    for (const marker of MARKERS) assert.ok(!masked.includes(marker), masked);
  }
});
