#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
// Loaded without throwing: a missing or broken events.js next to the installed hook must still give a refusal in the
// agent's own format (see evaluateHook), not a crash that Codex would not enforce.
let eventsModule;
try {
  eventsModule = require('./events.js');
} catch (error) {
  eventsModule = { error: error.message.split('\n')[0] };
}

const RANK = { allow: 0, defer: 1, ask: 2, deny: 3 };
const RULE_DECISIONS = ['allow', 'ask', 'deny'];
const RULE_KEYS = ['id', 'decision', 'tool', 'agent', 'command', 'path', 'content', 'reason', 'quoted', 'flags', 'auto', 'title'];
const MODES = ['default', 'autopilot'];
const JUDGE_KEYS = ['model', 'timeout_ms', 'url'];
const QUOTED_MODES = ['match', 'ignore'];
const EVENT_TYPES = { allow: 'guard.allowed', defer: 'guard.deferred', ask: 'guard.asked', deny: 'guard.denied' };
const DEFAULT_STDIN_TIMEOUT_MS = 3000;

class RulesError extends Error {}

function compilePattern(pattern, label, anchored, flags = '') {
  if (typeof pattern !== 'string' || !pattern) throw new RulesError(`${label} must be a non-empty string`);
  try {
    return new RegExp(anchored ? `^(?:${pattern})$` : pattern, flags);
  } catch (error) {
    throw new RulesError(`${label} is not a valid regular expression: ${error.message}`);
  }
}

function compileRules(data) {
  if (!data || typeof data !== 'object' || data.version !== 1) throw new RulesError('rules file must contain "version": 1');
  const fallback = data.default === undefined ? 'defer' : data.default;
  if (!(fallback in RANK)) throw new RulesError('"default" must be one of allow, defer, ask, deny');
  if (!Array.isArray(data.rules)) throw new RulesError('"rules" must be an array');
  if (data.mode !== undefined && !MODES.includes(data.mode)) throw new RulesError('"mode" must be "default" or "autopilot"');
  if (data.judge !== undefined) {
    if (!data.judge || typeof data.judge !== 'object' || Array.isArray(data.judge)) throw new RulesError('"judge" must be an object');
    for (const key of Object.keys(data.judge)) if (!JUDGE_KEYS.includes(key)) throw new RulesError(`"judge": unknown key "${key}"`);
    if (typeof data.judge.model !== 'string' || !data.judge.model) throw new RulesError('"judge" needs a "model"');
  }
  const seen = new Set();
  const rules = data.rules.map((rule, index) => {
    const label = `rule #${index + 1}`;
    if (!rule || typeof rule !== 'object') throw new RulesError(`${label} must be an object`);
    for (const key of Object.keys(rule)) {
      if (!RULE_KEYS.includes(key)) throw new RulesError(`${label}: unknown key "${key}"`);
    }
    if (typeof rule.id !== 'string' || !rule.id) throw new RulesError(`${label}: "id" is required`);
    if (seen.has(rule.id)) throw new RulesError(`${label}: duplicate id "${rule.id}"`);
    seen.add(rule.id);
    if (!RULE_DECISIONS.includes(rule.decision)) throw new RulesError(`rule ${rule.id}: "decision" must be allow, ask or deny`);
    if ([rule.command, rule.path, rule.content].filter((value) => value !== undefined).length > 1) throw new RulesError(`rule ${rule.id}: use only one of "command", "path" and "content"`);
    if (rule.quoted !== undefined && !QUOTED_MODES.includes(rule.quoted)) throw new RulesError(`rule ${rule.id}: "quoted" must be "match" (default) or "ignore"`);
    if (rule.flags !== undefined && rule.flags !== 'i') throw new RulesError(`rule ${rule.id}: "flags" can only be "i" (case-insensitive)`);
    if (rule.auto !== undefined && (rule.auto !== 'defer' || rule.decision !== 'ask')) throw new RulesError(`rule ${rule.id}: "auto" can only be "defer", on an ask rule`);
    if (rule.quoted !== undefined && rule.command === undefined) throw new RulesError(`rule ${rule.id}: "quoted" only applies to a "command" rule`);
    if (rule.title !== undefined && (typeof rule.title !== 'string' || !rule.title)) throw new RulesError(`rule ${rule.id}: "title" must be a non-empty string`);
    return {
      id: rule.id,
      title: rule.title,
      decision: rule.decision,
      human: rule.decision === 'ask' && rule.auto !== 'defer',
      reason: typeof rule.reason === 'string' ? rule.reason : '',
      tool: compilePattern(rule.tool, `rule ${rule.id}: "tool"`, true),
      agent: rule.agent === undefined ? null : compilePattern(rule.agent, `rule ${rule.id}: "agent"`, true),
      quoted: rule.quoted || 'match',
      command: rule.command === undefined ? null : compilePattern(rule.command, `rule ${rule.id}: "command"`, false, rule.flags || ''),
      path: rule.path === undefined ? null : compilePattern(rule.path, `rule ${rule.id}: "path"`, false, rule.flags || ''),
      content: rule.content === undefined ? null : compilePattern(rule.content, `rule ${rule.id}: "content"`, false, rule.flags || ''),
    };
  });
  return { default: fallback, rules, mode: data.mode || 'default', judge: data.judge || null };
}

// Autopilot ("mode": "autopilot" in rules.json): what no rule settles, and the asks marked "auto": "defer", are judged
// by their effect (effect.js, loaded only in this mode). Deny and human asks are never touched.
function applyAutopilot(compiled, result, payload, format, project, env) {
  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const { kind } = normalizeTool(payload.tool_name);
  const [command] = commandsOf(toolInput);
  let effect;
  try {
    effect = require('./effect.js');
  } catch (error) {
    throw new RulesError(`"mode": "autopilot" needs effect.js next to evaluate.js (run lsh-init with --autopilot): ${error.message.split('\n')[0]}`);
  }
  return effect.autopilot(result, {
    toolName: payload.tool_name,
    kind,
    command: command ? command.text : undefined,
    paths: pathsOf(toolInput, kind),
    project,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
    env,
    permissionMode: payload.permission_mode,
    format,
    judge: compiled.judge,
    rules: compiled.rules,
  });
}

function loadRules(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    throw new RulesError(`rules file not readable: ${file}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new RulesError(`rules file is not valid JSON: ${error.message}`);
  }
  return compileRules(resolveRulesData(data, file));
}

// A project's rules.json holds only the user's own rules when it has "extends": "leashr-defaults": the default rules
// are read from bin/default-rules.json next to it (.leashr/bin/, replaced by --update-runtime), a user rule with the id
// of a default replaces it, "disabled" lists defaults the user removed. A file without "extends" is complete as it is.
const EXTENDS = 'leashr-defaults';

function resolveRulesData(data, file) {
  if (!data || typeof data !== 'object' || data.extends === undefined) return data;
  const defaultsFile = path.join(path.dirname(file), 'bin', 'default-rules.json');
  let base;
  try {
    base = JSON.parse(fs.readFileSync(defaultsFile, 'utf8'));
  } catch (error) {
    throw new RulesError(`default rules not readable (${defaultsFile}): ${error.message.split('\n')[0]}`);
  }
  return mergeOverlay(data, base, defaultsFile);
}

function mergeOverlay(data, base, label = 'default rules') {
  if (data.extends !== EXTENDS) throw new RulesError(`"extends" can only be "${EXTENDS}"`);
  if (data.disabled !== undefined && (!Array.isArray(data.disabled) || data.disabled.some((id) => typeof id !== 'string'))) throw new RulesError('"disabled" must be an array of rule ids');
  if (!Array.isArray(data.rules)) throw new RulesError('"rules" must be an array');
  if (!base || !Array.isArray(base.rules) || base.extends !== undefined) throw new RulesError(`${label} are not a complete rules file`);
  const disabled = new Set(data.disabled || []);
  const own = new Map(data.rules.map((rule) => [rule && rule.id, rule]));
  const rules = base.rules.filter((rule) => !disabled.has(rule.id) || own.has(rule.id)).map((rule) => (own.has(rule.id) ? own.get(rule.id) : rule));
  const defaultIds = new Set(base.rules.map((rule) => rule.id));
  for (const rule of data.rules) if (!(rule && defaultIds.has(rule.id))) rules.push(rule);
  const { extends: _, disabled: __, ...settings } = data;
  return { ...base, ...settings, version: data.version, rules };
}

// Code that a wrapper runs from a quoted argument: bash -c '...', su -c, cmd /c, eval "...", ssh host "...", and the
// code of an interpreter (node -e, python -c, powershell -Command). In an interpreter's code a quoted string can
// itself be a command (os.system('rm -rf ~')), so that code is never masked.
// bash, sh, ... and the interpreters are read by walking the flags one token at a time (linear), not by one
// regular expression with nested quantifiers (exponential on a long run of flags).
const SHELL_WRAPPERS = /\b(?:bash|sh|zsh|dash|ksh|cmd|su)(?:\.exe)?(?=\s)/gi;
const CODE_WRAPPERS = /\b(?:pwsh|powershell|python3?|node|nodejs|perl|ruby|php)(?:\.exe)?(?=\s)/gi;
const WRAPPER_CODE_FLAG = /^[-/](?:[a-zA-Z]*[cer]|command|eval)$/i;
const WRAPPER_FLAG = /^(?:--?[\w-]+|[/]\w+)$/;
const WRAPPER_ARG_FLAG = /^[-+][oO]$/;
const TOKEN = /\s+(\S+)/y;
const QUOTE = /\s+(["'])/y;

// After the flag that takes the code, other flags and "--" may come before it (bash -c -- 'code', sh -c -x 'code').
function wrapperCodes(text, pattern, shell) {
  const codes = [];
  for (const match of text.matchAll(pattern)) {
    let pos = match.index + match[0].length;
    let wantCode = false;
    for (;;) {
      TOKEN.lastIndex = pos;
      const token = TOKEN.exec(text);
      if (!token) break;
      pos = TOKEN.lastIndex;
      if (WRAPPER_CODE_FLAG.test(token[1])) wantCode = true;
      else if (shell && WRAPPER_ARG_FLAG.test(token[1])) {
        TOKEN.lastIndex = pos;
        const arg = TOKEN.exec(text);
        if (!arg) break;
        pos = TOKEN.lastIndex;
      } else if (!WRAPPER_FLAG.test(token[1])) break;
      if (wantCode) {
        QUOTE.lastIndex = pos;
        const quote = QUOTE.exec(text);
        if (quote) {
          const start = QUOTE.lastIndex;
          const end = text.indexOf(quote[1], start);
          if (end >= 0) codes.push(text.slice(start, end));
          if (quote[1] === '"') {
            const closing = closeQuote(text, start - 1);
            if (closing > 0) {
              const code = text.slice(start, closing).replace(/\\(["\\])/g, '$1');
              codes.push(code);
              if (/^"[\s\S]*"$/.test(code)) codes.push(code.slice(1, -1));
            }
          }
          break;
        }
      }
    }
  }
  return codes;
}

const EVAL_QUOTED = /\beval\s+(?:--\s+)?(["'])/g;

function evalCodes(text) {
  const codes = [];
  for (const match of text.matchAll(EVAL_QUOTED)) {
    const start = match.index + match[0].length;
    const end = text.indexOf(match[1], start);
    if (end >= 0) codes.push(text.slice(start, end));
  }
  return codes;
}

const EXECUTORS = [
  { unmasked: false, pattern: /\bssh(?:\.exe)?\s+(?:-\S+\s+(?:[^\s'"-]\S*\s+)?)*[^\s'"-]\S*\s+(["'])([\s\S]*?)\1/g },
];
const SUBSHELL = /\$\(([^()]*)\)|`([^`]*)`/g;
const PREFIX = /^(?:(?:sudo|command|exec|nohup|time|env|eval)\s+(?:-\S+\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/;
// A heredoc that feeds a shell or an interpreter is code; any other (cat, git commit -m "$(cat <<EOF ...)") is text.
// Read header by header: a regular expression with a lazy body re-scans the rest of the text for every header that has
// no terminator (quadratic). The terminator lines are listed once, so the whole text is read in linear time, with no limit.
// The header does not read up to the end of its line either (many "<<a" on one line was quadratic): the next newline is
// searched once and reused while it is ahead.
const HEREDOC_HEAD = /<<-?[ \t]*(["']?)([A-Za-z_][\w-]*)\1/g;
const HEREDOC_TERMINATOR = /^[ \t]*([A-Za-z_][\w-]*)[ \t]*$/gm;
const HEREDOC_RUNS_CODE = /\b(?:bash|sh|zsh|dash|ksh|python3?|node|perl|ruby|php|psql|mysql|sqlite3|powershell|pwsh)\b/;
// cat <<EOF | bash: the body is piped to a shell or an interpreter on the rest of the header line.
const PIPED_TO_CODE = /\|&?[ \t]*(?:sudo[ \t]+)?(?:[\w.\\/-]*[\\/])?(?:bash|sh|zsh|dash|ksh|python[\d.]*|node|nodejs|perl|ruby|php|psql|mysql|sqlite3|powershell|pwsh)(?:\.exe)?(?![\w.-])/i;

// The body of a heredoc whose tag is not quoted is expanded by the shell: its $(...) and backticks run, whatever reads
// the text. When the body is blanked they are kept, one per line, so they are judged.
function bodySubstitutions(body) {
  let kept = '';
  for (const match of body.matchAll(SUBSHELL)) kept += `${match[0]}\n`;
  return kept;
}

function blankHeredocs(text) {
  let out = '';
  let last = 0;
  let terminators = null;
  let newline = -1;
  let keptUntil = 0;
  for (const head of text.matchAll(HEREDOC_HEAD)) {
    const [whole, quote, tag] = head;
    if (head.index < last || head.index < keptUntil) continue;
    const after = head.index + whole.length;
    if (newline < after) newline = text.indexOf('\n', after);
    if (newline < 0) break;
    if (!terminators) {
      // every line made of one word, by word, in order: the terminator of a header is the first one after it
      terminators = new Map();
      for (const line of text.matchAll(HEREDOC_TERMINATOR)) {
        if (!terminators.has(line[1])) terminators.set(line[1], []);
        terminators.get(line[1]).push(line);
      }
    }
    const candidates = terminators.get(tag) || [];
    const from = newline + 1;
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (candidates[mid].index < from) low = mid + 1;
      else high = mid;
    }
    const end = candidates[low];
    if (!end) continue;
    const header = text.slice(text.lastIndexOf('\n', head.index - 1) + 1, head.index);
    const rest = text.slice(after, newline);
    if (HEREDOC_RUNS_CODE.test(header) || PIPED_TO_CODE.test(rest)) {
      keptUntil = end.index + end[0].length;
      continue;
    }
    const kept = quote ? '' : bodySubstitutions(text.slice(from, end.index));
    out += text.slice(last, head.index) + `<<${tag}${rest}\n${kept}${tag}`;
    last = end.index + end[0].length;
  }
  return out + text.slice(last);
}

// Index of the quote that closes the one at `start`, or -1.
function closeQuote(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (quote === '"' && text[i] === '\\') i += 1;
    else if (text[i] === quote) return i;
  }
  return -1;
}

// The command with the content of quoted strings that contain a space blanked out, so a rule on the command
// itself does not fire on text that is only mentioned (echo "git push --force"). A quoted single word
// ("--force") is kept: it is still an argument, and so is the value of a variable assignment (CMD="rm -rf ~"; $CMD).
// Unbalanced quotes: nothing is blanked.
// Whether the text before `end` finishes with a variable assignment ("NAME=", "export NAME=", "declare -x NAME="),
// read backwards: no window, so a long name cannot hide it. Same as /(?:^|[\s;&|(])(?:(?:export|local|declare)\s+(?:-\w+\s+)?)?[A-Za-z_]\w*=$/.
const isBoundary = (text, at) => at === 0 || /[\s;&|(]/.test(text[at - 1]);
const isWordChar = (char) => char !== undefined && /\w/.test(char);

function endsWithAssignment(text, end) {
  if (text[end - 1] !== '=') return false;
  let name = end - 1;
  while (name > 0 && isWordChar(text[name - 1])) name -= 1;
  if (name === end - 1 || !/[A-Za-z_]/.test(text[name])) return false;
  if (isBoundary(text, name)) return true;
  const afterKeyword = (at) => {
    for (const keyword of ['export', 'local', 'declare']) {
      if (at >= keyword.length && text.startsWith(keyword, at - keyword.length) && isBoundary(text, at - keyword.length)) return true;
    }
    return false;
  };
  let at = name;
  if (!/\s/.test(text[at - 1])) return false;
  while (at > 0 && /\s/.test(text[at - 1])) at -= 1;
  if (afterKeyword(at)) return true;
  let flag = at;
  while (flag > 0 && isWordChar(text[flag - 1])) flag -= 1;
  if (flag === at || text[flag - 1] !== '-' || !/\s/.test(text[flag - 2])) return false;
  at = flag - 1;
  while (at > 0 && /\s/.test(text[at - 1])) at -= 1;
  return afterKeyword(at);
}

function maskQuoted(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
    } else if (ch === "'" || ch === '"') {
      const end = closeQuote(text, i);
      if (end < 0) return text;
      const body = text.slice(i + 1, end);
      const blank = /\s/.test(body) && !endsWithAssignment(text, i);
      out += ch + (blank ? ' '.repeat(body.length) : body) + ch;
      i = end + 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// Without a quote, a backslash or a $, the normalized text is the text itself; what is left to read is the code of a
// wrapper (bash -c, eval, <<< ...), so a piece with neither is not read twice.
const MAY_NORMALIZE = /['"\\$]|\b(?:bash|sh|zsh|dash|ksh|fish|su|cmd|pwsh|powershell|python[\d.]*|node|nodejs|perl|ruby|php|eval|source)\b/i;
const WORD_BREAK = /[\s;&|()<>]/;
const NEEDS_QUOTES = /[\s;&|()<>'"\\`]/;
const ANSI_C = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
const HEX = /^[0-9a-fA-F]+/;
const OCTAL = /^[0-7]{1,3}/;
const GLUED_LEFT = /[\w-]$/;
const GLUED_RIGHT = /^[\w"'\\$]/;

function quoteWord(word) {
  if (!word) return "''";
  if (!NEEDS_QUOTES.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  if (!/["\\$`]/.test(word)) return `"${word}"`;
  return `'${word.replace(/'/g, "'\\''")}'`;
}

function decodeAnsiC(text, start) {
  let value = '';
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") return { value, end: i };
    if (ch !== '\\' || i + 1 >= text.length) {
      value += ch;
      continue;
    }
    const next = text[i + 1];
    i += 1;
    if (Object.prototype.hasOwnProperty.call(ANSI_C, next)) value += ANSI_C[next];
    else if (next === 'x' || next === 'u' || next === 'U') {
      const digits = (HEX.exec(text.slice(i + 1, i + 1 + (next === 'x' ? 2 : next === 'u' ? 4 : 8))) || [''])[0];
      if (!digits) value += `\\${next}`;
      else {
        const code = parseInt(digits, 16);
        value += code <= 0x10ffff ? String.fromCodePoint(code) : '';
        i += digits.length;
      }
    } else if (/[0-7]/.test(next)) {
      const digits = OCTAL.exec(text.slice(i, i + 3))[0];
      value += String.fromCharCode(parseInt(digits, 8) & 0xff);
      i += digits.length - 1;
    } else if (next === 'c' && i + 1 < text.length) {
      value += String.fromCharCode(text[i + 1].charCodeAt(0) & 0x1f);
      i += 1;
    } else value += `\\${next}`;
  }
  return null;
}

// The command as the shell reads its words, so a rule sees what runs and not how it is spelled: quotes are removed and
// adjacent pieces joined (r""m, "git push"' -f'), \x outside quotes is x, $'...' (ANSI-C) and $"..." are decoded,
// $IFS and ${IFS...} split words, and an expansion we cannot resolve glued inside a word (r$@m, r${x}m, -${x}f) is
// dropped, since it only serves to hide the word. A word that holds a space or a shell character taken from quotes is
// quoted again, so quoted: "ignore" still treats it as mentioned text. Unquoted operators, $( and backticks are kept as
// written. Also returns hereStrings (the words given to <<<) and commands (the decoded words of each simple command,
// for decodedCodes). One pass, linear; null when a quote is not closed (the command is then judged as written, unmasked).
function normalizeShell(text) {
  let out = '';
  let word = '';
  let open = false;
  let special = false;
  let hereNext = false;
  let braceAt = -2;
  // last character of `word`, kept aside: reading it from a string built with += would copy the string each time
  let tail = '';
  const hereStrings = [];
  // the decoded words of each simple command (redirection targets left out), to read the code of bash -c, eval, ...
  const commands = [];
  let words = [];
  let redirect = false;
  const add = (value, quoted) => {
    word += value;
    if (value) tail = value[value.length - 1];
    open = true;
    if (quoted && NEEDS_QUOTES.test(value)) special = true;
  };
  const reset = () => {
    word = '';
    tail = '';
    open = false;
    special = false;
  };
  const flush = () => {
    if (!open) return;
    if (hereNext) hereStrings.push(word);
    hereNext = false;
    if (redirect) redirect = false;
    else words.push(word);
    const assignment = special && /^[A-Za-z_]\w*=/.exec(word);
    out += !special ? word : assignment ? assignment[0] + quoteWord(word.slice(assignment[0].length)) : quoteWord(word);
    reset();
  };
  const endCommand = () => {
    if (words.length) commands.push(words);
    words = [];
    redirect = false;
  };
  // An expansion at `at` ($): { ifs: true } splits words, { drop: true } is unresolvable, null is kept as written.
  // The next } is searched once and reused while it is ahead, so a run of "${" without "}" stays linear.
  const expansion = (at) => {
    const next = text[at + 1];
    if (next === '{') {
      if (braceAt !== -1 && braceAt < at) braceAt = text.indexOf('}', at);
      if (braceAt < 0) return null;
      const ifs = text.startsWith('IFS', at + 2) && !/\w/.test(text[at + 5]);
      return ifs ? { ifs: true, end: braceAt + 1 } : { drop: true, end: braceAt + 1 };
    }
    if (text.startsWith('IFS', at + 1) && !/\w/.test(text[at + 4] || '')) return { ifs: true, end: at + 4 };
    if (next !== undefined && /[@*1-9]/.test(next)) return { drop: true, end: at + 2 };
    return null;
  };
  const glued = (before, end) => GLUED_LEFT.test(before || '') && GLUED_RIGHT.test(text[end] || '');
  const readDouble = (start) => {
    let value = '';
    let last = tail;
    const append = (char) => {
      value += char;
      last = char;
    };
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '"') return { value, end: i };
      if (ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1];
        if (next === '\n') i += 1;
        else if ('$`"\\'.includes(next)) {
          append(next);
          i += 1;
        } else append(ch);
      } else if (ch === '$') {
        const found = expansion(i);
        if (found && found.ifs) {
          append(' ');
          i = found.end - 1;
        } else if (found && glued(last, found.end)) i = found.end - 1;
        else append(ch);
      } else append(ch);
    }
    return null;
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] === '\n') i += 2;
      else if (i + 1 < text.length) {
        add(text[i + 1], true);
        i += 2;
      } else {
        add(ch, false);
        i += 1;
      }
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      add(text.slice(i + 1, end), true);
      i = end + 1;
    } else if (ch === '"' || (ch === '$' && text[i + 1] === '"')) {
      const read = readDouble(ch === '"' ? i + 1 : i + 2);
      if (!read) return null;
      add(read.value, true);
      i = read.end + 1;
    } else if (ch === '$' && text[i + 1] === "'") {
      const read = decodeAnsiC(text, i + 2);
      if (!read) return null;
      add(read.value, true);
      i = read.end + 1;
    } else if (ch === '$') {
      const found = expansion(i);
      if (found && found.ifs) {
        flush();
        out += ' ';
        i = found.end;
      } else if (found && glued(tail, found.end)) i = found.end;
      else {
        add(ch, false);
        i += 1;
      }
    } else if (ch === '<' && text.startsWith('<<<', i)) {
      flush();
      out += '<<<';
      hereNext = true;
      redirect = true;
      i += 3;
    } else if (WORD_BREAK.test(ch)) {
      const redirection = ch === '<' || ch === '>' || (ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>'));
      if (redirection && open && !special && /^\d+$/.test(word)) {
        // 2>&1: the 2 is a file descriptor, not a word of the command
        out += word;
        reset();
      }
      flush();
      if (redirection) redirect = true;
      else if (!/\s/.test(ch)) {
        hereNext = false;
        endCommand();
      } else if (ch === '\n') endCommand();
      out += ch;
      i += 1;
    } else {
      add(ch, false);
      i += 1;
    }
  }
  flush();
  endCommand();
  return { text: out, hereStrings, commands };
}

// The code that the decoded words of a command run: the code argument of a shell or an interpreter (bash -c -- code,
// python -c code; the same reading as an argv) and the words after eval when eval is the command (after keywords,
// sudo-like prefixes and assignments). Consecutive evals are read as one, so "eval eval ... x" is one level, not one per eval.
const BEFORE_COMMAND = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time', 'nohup', 'command', 'builtin', 'exec', 'sudo', 'env']);

function decodedCodes(words) {
  const codes = interpreterCodes(words);
  let at = 0;
  while (at < words.length && (BEFORE_COMMAND.has(words[at]) || /^[A-Za-z_]\w*=/.test(words[at]))) at += 1;
  if (words[at] === 'eval') {
    while (words[at] === 'eval' || words[at] === '--') at += 1;
    if (at < words.length) codes.push({ text: words.slice(at).join(' '), unmasked: false });
  }
  return codes;
}

// Splits around ; && || & and newlines (and a single | when withPipe), outside quotes. null when quotes are unbalanced.
function splitUnquoted(text, withPipe) {
  const parts = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = closeQuote(text, i);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    let width = 0;
    if (ch === '&') {
      if (text[i + 1] === '&') width = 2;
      else if (text[i - 1] !== '>' && text[i - 1] !== '<' && text[i + 1] !== '>') width = 1;
    } else if (ch === '|') {
      if (text[i + 1] === '|') width = 2;
      else if (withPipe) width = 1;
    } else if (ch === ';' || ch === '\n') {
      width = 1;
    }
    if (width) {
      parts.push(text.slice(start, i));
      i += width;
      start = i;
    } else {
      i += 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

const splitFallback = (text, withPipe) => text.split(withPipe ? /\|\||&&|[;|&\n]/ : /\|\||&&|[;&\n]/).map((part) => part.trim()).filter(Boolean);

// Every piece of a command that could run on its own: the whole command, each chain element and pipeline stage,
// what a wrapper or a substitution runs, and each of these without sudo/env/VAR= prefixes. `masked` is the same
// piece with quoted text blanked (see maskQuoted).
// The only limit of the analysis: past MAX_TARGETS distinct pieces the rest is not read, `truncated` is set on the
// result, and decide() then never answers less than ask ("analysis limit exceeded").
const MAX_TARGETS = 1000;

function commandTargets(command, startUnmasked = false) {
  const seen = new Set();
  const targets = [];
  const queue = [[command, startUnmasked]];
  for (let next = 0; next < queue.length; next += 1) {
    if (targets.length >= MAX_TARGETS) {
      targets.truncated = true;
      break;
    }
    const [text, unmasked] = queue[next];
    const current = blankHeredocs(text).trim();
    const key = `${unmasked}|${current}`;
    if (!current || seen.has(key)) continue;
    seen.add(key);
    targets.push({ kind: 'command', value: current, masked: unmasked ? current : maskQuoted(current) });
    const push = (value, flag = unmasked) => queue.push([value, flag]);
    const stripped = current.replace(PREFIX, '');
    if (stripped !== current) push(stripped);
    for (const code of wrapperCodes(current, SHELL_WRAPPERS, true)) push(code);
    for (const code of wrapperCodes(current, CODE_WRAPPERS, false)) push(code, true);
    for (const code of evalCodes(current)) push(code);
    for (const { pattern, unmasked: code } of EXECUTORS) {
      for (const match of current.matchAll(pattern)) push(match[2], code || unmasked);
    }
    for (const match of current.matchAll(SUBSHELL)) push(match[1] !== undefined ? match[1] : match[2]);
    for (const match of current.matchAll(PROCESS_SUB)) push(match[1]);
    const normal = MAY_NORMALIZE.test(current) ? normalizeShell(current) : null;
    if (normal && normal.text !== current) push(normal.text);
    if (normal) for (const words of normal.commands) for (const code of decodedCodes(words)) push(code.text, unmasked || code.unmasked);
    const chain = splitUnquoted(current, false) || splitFallback(current, false);
    if (chain.length > 1) chain.forEach((part) => push(part));
    const stages = splitUnquoted(current, true) || splitFallback(current, true);
    if (stages.length > 1) stages.forEach((part) => push(part));
    if (chain.length === 1 && stages.length > 1) {
      // echo 'git push -f' | bash: what a stage writes to a shell or an interpreter is code, so the stages before the
      // last one that reads code are judged with their quoted text.
      let feeds = 0;
      for (let k = 1; k < stages.length; k += 1) if (codeReader(stages[k])) feeds = k;
      for (let k = 0; k < feeds; k += 1) push(stages[k], true);
    } else if (stages.length === 1) {
      // bash <<< 'code', bash <(echo 'code'), source <(...): the here-string is code, and so is what the substitution prints.
      const reader = codeReader(current);
      if (reader) {
        if (normal) for (const code of normal.hereStrings) push(code, unmasked || !reader.shell);
        for (const match of current.matchAll(PROCESS_SUB)) push(match[1], true);
      }
    }
  }
  return targets;
}

// A command that reads code from its input or from a file argument: a shell (also source and .) or an interpreter.
const PROCESS_SUB = /<\(([^()]*)\)/g;
const CODE_READER = /^(?:[\w.\\/-]*[\\/])?(bash|sh|zsh|dash|ksh|source|\.|python[\d.]*|node|nodejs|perl|ruby|php|pwsh|powershell)(?:\.exe)?(?=\s|<|$)/i;
const SHELL_READERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'source', '.']);

function codeReader(command) {
  const match = CODE_READER.exec(command.trim().replace(PREFIX, ''));
  return match ? { shell: SHELL_READERS.has(match[1].toLowerCase()) } : null;
}

function commandSegments(command) {
  return commandTargets(command).map((target) => target.value);
}

// Tool names other agents send to a PreToolUse-style hook. Cursor (cursor-agent 2026.11.19), Codex (codex-cli 0.171.0)
// and Antigravity (agy 1.5.14) are captured from the running agents (test/fixtures/payloads/{cursor,codex,agy},
// replayed by test/payloads.test.js). Gemini CLI is no longer a target (it refuses individual accounts; Antigravity
// replaces it): its names below come from its public docs and stay mapped, uncaptured. Each maps to the Claude Code name the rules are written against (Bash, Read, Write,
// Edit, Grep, Glob) and an internal kind. Exact names only: any other name stays unknown (so it falls to the default,
// never to a guessed deny) and is still matched under its own name.
// Codex, captured: tool_name "Bash" (tool_input.command) and "apply_patch" (tool_input.command = the patch text, whose
// "*** Add/Update/Delete File:" lines give the paths); the other Codex names come from codex-rs rollout-trace
// ("exec_command" | "local_shell" | "shell" | "shell_command").
// Antigravity, captured: toolCall.name run_command | read_file | write_file | edit_file, toolCall.args CommandLine | Path
// (see adaptPayload).
// Gemini CLI: docs/hooks/reference.md (BeforeTool tool_name, raw tool_input), docs/reference/tools.md and
// packages/core/src/tools/definitions/base-declarations.ts (names and parameters).
// Cursor: cursor.com/docs/hooks (preToolUse tool_name Shell, Read, Write, Grep, Delete, Task, "MCP:<name>").
const TOOL_ADAPTERS = {
  Bash: { canonical: 'Bash', kind: 'shell' },
  run_command: { canonical: 'Bash', kind: 'shell' },
  edit_file: { canonical: 'Edit', kind: 'edit' },
  shell: { canonical: 'Bash', kind: 'shell' },
  local_shell: { canonical: 'Bash', kind: 'shell' },
  exec_command: { canonical: 'Bash', kind: 'shell' },
  shell_command: { canonical: 'Bash', kind: 'shell' },
  run_shell_command: { canonical: 'Bash', kind: 'shell' },
  Shell: { canonical: 'Bash', kind: 'shell' },
  Read: { canonical: 'Read', kind: 'read' },
  read_file: { canonical: 'Read', kind: 'read' },
  read_many_files: { canonical: 'Read', kind: 'read' },
  Write: { canonical: 'Write', kind: 'write' },
  write_file: { canonical: 'Write', kind: 'write' },
  Delete: { canonical: 'Delete', kind: 'delete' },
  Edit: { canonical: 'Edit', kind: 'edit' },
  MultiEdit: { canonical: 'MultiEdit', kind: 'edit' },
  NotebookEdit: { canonical: 'NotebookEdit', kind: 'edit' },
  replace: { canonical: 'Edit', kind: 'edit' },
  apply_patch: { canonical: 'Edit', kind: 'edit' },
  Grep: { canonical: 'Grep', kind: 'read' },
  grep_search: { canonical: 'Grep', kind: 'read' },
  search_file_content: { canonical: 'Grep', kind: 'read' },
  Glob: { canonical: 'Glob', kind: 'read' },
  glob: { canonical: 'Glob', kind: 'read' },
  list_directory: { canonical: 'Glob', kind: 'read' },
};

// Antigravity (agy) sends {toolCall: {name, args, id}, conversationId, ...}, not {tool_name, tool_input}. Its args are
// renamed to the keys the rules know (CommandLine -> command, Path -> file_path); the others are kept.
const AGY_ARGS = { CommandLine: 'command', Path: 'file_path' };

function adaptPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { payload, format: 'claude' };
  if (payload.tool_name === undefined && payload.toolCall && typeof payload.toolCall === 'object' && typeof payload.toolCall.name === 'string') {
    const args = payload.toolCall.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
    const tool_input = {};
    for (const [key, value] of Object.entries(args)) tool_input[Object.prototype.hasOwnProperty.call(AGY_ARGS, key) ? AGY_ARGS[key] : key] = value;
    const adapted = { tool_name: payload.toolCall.name, tool_input, session_id: payload.conversationId, tool_use_id: payload.toolCall.id, cwd: payload.cwd, hook_event_name: payload.hookEventName };
    // An MCP call is call_mcp_tool {ServerName, ToolName, Arguments} (captured, agy 1.5.14): named mcp__<server>__<tool>
    // like on Claude Code and Codex, so one rule covers the three; a rule on call_mcp_tool still matches it.
    if (adapted.tool_name === 'call_mcp_tool' && typeof args.ServerName === 'string' && typeof args.ToolName === 'string' && args.ServerName && args.ToolName) {
      adapted.tool_name = `mcp__${args.ServerName}__${args.ToolName}`;
      adapted.tool_aliases = ['call_mcp_tool'];
    }
    return { payload: adapted, format: 'agy' };
  }
  if (typeof payload.cursor_version === 'string') return { payload, format: 'cursor' };
  return { payload, format: typeof payload.turn_id === 'string' ? 'codex' : 'claude' };
}

function normalizeTool(toolName) {
  const adapter = Object.prototype.hasOwnProperty.call(TOOL_ADAPTERS, toolName) ? TOOL_ADAPTERS[toolName] : null;
  return adapter ? { canonical: adapter.canonical, kind: adapter.kind } : { canonical: toolName, kind: null };
}

const PATH_KEYS = ['file_path', 'path', 'filepath', 'filePath', 'notebook_path', 'dir_path'];
const shellQuote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`);

// An interpreter given as an argv: [..., "bash", "-e", "-c", "code"]. The flags are skipped up to the one that takes
// the code, and the argument after it is the code as is.
const POSIX_SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'];
const POSIX_ARG_FLAGS = ['-o', '+o', '-O', '+O', '--rcfile', '--init-file'];
const POWERSHELLS = ['pwsh', 'powershell'];
const POWERSHELL_ARG_FLAGS = ['-executionpolicy', '-ep', '-file', '-f', '-workingdirectory', '-wd', '-inputformat', '-outputformat', '-windowstyle', '-configurationname', '-version'];
const baseName = (arg) => arg.replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '').toLowerCase();

const SCRIPT_INTERPRETERS = [
  { name: /^python[\d.]*$/, flag: /^-[a-zA-Z]*c$/ },
  { name: /^node(?:js)?$/, flag: /^(?:-e|-p|-pe|--eval|--print)$/ },
  { name: /^perl$/, flag: /^-[a-zA-Z]*[eE]$/ },
  { name: /^ruby$/, flag: /^-[a-zA-Z]*e$/ },
  { name: /^php$/, flag: /^(?:-r|--run)$/ },
];

// The code an interpreter given as an argv runs, as texts to judge, each with whether it is read unmasked (the code of
// a script interpreter or PowerShell, where a quoted string can itself be a command). Mirrors what the string form
// gets from wrapperCodes, so an argv is never judged more weakly than the same command as a string.
function interpreterCodes(argv) {
  for (let start = 0; start < argv.length; start += 1) {
    const name = baseName(argv[start]);
    const script = SCRIPT_INTERPRETERS.find((entry) => entry.name.test(name));
    if (script) {
      const at = argv.findIndex((arg, i) => i > start && script.flag.test(arg));
      return at > 0 && at + 1 < argv.length ? [{ text: argv[at + 1], unmasked: true }] : [];
    }
    const posix = POSIX_SHELLS.includes(name);
    const power = POWERSHELLS.includes(name);
    if (!posix && !power && name !== 'cmd') continue;
    // bash -c takes its code from the first argument that is not an option: other options and "--" may come first.
    let wantCode = false;
    for (let i = start + 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (posix) {
        if (arg === '--') return wantCode && argv.length > i + 1 ? [{ text: argv[i + 1], unmasked: false }] : [];
        if (!/^[-+]/.test(arg)) return wantCode ? [{ text: arg, unmasked: false }] : [];
        if (arg === '--command' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) wantCode = true;
        else if (POSIX_ARG_FLAGS.includes(arg)) i += 1;
      } else if (power) {
        const flag = arg.toLowerCase();
        if (flag === '-command' || flag === '-c') return argv.length > i + 1 ? [{ text: argv.slice(i + 1).join(' '), unmasked: true }] : [];
        if (!/^[-/]/.test(arg)) return [];
        if (POWERSHELL_ARG_FLAGS.includes(flag)) i += 1;
      } else if (/^\/[ck]$/i.test(arg)) {
        const code = argv.slice(i + 1).join(' ');
        // cmd /s /c "..." drops the outer quotes, and an argv from a Windows command line escapes the inner ones as \"
        const unescaped = code.replace(/\\"/g, '"');
        const stripped = /^".*"$/s.test(unescaped) ? unescaped.slice(1, -1) : unescaped;
        return [{ text: code, unmasked: false }, { text: stripped, unmasked: false }];
      } else if (!/^\/\w$/.test(arg)) {
        return [];
      }
    }
    return [];
  }
  return [];
}

// The command of a tool input as text: a string (command, cmd), or an argv array joined with quoting. The code an
// interpreter wrapper runs (["bash","-lc","..."]) is also returned on its own, so it is judged exactly like the same
// command given as a string. An element that is not a string or a number is skipped, the others are still judged.
function commandsOf(toolInput) {
  const commands = [];
  for (const key of ['command', 'cmd']) {
    const value = toolInput[key];
    if (typeof value === 'string') commands.push({ text: value, unmasked: false });
    else if (Array.isArray(value)) {
      const argv = value.filter((arg) => typeof arg === 'string' || typeof arg === 'number').map(String);
      if (!argv.length) continue;
      commands.push({ text: argv.map(shellQuote).join(' '), unmasked: false }, ...interpreterCodes(argv));
    }
  }
  return commands;
}

const PATCH_FILE = /^[ \t]*\*\*\*[ \t]*(?:Add File|Update File|Delete File|Move to)[ \t]*:[ \t]*(.+?)\s*$/gim;

function pathsOf(toolInput, kind) {
  const paths = [];
  for (const key of PATH_KEYS) if (typeof toolInput[key] === 'string' && toolInput[key]) paths.push(toolInput[key]);
  // a list of files (MCP read_multiple_files: {"paths": [...]}): each one is a target
  if (Array.isArray(toolInput.paths)) for (const value of toolInput.paths) if (typeof value === 'string' && value) paths.push(value);
  if (kind === 'read' && Array.isArray(toolInput.include)) {
    for (const value of toolInput.include) if (typeof value === 'string' && value) paths.push(value);
  }
  if (typeof toolInput.command === 'string') {
    for (const match of toolInput.command.matchAll(PATCH_FILE)) paths.push(match[1]);
  }
  return paths;
}

// The text a write or edit tool puts into a file: Write/write_file content (Antigravity Content), Edit/replace
// new_string (Antigravity Replacement), MultiEdit edits[].new_string, NotebookEdit new_source, and the added lines of an
// apply_patch. The text it removes (old_string, "-" lines) is not judged, so removing a secret is never refused. For a
// shell tool it is the command as written, heredoc bodies included (the command targets leave them out: data, not code).
const CONTENT_KEYS = ['content', 'Content', 'new_string', 'Replacement', 'new_source'];
const PATCH_BEGIN = /^[ \t]*\*\*\*[ \t]*Begin Patch/im;

function contentsOf(toolInput, kind) {
  if (kind === 'shell') return commandsOf(toolInput).map(({ text }) => text);
  if (kind !== 'write' && kind !== 'edit') return [];
  const contents = [];
  for (const key of CONTENT_KEYS) if (typeof toolInput[key] === 'string') contents.push(toolInput[key]);
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) if (edit && typeof edit.new_string === 'string') contents.push(edit.new_string);
  }
  if (typeof toolInput.command === 'string' && PATCH_BEGIN.test(toolInput.command)) {
    contents.push(toolInput.command.split(/\r?\n/).filter((line) => line.startsWith('+')).map((line) => line.slice(1)).join('\n'));
  }
  return contents;
}

function targetsOf(toolInput, kind = null) {
  const targets = [];
  for (const { text, unmasked } of commandsOf(toolInput)) {
    const pieces = commandTargets(text, unmasked);
    targets.push(...pieces);
    if (pieces.truncated) targets.truncated = true;
  }
  const paths = pathsOf(toolInput, kind).map((value) => value.replace(/\\/g, '/'));
  for (const value of paths) targets.push({ kind: 'path', value });
  if (!targets.length) targets.push({ kind: 'none', value: '' });
  // A content target is shown and audited by its file path, never by its text, which may hold the secret.
  for (const text of contentsOf(toolInput, kind)) targets.push({ kind: 'content', value: paths[0] || '', text });
  return targets;
}

function displayTarget(toolInput) {
  const [command] = commandsOf(toolInput);
  return command !== undefined ? command.text : pathsOf(toolInput, null)[0] || '';
}

// agent: the agent_type of the hook input ("lsh:review"), absent in the main session, so a rule with "agent"
// never applies to the main session. agentUnknown: a sub-agent (agent_id) whose type is missing: every agent rule
// that restricts (ask, deny) applies to it, an agent rule that allows does not.
function ruleMatches(rule, toolNames, target, agent, agentUnknown) {
  if (!(rule.decision === 'allow' ? toolNames.allow : toolNames.restrict).some((name) => rule.tool.test(name))) return false;
  if (rule.agent) {
    if (agentUnknown) {
      if (rule.decision === 'allow') return false;
    } else if (!(typeof agent === 'string' && rule.agent.test(agent))) return false;
  }
  if (target.kind === 'content') return Boolean(rule.content) && rule.content.test(target.text);
  if (rule.command) return target.kind === 'command' && rule.command.test(rule.quoted === 'ignore' ? target.masked : target.value);
  if (rule.path) return target.kind === 'path' && rule.path.test(target.value);
  if (rule.content) return false;
  return true;
}

const UNKNOWN_AGENT_NOTE = ' (agent type unknown: the agent rules apply)';

// Among rules of the same decision, a human ask outranks a plain ask: auto mode keeps it.
const weight = (decision, human) => RANK[decision] * 2 + (human ? 1 : 0);

function decide(compiled, toolName, toolInput, agent = null, agentUnknown = false, aliases = []) {
  const { canonical, kind } = normalizeTool(toolName);
  const names = [...new Set([toolName, canonical, ...aliases])];
  // A deletion is judged by the rules of Delete and, for ask and deny, also by those of Write; an allow on Write does not allow it.
  const toolNames = { allow: names, restrict: kind === 'delete' ? [...names, 'Write'] : names };
  let best = null;
  const targets = targetsOf(toolInput, kind);
  for (const target of targets) {
    let matched = null;
    for (const rule of compiled.rules) {
      if (ruleMatches(rule, toolNames, target, agent, agentUnknown) && (!matched || weight(rule.decision, rule.human) > weight(matched.decision, matched.human))) matched = rule;
    }
    // A content target only counts when a content rule matches it: it never brings the default into a decision.
    if (!matched && target.kind === 'content') continue;
    const candidate = matched
      ? { decision: matched.decision, human: matched.human || undefined, rule: matched.id, reason: matched.agent && agentUnknown ? matched.reason + UNKNOWN_AGENT_NOTE : matched.reason, decided_by: 'rule', target: target.value }
      : { decision: compiled.default, rule: 'default', reason: `No rule matched; default is ${compiled.default}.`, decided_by: 'default', human: compiled.default === 'ask' || undefined, target: target.value };
    if (!best || weight(candidate.decision, candidate.human) > weight(best.decision, best.human)) best = candidate;
  }
  if (targets.truncated && (RANK[best.decision] < RANK.ask || (best.decision === 'ask' && !best.human))) {
    return { decision: 'ask', human: true, rule: 'analysis-limit', reason: `Analysis limit exceeded: the command has more than ${MAX_TARGETS} parts and the rest was not read.`, decided_by: 'limit', target: best.target };
  }
  return best;
}

function readStdin(stream, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve({ timedOut: true, text: '' }), timeoutMs);
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, text: Buffer.concat(chunks).toString('utf8') });
    });
    stream.on('error', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, text: '' });
    });
  });
}

function parseArgs(argv) {
  const options = { project: null, rules: null, events: null, stdinTimeoutMs: DEFAULT_STDIN_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project') options.project = argv[++i];
    else if (arg === '--rules') options.rules = argv[++i];
    else if (arg === '--events') options.events = argv[++i];
    else if (arg === '--stdin-timeout-ms') options.stdinTimeoutMs = Number(argv[++i]);
    else throw new RulesError(`unknown option ${arg}`);
  }
  return options;
}

const agentType = (payload) => (payload && typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : null);
const agentUnknown = (payload) => Boolean(payload && payload.agent_id && !agentType(payload));

// Name written to the journal: the agent_type of a sub-agent, "main" for the main session, null for a sub-agent
// whose type the agent tool did not give.
function agentName(payload) {
  if (agentType(payload)) return agentType(payload);
  return payload && payload.agent_id ? null : 'main';
}

function failure(decidedBy, reason) {
  return { decision: 'deny', rule: decidedBy, reason, decided_by: decidedBy, target: '' };
}

// Agents whose before-tool hook cannot make them ask a human, measured on the real tools (21/11/2026):
// - Codex 0.171.0: "permissionDecision: ask" is "unsupported" in codex exec and in the interactive TUI alike (the hook is
//   reported failed and the call runs; the docs say "parsed but not supported yet").
// - Cursor 2026.11.19: "ask" is accepted but not enforced on preToolUse (the call runs without a prompt).
// - Antigravity 1.5.14: ask is shown only in an interactive session in a prompting mode (accept-edits); in agy -p and in
//   the default auto mode the call runs. The payload and the environment are the same in every mode, so the hook
//   cannot tell them apart.
// Policy, the same for the three: an ask on a read (Read, Grep, Glob) is a benign action, so it is allowed and the audit
// says the ask was not enforced; an ask on anything else (shell, write, edit, delete, MCP, a tool we do not know) targets
// a risky action (destructive, secrets, outbound network, publication, writes, including Leashr's own files), so it is
// denied with the way to allow it. The default rules carry no risk category: every default ask is a shell or write
// rule, so the tool kind is the criterion.
const ASK_NOT_ENFORCED = { codex: 'Codex', cursor: 'Cursor', agy: 'Antigravity' };

function askPolicy(result, toolName, format) {
  const agent = ASK_NOT_ENFORCED[format];
  const decidedBy = `${format}-ask-policy`;
  const kind = toolName ? normalizeTool(toolName).kind : null;
  if (kind === 'read') {
    return { ...result, decision: 'allow', decided_by: decidedBy, reason: `${result.reason} (ask not enforced on ${agent}: allowed because it is a read)`.trim() };
  }
  const change = result.decided_by === 'rule' ? ` (or change rule ${result.rule})` : '';
  return {
    ...result,
    decision: 'deny',
    decided_by: decidedBy,
    reason: `${result.reason} ${agent} cannot ask for confirmation on this hook, so a risky action is refused. To allow it, add an "allow" rule for it in .leashr/rules.json${change}, or run it yourself outside ${agent}.`.trim(),
  };
}

// Claude Code in auto mode (permission_mode "auto", measured 01/12/2026) decides each call itself; a hook ask stops it
// for a human. Only the asks marked "auto": "defer" (a command that may hide another, sudo, production, rm -r) are left
// to Claude Code; every other ask, a user's own included, keeps that stop. Deny rules are untouched.
function autoModeDefers(result, payload, format) {
  return format === 'claude' && payload && payload.permission_mode === 'auto' && !result.human;
}

async function evaluateHook({ argv, stdin, env, cwd }) {
  const started = process.hrtime.bigint();
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    options = { project: null, rules: null, events: null, stdinTimeoutMs: DEFAULT_STDIN_TIMEOUT_MS, error: error.message };
  }
  const input = await readStdin(stdin, options.stdinTimeoutMs);
  // The payload is parsed first, whatever fails next: its shape tells which agent asks, and Codex enforces a refusal only
  // in its own format (a bare exit 2 lets the call run). So a bad option, a missing events.js or a crash after this point
  // is still refused in the format the agent enforces.
  let payload = null;
  let format = 'claude';
  if (!input.timedOut) {
    try {
      ({ payload, format } = adaptPayload(JSON.parse(input.text)));
    } catch {
      payload = null;
    }
  }
  let result;
  if (options.error) {
    result = failure('invalid_options', options.error);
  } else if (input.timedOut) {
    result = failure('timeout', `No hook input received within ${options.stdinTimeoutMs} ms.`);
  } else if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string' || !payload.tool_name) {
    result = failure('invalid_input', 'Hook input is not a JSON object with a "tool_name".');
  } else if (eventsModule.error) {
    result = failure('runtime_error', `Leashr runtime incomplete, failing closed: events.js cannot be loaded (${eventsModule.error}).`);
  }
  if (!payload || typeof payload !== 'object') payload = null;
  try {
    return finishHook({ options, env, cwd, started, payload, format, result });
  } catch (error) {
    const crashed = failure('crash', `Leashr hook crashed, failing closed: ${error.message}`);
    return { result: crashed, toolName: payload && typeof payload.tool_name === 'string' ? payload.tool_name : null, format };
  }
}

function finishHook({ options, env, cwd, started, payload, format, result }) {
  const { appendEvent, eventsFile, resolveSessionMission, redact } = eventsModule;
  const project = path.resolve(options.project || env.CLAUDE_PROJECT_DIR || (payload && payload.cwd) || cwd);
  if (!result) {
    try {
      const compiled = loadRules(path.resolve(options.rules || path.join(project, '.leashr', 'rules.json')));
      const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
      result = decide(compiled, payload.tool_name, toolInput, agentType(payload), agentUnknown(payload), format === 'agy' && payload.tool_aliases ? payload.tool_aliases : []);
      if (compiled.mode === 'autopilot') result = applyAutopilot(compiled, result, payload, format, project, env);
    } catch (error) {
      if (!(error instanceof RulesError)) throw error;
      result = failure('rules_error', `Rules unavailable, failing closed: ${error.message}`);
    }
  }
  const toolName = payload && typeof payload.tool_name === 'string' ? payload.tool_name : null;
  if (!result.target && payload && payload.tool_input && typeof payload.tool_input === 'object') {
    result.target = displayTarget(payload.tool_input);
  }
  if (result.decision === 'ask' && ASK_NOT_ENFORCED[format]) result = askPolicy(result, toolName, format);
  if (result.decision === 'ask' && autoModeDefers(result, payload, format)) {
    result = { ...result, decision: 'defer', decided_by: 'auto-mode', reason: `${result.reason} (auto mode: left to Claude Code, the rule is marked "auto": "defer")` };
  }
  if (eventsModule.error) return { result, toolName, format };
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  let auditError = null;
  try {
    const eventsPath = path.resolve(options.events || eventsFile(project));
    const resolved = resolveSessionMission(project, env, payload && payload.session_id, { eventsPath, by: 'rules-hook' });
    appendEvent(eventsPath, {
      mission: resolved.mission,
      attribution: resolved.from,
      type: EVENT_TYPES[result.decision],
      source: 'lsh-rules',
      session: (payload && payload.session_id) || null,
      agent: agentName(payload),
      agent_id: (payload && payload.agent_id) || null,
      agent_unknown: agentUnknown(payload) ? true : undefined,
      tool_use_id: (payload && payload.tool_use_id) || null,
      tool: toolName,
      tool_kind: toolName ? normalizeTool(toolName).kind : null,
      target: redact(result.target),
      rule: result.rule,
      decision: result.decision,
      decided_by: result.decided_by,
      effect: result.effect,
      judge: result.judge,
      reason: result.reason,
      duration_ms: Math.round(durationMs * 100) / 100,
    });
  } catch (error) {
    auditError = error.message;
  }
  if (auditError && result.decision !== 'deny') {
    result = failure('audit_error', `Audit log not writable, failing closed: ${auditError}`);
  }
  return { result, toolName, format };
}

// Claude Code answers with hookSpecificOutput; Cursor with {permission}; Antigravity with {decision}. A deny is exit 2
// and the reason on stderr, except on Codex (payload with turn_id): codex-cli 0.171.0 reports an exit 2 as a failed hook
// and runs the call (measured, shell and MCP); it enforces a hookSpecificOutput deny given with exit 0. Codex answers
// anything but a deny with no output: it reports "permissionDecision: allow" (without updatedInput) and "ask" as an
// unsupported, failed hook (measured in the TUI); no output is its success answer, its own approval then applies.
function render({ result, toolName, format }) {
  if (result.decision === 'deny') {
    const stderr = `Leashr blocked this ${toolName || 'tool'} call (rule ${result.rule}): ${result.reason}\n`;
    if (format === 'codex') {
      const output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: stderr.trim() } };
      return { code: 0, stdout: `${JSON.stringify(output)}\n`, stderr };
    }
    return { code: 2, stdout: '', stderr };
  }
  if (result.decision === 'defer' || format === 'codex') return { code: 0, stdout: '', stderr: '' };
  const reason = result.line || `Leashr rule ${result.rule}: ${result.reason}`;
  if (format === 'cursor') return { code: 0, stdout: `${JSON.stringify({ permission: result.decision, user_message: reason, agent_message: reason })}
`, stderr: '' };
  if (format === 'agy') return { code: 0, stdout: `${JSON.stringify({ decision: result.decision, reason })}
`, stderr: '' };
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision,
      permissionDecisionReason: reason,
    },
  };
  return { code: 0, stdout: `${JSON.stringify(output)}\n`, stderr: '' };
}

async function main() {
  let rendered;
  try {
    rendered = render(await evaluateHook({ argv: process.argv.slice(2), stdin: process.stdin, env: process.env, cwd: process.cwd() }));
  } catch (error) {
    rendered = { code: 2, stdout: '', stderr: `Leashr hook crashed, failing closed: ${error.message}\n` };
  }
  if (rendered.stdout) process.stdout.write(rendered.stdout);
  if (rendered.stderr) process.stderr.write(rendered.stderr);
  process.exitCode = rendered.code;
  process.stdin.destroy();
}

if (require.main === module) main();

module.exports = { endsWithAssignment, RulesError, compileRules, loadRules, resolveRulesData, mergeOverlay, EXTENDS, commandSegments, commandTargets, decide, normalizeTool, TOOL_ADAPTERS, redact: eventsModule.redact, adaptPayload, evaluateHook, render };
