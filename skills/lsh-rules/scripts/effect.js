#!/usr/bin/env node
'use strict';
// Autopilot (rules.json "mode": "autopilot"): a call that no rule settles is judged by its effect, not by its name.
// The command is read word by word (quotes, $VAR, $(...), redirections, heredocs, cd), and each simple command gets
// the class of what it touches. Classes, from harmless to gated:
//   read, worktree (writes inside the project or a temp folder, runs its build or a local tool), recoverable
//   (git or a regeneration brings it back) pass; unknown (the effect cannot be read) goes to a judge; outside
//   (home, system, another repository), network (push, remote change, publication), irreversible and governance
//   (.leashr/, .mission/, .git/, .claude/settings*) ask a human.
// The vocabulary below names what tools do (readers, writers, remote services, the system), not which command
// lines are allowed: any program it does not know is judged by its arguments (paths, URLs, verbs).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLASSES = ['read', 'worktree', 'recoverable', 'unknown', 'outside', 'network', 'irreversible', 'governance'];
const RANK = Object.fromEntries(CLASSES.map((name, index) => [name, index]));
const PASSING = new Set(['read', 'worktree', 'recoverable']);
const MAX_DEPTH = 4;
const MAX_CODE = 20000;

const TITLES = {
  outside: 'changes something outside the project',
  network: 'sends something out (push, remote change or publication)',
  irreversible: 'may lose data for good',
  governance: 'changes Leashr, the mission or the agent settings',
  unknown: 'its effect cannot be read',
};

const words = (text) => new Set(text.split(/\s+/).filter(Boolean));
const READERS = words(`cat head tail less more grep egrep fgrep rg ag ack ls dir vdir tree pwd echo printf wc uniq cut tr diff
  cmp comm file stat du df which where whereis type whoami id groups uname date printenv basename dirname realpath readlink
  od xxd hexdump strings jq yq column nl rev tac seq true false test [ [[ sleep nproc hostname ps pgrep pidof cygpath md5sum
  sha1sum sha256sum sha512sum shasum cksum base64 fold fmt expand unexpand join paste look cal uptime free lsof netstat ss
  getent locale tput clear man apropos tty history jobs : read wait`);
// The readers whose operands are files: one outside the project makes the read `outside` (as the Read tool).
const FILE_READERS = words(`cat head tail less more grep egrep fgrep rg ag ack ls dir vdir tree wc uniq cut diff cmp comm file stat du
  od xxd hexdump strings jq yq column nl rev tac md5sum sha1sum sha256sum sha512sum shasum cksum base64 fold join paste realpath readlink fmt expand unexpand look`);
const PATTERN_FIRST = words('grep egrep fgrep rg ag ack jq yq look');
// Flags whose value is not a file read (a boolean flag taken for one would hide the next operand, so only these);
// an output file (less -o, tree -o, base64 -o) is judged as a write by readerWrites.
const READER_VALUES = {
  cut: words('-d -f -c -b'),
  grep: words('-e --regexp'),
  egrep: words('-e --regexp'),
  fgrep: words('-e --regexp'),
  rg: words('-e --regexp -g --glob -t --type'),
  ag: words('-G'),
  ack: words('--type'),
  uniq: words('-f -s -w --skip-fields --skip-chars --check-chars'),
  xxd: words('-l -s -c -g -o -n -len -seek -cols -groupsize -offset -name'),
  less: words('-o -O --log-file --LOG-FILE -b -h -j -x -y -z -P -T -t'),
  tree: words('-o -L -P -I --filelimit --charset'),
  base64: words('-o --output -w --wrap'),
  yq: words('-o --output-format -I --indent'),
};
const BUILTINS = words('cd pushd popd export unset set shopt local declare typeset readonly shift exit return break continue trap umask unalias hash');
const KEYWORDS = words('if then else elif fi do done while until ! { } ( ) time esac function');
const HEADERS = words('for case select');
const PREFIXES = words('nohup command builtin exec stdbuf nice ionice chronic');
const WRITERS = words('mkdir touch chmod chown chgrp attrib icacls tee truncate patch split csplit gzip gunzip bzip2 bunzip2 xz unxz zstd 7z zip unzip');
const DELETERS = words('rm rmdir unlink del erase rd');
const SHREDDERS = words('shred wipe srm');
const MOVERS = words('mv move ren rename cp copy xcopy robocopy install ln');
const SYSTEM = words(`sudo doas su runas pkexec systemctl service launchctl crontab at batch shutdown reboot poweroff halt mount
  umount useradd userdel usermod groupadd passwd chsh chpasswd visudo ufw iptables ip6tables nft firewall-cmd netsh reg regedit
  setx sc schtasks defaults apt apt-get aptitude dpkg yum dnf rpm zypper pacman apk brew port choco winget scoop snap flatpak
  fdisk parted diskpart format sysctl modprobe insmod rmmod hostnamectl timedatectl update-alternatives ldconfig chroot killall
  pkill`);
const SENDERS = words('ssh scp sftp nc ncat netcat socat telnet ftp tftp mail sendmail mutt');
const REMOTE_CLIS = words('gh glab hub aws gcloud gsutil bq az kubectl oc helm terraform tofu pulumi vercel netlify wrangler fly flyctl heroku supabase firebase doctl railway stripe');
const PACKAGERS = words('npm pnpm yarn bun');
const RUNNERS = words('npx pnpx bunx');
const HOME_INSTALLERS = words('pip pip3 pipx gem cargo go');
const SHELLS = words('bash sh zsh dash ksh fish');
const SCRIPTING = words('node nodejs deno python python2 python3 py pypy perl ruby php');

const READ_VERBS = words(`view list ls get show status describe diff log logs help version info inspect search check checks cat watch
  whoami top explain outdated read browse tail print validate plan output verify ping doctor why find fetch`);
const LOCAL_VERBS = words('clone checkout download fmt init');
const PUBLISH_VERBS = words('push publish unpublish deploy release upload send post ship promote submit deprecate');
// The publications among them: a human gate in every mode (the others are remote changes, left to the auto mode classifier).
const PUBLICATION = words('publish unpublish release deprecate');
const DESTROY_VERBS = words('delete destroy drop purge truncate wipe nuke kill kill-server killall terminate prune erase flush remove rm uninstall');
const PACKAGE_READ = words('view info show ls list outdated search whoami help explain why root prefix bin ping doctor query audit config -v --version');
const PACKAGE_NETWORK = words('publish unpublish deprecate dist-tag owner access adduser login logout token team org hook star');
const PACKAGE_BUILTIN = words(`install i ci add remove uninstall rm un unlink update up upgrade test t tst start stop restart exec x dlx
  create init link rebuild rb prune dedupe ddp version pack cache fund set install-test it cit workspace workspaces approve`);
const GENERATED = words('dist build out coverage node_modules target .next .nuxt .svelte-kit .turbo .cache .parcel-cache __pycache__ .pytest_cache .venv venv tmp temp .tmp');
const GOVERNANCE_DIRS = words('.leashr .mission .git');

// publish: a network effect that is a publication (package, release, tag, merge, deploy): a human gate in every mode.
const effectOf = (effect, why, publish = false) => (publish ? { effect, why, publish } : { effect, why });
const worst = (a, b) => (!a ? b : !b ? a : RANK[b.effect] > RANK[a.effect] || (RANK[b.effect] === RANK[a.effect] && b.publish && !a.publish) ? b : a);
const oneLine = (text, max = 70) => {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

// ---- Reading the shell ---------------------------------------------------------------------------------------------

const DYN = '\u0000';
const VAR_OPEN = '\u0001';
const VAR_CLOSE = '\u0002';
const VAR_REF = /\u0001([^\u0002]*)\u0002/g;

function resolveText(text, env) {
  let dyn = false;
  const value = String(text).replace(VAR_REF, (whole, name) => {
    if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== null) return env[name];
    dyn = true;
    return DYN;
  });
  return { value, dyn };
}

function resolveWord(word, env) {
  if (!word || !word.v.includes(VAR_OPEN)) return word;
  const { value, dyn } = resolveText(word.v, env);
  return { ...word, v: value, dyn: word.dyn || dyn };
}

// Index of the ")" that closes the "(" before `start`, quotes and nesting respected; -1 when absent.
function closeParen(text, start) {
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') i += 1;
    else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return -1;
      i = j;
    } else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Tokens: { t: 'word', v, dyn } | { t: 'op', v } | { t: 'redir', v }; substitutions found on the way go to subs,
// heredoc bodies to the token list as { t: 'heredoc', body }. null when a quote is not closed.
function lex(text, env, subs) {
  const tokens = [];
  let word = '';
  let open = false;
  let dyn = false;
  let pending = [];
  const flush = () => {
    if (open) tokens.push({ t: 'word', v: word, dyn });
    word = '';
    open = false;
    dyn = false;
  };
  // A variable is resolved when its command is judged (resolveWord), so X=a; ... $X sees the assignment before it.
  const variable = (name) => `${VAR_OPEN}${name}${VAR_CLOSE}`;
  // $... at i; returns the index after it.
  const dollar = (i) => {
    const next = text[i + 1];
    if (next === '(' && text[i + 2] === '(') {
      const end = text.indexOf('))', i + 3);
      word += '0';
      return end < 0 ? text.length : end + 2;
    }
    if (next === '(') {
      const end = closeParen(text, i + 2);
      if (end < 0) return -1;
      subs.push(text.slice(i + 2, end));
      word += DYN;
      dyn = true;
      return end + 1;
    }
    if (next === '{') {
      const end = text.indexOf('}', i + 2);
      if (end < 0) return -1;
      const name = /^[A-Za-z_]\w*/.exec(text.slice(i + 2, end));
      word += name ? variable(name[0]) : DYN;
      if (!name) dyn = true;
      return end + 1;
    }
    const name = /^(?:[A-Za-z_]\w*|[0-9?#@*$!-])/.exec(text.slice(i + 1, i + 200));
    if (!name) {
      word += '$';
      return i + 1;
    }
    word += variable(name[0]);
    return i + 1 + name[0].length;
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] !== '\n') {
        word += text[i + 1] || '';
        open = true;
      }
      i += 2;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word += text.slice(i + 1, end);
      open = true;
      i = end + 1;
    } else if (ch === '"') {
      open = true;
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && '$`"\\\n'.includes(text[i + 1])) {
          if (text[i + 1] !== '\n') word += text[i + 1];
          i += 2;
        } else if (text[i] === '$') {
          i = dollar(i);
          if (i < 0) return null;
        } else if (text[i] === '`') {
          const end = text.indexOf('`', i + 1);
          if (end < 0) return null;
          subs.push(text.slice(i + 1, end));
          word += DYN;
          dyn = true;
          i = end + 1;
        } else {
          word += text[i];
          i += 1;
        }
      }
      if (i >= text.length) return null;
      i += 1;
    } else if (ch === '$' && text[i + 1] === "'") {
      const end = text.indexOf("'", i + 2);
      if (end < 0) return null;
      word += text.slice(i + 2, end);
      open = true;
      i = end + 1;
    } else if (ch === '$') {
      open = true;
      i = dollar(i);
      if (i < 0) return null;
    } else if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) return null;
      subs.push(text.slice(i + 1, end));
      word += DYN;
      dyn = true;
      open = true;
      i = end + 1;
    } else if (ch === '#' && !open) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
    } else if ((ch === '<' || ch === '>') && text[i + 1] === '(') {
      flush();
      const end = closeParen(text, i + 2);
      if (end < 0) return null;
      subs.push(text.slice(i + 2, end));
      tokens.push({ t: 'word', v: DYN, dyn: true });
      i = end + 1;
    } else if (ch === '<' || ch === '>' || (ch === '&' && text[i + 1] === '>')) {
      const fd = open && /^\d+$/.test(word) && !dyn;
      if (fd) {
        word = '';
        open = false;
      } else flush();
      const op = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<&|<>|>|<)/.exec(text.slice(i, i + 3))[0];
      i += op.length;
      tokens.push({ t: 'redir', v: op });
      if (op === '<<' || op === '<<-') {
        const tag = /^[ \t]*(["']?)([A-Za-z_][\w-]*)\1/.exec(text.slice(i, i + 200));
        if (tag) {
          pending.push({ tag: tag[2], strip: op === '<<-' });
          i += tag[0].length;
        }
      }
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      flush();
      let op = ch;
      if ((ch === '&' || ch === '|' || ch === ';') && text[i + 1] === ch) op = ch + ch;
      else if (ch === '|' && text[i + 1] === '&') op = '|&';
      tokens.push({ t: 'op', v: op === '\n' ? ';' : op });
      i += op.length;
      if (ch === '\n' && pending.length) {
        for (const doc of pending) {
          const lines = [];
          let found = false;
          while (i < text.length) {
            const end = text.indexOf('\n', i);
            const line = text.slice(i, end < 0 ? text.length : end);
            i = end < 0 ? text.length : end + 1;
            if ((doc.strip ? line.replace(/^\t+/, '') : line).trim() === doc.tag) {
              found = true;
              break;
            }
            lines.push(line);
          }
          tokens.push({ t: 'heredoc', body: lines.join('\n'), closed: found });
        }
        pending = [];
      }
    } else if (/\s/.test(ch)) {
      flush();
      i += 1;
    } else if (ch === '~' && !open && (text[i + 1] === undefined || /[/\s;|&)]/.test(text[i + 1]))) {
      word += env.HOME;
      open = true;
      i += 1;
    } else {
      word += ch;
      open = true;
      i += 1;
    }
  }
  flush();
  return tokens;
}

// Simple commands: { words, redirs: [{ op, target }], heredoc, pipedIn }.
function commandsOfTokens(tokens) {
  const commands = [];
  let current = null;
  let pipedIn = false;
  const start = () => {
    if (!current) current = { words: [], redirs: [], heredoc: null, hereString: null, pipedIn };
    return current;
  };
  for (let k = 0; k < tokens.length; k += 1) {
    const token = tokens[k];
    if (token.t === 'op') {
      if (current) commands.push(current);
      current = null;
      pipedIn = token.v === '|' || token.v === '|&';
    } else if (token.t === 'redir') {
      const heredoc = token.v === '<<' || token.v === '<<-';
      const target = !heredoc && tokens[k + 1] && tokens[k + 1].t === 'word' ? tokens[k + 1] : null;
      if (target) k += 1;
      const command = start();
      if (token.v === '<<<') command.hereString = target ? target.v : '';
      else if (!heredoc) command.redirs.push({ op: token.v, target });
      else start();
    } else if (token.t === 'heredoc') {
      // the body belongs to the command that opened it, the last one before this newline
      const owner = current || commands[commands.length - 1];
      if (owner) owner.heredoc = token.body;
    } else start().words.push(token);
  }
  if (current) commands.push(current);
  return commands;
}

// ---- Paths ---------------------------------------------------------------------------------------------------------

const IS_WIN = process.platform === 'win32';

function absolute(raw, base) {
  let text = raw.replace(/\\/g, '/');
  const msys = /^\/([a-zA-Z])(\/|$)/.exec(text);
  if (IS_WIN && msys) text = `${msys[1]}:/${text.slice(3)}`;
  return path.resolve(base, text).replace(/\\/g, '/');
}

const keyOf = (abs) => (IS_WIN ? abs.toLowerCase() : abs);
const within = (key, root) => key === root || key.startsWith(root.endsWith('/') ? root : `${root}/`);

function makeContext({ project, cwd, env = process.env }) {
  const home = os.homedir().replace(/\\/g, '/');
  const projectAbs = absolute(project, process.cwd());
  // A rooted "/tmp" lands on the drive of the project on Windows, as a command's "/tmp/x" does (not on the drive of
  // this process: on a CI runner the checkout is on D: and the temp folder on C:).
  const temps = [os.tmpdir(), env.TEMP, env.TMP, env.TMPDIR, '/tmp', '/var/tmp'].filter(Boolean).map((dir) => keyOf(absolute(dir, projectAbs)));
  return {
    project: keyOf(projectAbs),
    projectAbs,
    cwd: cwd ? absolute(cwd, projectAbs) : projectAbs,
    home,
    temps,
    env: {
      HOME: home,
      USERPROFILE: home,
      TEMP: (env.TEMP || os.tmpdir()).replace(/\\/g, '/'),
      TMP: (env.TMP || os.tmpdir()).replace(/\\/g, '/'),
      TMPDIR: (env.TMPDIR || os.tmpdir()).replace(/\\/g, '/'),
      PWD: null,
      OLDPWD: null,
    },
    depth: 0,
    files: { read: 0 },
    scriptDir: null,
  };
}

// Where a path lands: none (/dev/null), device, governance, temp, project, outside, or null when it cannot be known.
function placeOf(raw, ctx) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw);
  if (/^&?\d*$/.test(text) || text === '-') return { place: 'none' };
  // Closed by default: a value not known whole (a variable), a shell word the shell may still expand (glob, brace,
  // ~user, $, backquote) or that holds a space (a command line, not a path) has no known place. Tool paths are literal.
  if (text.includes(DYN)) return null;
  if (!ctx.literal && (/[*?[\]{}$`\s]/.test(text) || /^~[^/\\]/.test(text))) return null;
  if (/^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(text) || /^nul$/i.test(text)) return { place: 'none', abs: text };
  if (text.startsWith('/dev/')) return { place: 'device', abs: text };
  if (!ctx.cwd && !/^(?:[a-zA-Z]:)?[\\/]/.test(text)) return null;
  const abs = absolute(text, ctx.cwd || '/');
  const key = keyOf(abs);
  const parts = key.split('/');
  if (parts.some((part) => GOVERNANCE_DIRS.has(part)) || parts.some((part, index) => part === '.claude' && /^settings/.test(parts[index + 1] || ''))) return { place: 'governance', abs };
  if (within(key, ctx.project)) return { place: 'project', abs };
  if (ctx.temps.some((dir) => within(key, dir))) return { place: 'temp', abs };
  return { place: 'outside', abs };
}

const looksLikePath = (word) => /[/\\]/.test(word) || /^(?:\.{1,2}|~)$/.test(word) || /^\.[\w-]/.test(word) || /^[\w-]+\.[A-Za-z0-9]{1,6}$/.test(word);

function writeEffect(raw, ctx, why) {
  const where = placeOf(raw, ctx);
  if (!where) return effectOf('unknown', why);
  if (where.place === 'none') return null;
  if (where.place === 'device') return effectOf('irreversible', why);
  if (where.place === 'governance') return effectOf('governance', why);
  if (where.place === 'outside') return effectOf('outside', why);
  return effectOf('worktree', why);
}

// Whether git brings the path back: tracked and unchanged (a deleted path then only needs a checkout).
function gitClean(abs) {
  let dir = abs.replace(/[*?[].*$/, '');
  while (dir && !fs.existsSync(dir)) {
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  if (!dir) return null;
  const cwd = fs.statSync(dir).isDirectory() ? dir : path.dirname(dir);
  const result = spawnSync('git', ['-C', cwd, 'status', '--porcelain', '--ignored', '--untracked-files=all', '--', abs], { encoding: 'utf8', timeout: 1500, windowsHide: true });
  if (result.status !== 0) return null;
  return result.stdout.trim() === '';
}

function recoverable(abs, ctx) {
  const relative = keyOf(abs).slice(ctx.project.length).split('/');
  if (relative.some((part) => GENERATED.has(part))) return true;
  return gitClean(abs);
}

function deleteEffect(raw, ctx, why) {
  const where = placeOf(raw, ctx);
  if (!where) return effectOf('unknown', why);
  if (where.place === 'none' || where.place === 'temp') return where.place === 'none' ? null : effectOf('recoverable', why);
  if (where.place === 'project') {
    const back = recoverable(where.abs, ctx);
    // outside a git repository nothing tells whether the files can come back
    return back ? effectOf('recoverable', why) : back === null ? effectOf('unknown', `${why}: not in a git repository`) : effectOf('irreversible', why);
  }
  return writeEffect(raw, ctx, why);
}


// ---- Programs ------------------------------------------------------------------------------------------------------

const isFlag = (word) => /^-/.test(word.v) && word.v !== '-';
const values = (list) => list.map((word) => word.v);
const baseName = (word) => word.replace(/\\/g, '/').split('/').pop().replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();

function cwdEffect(ctx, why, local = 'worktree') {
  const where = ctx.cwd ? placeOf('.', ctx) : null;
  if (!where) return effectOf('unknown', why);
  if (where.place === 'outside') return effectOf('outside', `${why} (in ${oneLine(where.abs, 40)})`);
  if (where.place === 'governance') return effectOf('governance', why);
  return effectOf(local, why);
}

function urlsOf(list) {
  const urls = [];
  for (const value of list) for (const match of String(value).matchAll(/https?:\/\/([^/\s:'"]+)/gi)) urls.push(match[1].toLowerCase());
  return urls;
}
const isLocalHost = (host) => /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])$/.test(host);

// Interpreter code (node -e, python -c, a heredoc fed to python): judged by what its calls can do.
const CODE_SPAWN = /\b(?:child_process|execSync|execFileSync|spawnSync|execFile|spawn|fork|exec|system|popen|Popen|subprocess|shell_exec|passthru|proc_open|Open3)\b/;
const CODE_NET = /\b(?:fetch|XMLHttpRequest|WebSocket|axios|urlopen|urllib|requests|httpx|aiohttp|socket|smtplib|ftplib|LWP|curl_exec|fsockopen)\b|\bhttps?\.(?:request|get)\b|\bnet\.connect\b|\btls\.connect\b|\bhttp\.client\b|Net::HTTP/;
const CODE_DELETE = /\b(?:unlink|unlinkSync|rmSync|rmdirSync|rmdir|rmtree|removedirs|truncateSync)\b|\bos\.remove\b|\bfs\.rm\b|\bfs\.promises\.rm\b|\bFileUtils\.rm/;
const CODE_WRITE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdirSync|mkdir|mkdtempSync|mkdtemp|renameSync|copyFileSync|copyFile|cpSync|symlinkSync|chmodSync|write_text|write_bytes|makedirs|file_put_contents)\b|\bshutil\.(?:copy\w*|move)\b|\bos\.(?:rename|replace|mkdir)\b|\bfs\.(?:rename|cp)\b|\bFile\.write\b|\bIO\.write\b|\bopen\s*\(/;
const CODE_WRITE_MODE = /['"](?:w|a|x|r\+|w\+|a\+)b?['"]/;
const CODE_HOME = /\b(?:homedir|expanduser|Path\.home|USERPROFILE)\b|\benv\.HOME\b|ENV\[['"]HOME/;

// ---- Code and scripts (node, python): what their calls do --------------------------------------------------------

const MAX_SCRIPT = 64 * 1024;
const MAX_FILES = 12;
const IDENT = /^[A-Za-z_$][\w$]*$/;

// Index after the string that starts at i (' " `), or -1. A template literal is read up to its closing backtick.
function skipString(text, i) {
  const quote = text[i];
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === '\\') j += 1;
    else if (text[j] === quote) return j + 1;
    else if (text[j] === '\n' && quote !== '`') return -1;
  }
  return -1;
}

// The top-level arguments of the call whose "(" is at `open`, as texts; null when it is not closed.
function callArgs(text, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipString(text, i);
      if (end < 0) return null;
      i = end - 1;
    } else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const last = text.slice(start, i).trim();
        if (last || args.length) args.push(last);
        return args;
      }
    } else if (ch === ',' && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}

function literalOf(expr) {
  const text = String(expr || '').trim();
  if (!/^['"`]/.test(text) || skipString(text, 0) !== text.length) return null;
  const body = text.slice(1, -1);
  if (text[0] === '`' && body.includes('${')) return null;
  return body.replace(/\\(.)/g, '$1');
}

const TMP_EXPR = /mkdtemp|tmpdir\s*\(\s*\)|gettempdir|TemporaryDirectory/;
const HOME_EXPR = /homedir\s*\(\s*\)|expanduser|Path\.home\s*\(/;

// Where a path expression of the code lands: { path } (absolute or relative to the cwd), { temp }, or { dyn }.
function pathExpr(expr, scope) {
  const text = String(expr || '').trim();
  const literal = literalOf(text);
  if (literal !== null) return { path: literal };
  if (TMP_EXPR.test(text) && !/[,+]/.test(text)) return { temp: true };
  if (HOME_EXPR.test(text) && !/[,+]/.test(text)) return { path: scope.homePath };
  if (IDENT.test(text)) {
    if (scope.tmp.has(text)) return { temp: true };
    if (scope.homeNames.has(text)) return { path: scope.homePath };
    if (text === '__dirname') return { path: scope.dir };
    if (scope.vars && scope.vars.has(text)) return scope.vars.get(text);
    return { dyn: true };
  }
  if (/^process\.cwd\s*\(\s*\)$/.test(text)) return { path: scope.cwd };
  const join = /^(?:path\.(?:join|resolve)|os\.path\.join|Path)\s*\(/.exec(text);
  if (join) {
    const args = callArgs(text, join[0].length - 1);
    if (!args || !args.length) return { dyn: true };
    const base = pathExpr(args[0], scope);
    const tail = args.slice(1).map((arg) => literalOf(arg));
    if (base.temp) return { temp: true };
    const rest = tail.map((part) => (part === null ? DYN : part)).join('/');
    if (base.path !== undefined) return { path: rest ? `${base.path}/${rest}` : base.path };
    return { dyn: true, tail: tail.filter((part) => part !== null).join('/') };
  }
  return { dyn: true };
}

// Variables that hold a temp folder or the home folder (const x = mkdtempSync(...), y = path.join(x, ...)).
function namesOf(text, scope) {
  const assignments = [...text.matchAll(/(?:\b(?:const|let|var)\s+|^[ \t]*)([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/gm)];
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [, name, rhs] of assignments) {
      const where = TMP_EXPR.test(rhs) ? { temp: true } : HOME_EXPR.test(rhs) ? { path: scope.homePath } : pathExpr(rhs, scope);
      if (where.temp) scope.tmp.add(name);
      else if (where.path === scope.homePath) scope.homeNames.add(name);
      else if (where.path !== undefined || where.tail) scope.vars.set(name, where);
    }
  }
}

const NODE_SPAWN = new Set(['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']);
const NODE_WRITE = { writeFile: 0, writeFileSync: 0, appendFile: 0, appendFileSync: 0, createWriteStream: 0, mkdir: 0, mkdirSync: 0, copyFile: 1, copyFileSync: 1, cp: 1, cpSync: 1, rename: 1, renameSync: 1, symlink: 1, symlinkSync: 1 };
const NODE_DELETE = new Set(['rm', 'rmSync', 'unlink', 'unlinkSync', 'rmdir', 'rmdirSync', 'truncate', 'truncateSync']);
const PY_SPAWN = /^(?:subprocess\.(?:run|call|check_call|check_output|Popen)|os\.(?:system|popen|exec\w*|spawn\w*))$/;
const PY_WRITE = { 'os.makedirs': 0, 'os.mkdir': 0, 'shutil.copy': 1, 'shutil.copy2': 1, 'shutil.copyfile': 1, 'shutil.copytree': 1, 'shutil.move': 1, 'os.rename': 1, 'os.replace': 1 };
const PY_DELETE = new Set(['os.remove', 'os.unlink', 'os.rmdir', 'os.removedirs', 'shutil.rmtree']);
const NET_NODE = /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\baxios\b|\bhttps?\.(?:request|get)\s*\(|\bnet\.connect\b|\btls\.connect\b|(?:require\s*\(\s*|from\s+)['"](?:node:)?(?:https?|net|tls|dgram)['"]/;
const NET_PY = /\b(?:urllib|requests|httpx|aiohttp|socket|smtplib|ftplib|http\.client)\b/;

// The command a spawn call runs, as words for simple(): a literal program and its literal arguments; a path built
// from a variable keeps its literal tail as a hint (path.join(root, 'scripts/x.js')).
function argvWords(progExpr, listExpr, scope, prefix = []) {
  const prog = /^process\.execPath$/.test(progExpr) ? 'node' : /^sys\.executable$/.test(progExpr) ? 'python' : literalOf(progExpr);
  const words = [...prefix, prog === null ? { t: 'word', v: DYN, dyn: true } : { t: 'word', v: prog, dyn: false }];
  if (listExpr === undefined) return words;
  const list = String(listExpr).trim();
  if (!list.startsWith('[')) return [...words, { t: 'word', v: DYN, dyn: true }];
  const items = callArgs(`(${list.slice(1, -1)})`, 0) || [];
  for (const item of items) {
    const literal = literalOf(item);
    if (literal !== null) {
      words.push({ t: 'word', v: literal, dyn: false });
      continue;
    }
    const where = pathExpr(item, scope);
    if (where.path !== undefined && !where.path.includes(DYN)) words.push({ t: 'word', v: where.path, dyn: false });
    else if (where.temp) words.push({ t: 'word', v: `${os.tmpdir().replace(/\\/g, '/')}/x`, dyn: false });
    else words.push({ t: 'word', v: DYN, dyn: true, hint: where.tail || null });
  }
  return words;
}

function codeEffect(code, ctx, why, lang, file = null, scriptArgs = []) {
  if (lang !== 'node' && !/^py|^python/.test(lang)) return legacyCodeEffect(code, ctx, why, lang);
  const text = String(code);
  if (text.length > MAX_SCRIPT) return effectOf('unknown', `${why}: code too long to read`);
  const scope = { dir: file ? path.dirname(file).replace(/\\/g, '/') : ctx.cwd || ctx.projectAbs, cwd: ctx.cwd || ctx.projectAbs, homePath: ctx.home, tmp: new Set(), homeNames: new Set(), vars: new Map() };
  namesOf(text, scope);
  const inner = { ...ctx, depth: ctx.depth + 1, scriptDir: scope.dir };
  const node = lang === 'node';
  let result = effectOf('read', why);
  if ((node ? NET_NODE : NET_PY).test(text)) {
    const hosts = urlsOf([text]);
    result = worst(result, hosts.length && hosts.every(isLocalHost) ? cwdEffect(ctx, why) : effectOf('network', `${why}: network call`));
  }
  const cpImported = node ? /(?:require\s*\(\s*|from\s+)['"](?:node:)?child_process['"]/.test(text) : /\bimport\s+subprocess\b|\bfrom\s+subprocess\s+import\b|\bos\.(?:system|popen|exec|spawn)/.test(text);
  const cpAliases = new Set(['child_process']);
  for (const match of text.matchAll(/\b(?:const|let|var|import)\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s*(?:=\s*require\s*\(\s*|from\s+)['"](?:node:)?child_process['"]/g)) cpAliases.add(match[1]);
  const cpNames = new Set();
  for (const match of text.matchAll(/\{([^}]*)\}\s*(?:=\s*require\s*\(\s*|from\s+)['"](?:node:)?child_process['"]/g)) {
    for (const part of match[1].split(',')) {
      const local = part.trim().split(/\s*:\s*|\s+as\s+/).pop();
      if (local) cpNames.add(local);
    }
  }
  let spawns = 0;
  let writes = false;
  const calls = [];
  for (const match of text.matchAll(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    if (match.index > 0 && text[match.index - 1] === '.') continue;
    calls.push({ name: match[1], open: match.index + match[0].length - 1 });
    if (calls.length > 2000) return effectOf('unknown', `${why}: too many calls to read`);
  }
  for (const match of text.matchAll(/require\s*\(\s*['"](?:node:)?child_process['"]\s*\)\s*\.\s*(\w+)\s*\(/g)) calls.push({ name: `child_process.${match[1]}`, open: match.index + match[0].length - 1 });
  for (const { name, open } of calls) {
    const parts = name.split('.');
    const last = parts[parts.length - 1];
    const owner = parts.slice(0, -1).join('.');
    const args = () => callArgs(text, open);
    if (node) {
      const spawnCall = NODE_SPAWN.has(last) && cpImported && (owner ? cpAliases.has(owner) : cpNames.has(last));
      if (spawnCall) {
        spawns += 1;
        const list = args();
        if (!list || !list.length) return worst(result, effectOf('unknown', `${why}: runs a command it builds at run time`));
        if (last === 'exec' || last === 'execSync') {
          const shell = literalOf(list[0]);
          result = worst(result, shell === null ? effectOf('unknown', `${why}: runs a command it builds at run time`) : classifyShell(shell, { ...inner, env: { ...inner.env } }, `${why} > ${oneLine(shell, 40)}`));
        } else {
          const words = last === 'fork' ? argvWords("'node'", `[${list[0]}${list[1] && list[1].startsWith('[') ? `, ${list[1].slice(1, -1)}` : ''}]`, scope) : argvWords(list[0], list[1], scope);
          result = worst(result, simple({ words, redirs: [], heredoc: null, hereString: null, pipedIn: false }, inner, `${why} > ${oneLine(words.map((w) => (w.dyn ? '?' : w.v)).join(' '), 40)}`));
        }
        continue;
      }
      if (owner && !/^(?:fs|fsp|fsPromises|promises|fs\.promises)$/.test(owner)) continue;
      if (Object.prototype.hasOwnProperty.call(NODE_WRITE, last) || NODE_DELETE.has(last)) {
        const list = args();
        const target = list && list[NODE_DELETE.has(last) ? 0 : NODE_WRITE[last]];
        if (!target) continue;
        writes = true;
        result = worst(result, targetEffect(pathExpr(target, scope), NODE_DELETE.has(last), ctx, why, scriptArgs));
      }
    } else {
      if (PY_SPAWN.test(name) || (/^(?:run|call|check_call|check_output|Popen)$/.test(name) && /\bfrom\s+subprocess\s+import\b/.test(text))) {
        spawns += 1;
        const list = args();
        const first = list && list[0];
        const shell = first ? literalOf(first) : null;
        if (shell !== null) result = worst(result, classifyShell(shell, { ...inner, env: { ...inner.env } }, `${why} > ${oneLine(shell, 40)}`));
        else if (first && first.startsWith('[')) {
          const items = callArgs(`(${first.slice(1, -1)})`, 0) || [];
          const words = argvWords(items[0] || '', `[${items.slice(1).join(',')}]`, scope);
          result = worst(result, simple({ words, redirs: [], heredoc: null, hereString: null, pipedIn: false }, inner, why));
        } else return worst(result, effectOf('unknown', `${why}: runs a command it builds at run time`));
        continue;
      }
      if (name === 'open') {
        const list = args();
        if (list && list.slice(1).some((arg) => /^(?:mode\s*=\s*)?['"][rbt]*[wax+]/.test(arg))) {
          writes = true;
          result = worst(result, targetEffect(pathExpr(list[0], scope), false, ctx, why));
        }
      } else if (Object.prototype.hasOwnProperty.call(PY_WRITE, name) || PY_DELETE.has(name)) {
        const list = args();
        const target = list && list[PY_DELETE.has(name) ? 0 : PY_WRITE[name]];
        if (!target) continue;
        writes = true;
        result = worst(result, targetEffect(pathExpr(target, scope), PY_DELETE.has(name), ctx, why, scriptArgs));
      } else if (/\.(?:write_text|write_bytes)$/.test(name)) {
        writes = true;
        result = worst(result, cwdEffect(ctx, why));
      }
    }
  }
  if (cpImported && !spawns) return worst(result, effectOf('unknown', `${why}: hands out a way to run commands`));
  if (writes && (/\bhomedir\b|\bexpanduser\b|Path\.home\b/.test(text))) result = worst(result, effectOf('outside', `${why}: works in the home folder`));
  if (node) {
    for (const match of text.matchAll(/(?:require\s*\(\s*|\bfrom\s+|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      result = worst(result, moduleEffect(match[1], scope.dir, inner, why));
      if (RANK[result.effect] >= RANK.unknown) break;
    }
  }
  return result;
}

function targetEffect(where, deletes, ctx, why, scriptArgs = []) {
  if (where.temp) return effectOf(deletes ? 'recoverable' : 'worktree', why);
  if (where.path !== undefined) return deletes ? deleteEffect(where.path, ctx, why) : writeEffect(where.path, ctx, why);
  if (where.tail && where.tail.split('/').some((part) => GOVERNANCE_DIRS.has(part))) return effectOf('unknown', `${why}: writes ${oneLine(where.tail, 30)} under a folder chosen at run time`);
  // a path chosen at run time: the code's own folder, unless the script was handed a path outside the project
  const handed = scriptArgs.find((word) => !word.dyn && looksLikePath(word.v) && !/^https?:/i.test(word.v) && (placeOf(word.v, ctx) || { place: 'outside' }).place === 'outside');
  if (deletes && handed) return effectOf('unknown', `${why}: deletes a path chosen at run time, given ${oneLine(handed.v, 30)}`);
  return cwdEffect(ctx, why);
}

// sed, closed by default: it is judged only when every option is in a short known list and the script fits a strict
// grammar of stream edits (addresses, p P d D n N q Q = l g G h H x, y, s with the flags g p I i and a number). Any
// other option (an abbreviation, -f, --file, a glued -e value), command (w W e r R a i c...) or form is unknown.
const SED_FLAGS = /^-[nErsuz]+$/;
const SED_LONG = words('--quiet --silent --regexp-extended --null-data --separate --unbuffered');
function sedEffect(args, ctx, why) {
  const unknown = (detail) => effectOf('unknown', `${why}: ${detail}`);
  const scripts = [];
  const files = [];
  let inPlace = false;
  let given = false;
  for (let k = 0; k < args.length; k += 1) {
    const word = args[k];
    const v = word.v;
    if (word.dyn) return unknown('sed argument from a variable');
    if (v === '--') {
      files.push(...args.slice(k + 1).map((next) => next.v));
      break;
    }
    if (v === '-e' || v === '--expression' || /^-[nErsuz]+e$/.test(v)) {
      if (!args[k + 1]) return unknown('sed option without its value');
      scripts.push(args[++k].v);
      given = true;
    } else if (v.startsWith('--expression=')) {
      scripts.push(v.slice('--expression='.length));
      given = true;
    } else if (v === '-i' || v === '--in-place' || /^(?:-i|--in-place=)\.[\w.-]+$/.test(v)) {
      inPlace = true;
    } else if (SED_FLAGS.test(v) || SED_LONG.has(v)) {
      continue;
    } else if (v.startsWith('-') && v !== '-') {
      return unknown(`sed option ${oneLine(v, 30)} not read`);
    } else if (!given) {
      scripts.push(v);
      given = true;
    } else {
      files.push(v);
    }
  }
  if (!scripts.length) return unknown('sed without a script');
  if (!scripts.every(sedPlain)) return unknown('sed script that may write, run or read another file');
  let result = shellReads(files, ctx, why);
  if (inPlace) {
    if (!files.length) return unknown('sed -i without a file');
    for (const file of files) result = worst(result, writeEffect(file, ctx, why) || effectOf('unknown', why));
  }
  return result;
}

// True only for a script made of stream edits: anything this grammar does not know is not plain.
function sedPlain(text) {
  let i = 0;
  let depth = 0;
  const regex = (delim) => {
    for (i += 1; i < text.length; i += 1) {
      if (text[i] === '\n') return false;
      if (text[i] === '\\') i += 1;
      else if (text[i] === delim) {
        i += 1;
        return true;
      }
    }
    return false;
  };
  const address = () => {
    if (/\d/.test(text[i])) {
      while (/\d/.test(text[i] || '')) i += 1;
      return true;
    }
    if (text[i] === '$') {
      i += 1;
      return true;
    }
    if (text[i] === '/') {
      if (!regex('/')) return false;
      if (text[i] === 'I') i += 1;
      return true;
    }
    return null;
  };
  const end = () => i >= text.length || /[\s;}]/.test(text[i]);
  while (i < text.length) {
    const ch = text[i];
    if (/[\s;]/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
      i += 1;
      continue;
    }
    const first = address();
    if (first === false) return false;
    if (first && text[i] === ',') {
      i += 1;
      if (!address()) return false;
    }
    while (text[i] === ' ') i += 1;
    if (text[i] === '!') i += 1;
    while (text[i] === ' ') i += 1;
    const command = text[i];
    if (command === undefined) return false;
    if (command === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if ('pPdDnNgGhHx='.includes(command)) {
      i += 1;
      if (!end()) return false;
    } else if (command === 'q' || command === 'Q' || command === 'l') {
      i += 1;
      while (text[i] === ' ') i += 1;
      while (/\d/.test(text[i] || '')) i += 1;
      if (!end()) return false;
    } else if (command === 's' || command === 'y') {
      const delim = text[i + 1];
      if (!delim || !'/#|:,@'.includes(delim)) return false;
      i += 1;
      if (!regex(delim)) return false;
      i -= 1;
      if (!regex(delim)) return false;
      if (command === 's') while (/[gpIi0-9]/.test(text[i] || '')) i += 1;
      if (!end()) return false;
    } else {
      return false;
    }
  }
  return depth === 0;
}

function readScript(candidates, ctx) {
  for (const candidate of candidates) {
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_SCRIPT || ctx.files.read >= MAX_FILES) return { file: candidate, text: null };
    ctx.files.read += 1;
    return { file: candidate, text: fs.readFileSync(candidate, 'utf8') };
  }
  return null;
}

function moduleEffect(spec, dir, ctx, why) {
  if (ctx.depth > MAX_DEPTH) return effectOf('unknown', `${why}: modules nested too deep`);
  const base = absolute(spec, dir);
  const found = readScript([base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`], ctx);
  if (!found || found.text === null) return effectOf('unknown', `${why}: module ${oneLine(spec, 30)} not readable`);
  return codeEffect(found.text, ctx, why, 'node', found.file);
}

// A script run by its path (node scripts/x.js, bash deploy.sh): its file is read, up to 64 KB, and judged like code.
function scriptEffect(word, lang, ctx, why, scriptArgs = []) {
  if (ctx.depth > MAX_DEPTH) return effectOf('unknown', `${why}: scripts nested too deep`);
  const bases = [ctx.cwd, ctx.scriptDir, ctx.projectAbs].filter(Boolean);
  let candidates;
  if (word.dyn) candidates = word.hint ? bases.map((dir) => absolute(word.hint, dir)) : [];
  else candidates = [absolute(word.v, ctx.cwd || ctx.projectAbs)];
  if (lang === 'node') candidates = candidates.flatMap((file) => (/\.[cm]?[jt]s$/.test(file) ? [file] : [file, `${file}.js`]));
  const found = candidates.length ? readScript(candidates, ctx) : null;
  const name = word.dyn ? word.hint || '?' : word.v;
  if (!found || found.text === null) return effectOf('unknown', `${why}: runs the script ${oneLine(name, 40)}${found ? ' (too long to read)' : ''}`);
  const inner = { ...ctx, depth: ctx.depth + 1, scriptDir: path.dirname(found.file).replace(/\\/g, '/'), env: { ...ctx.env } };
  if (lang === 'shell') return classifyShell(found.text, inner, why);
  return codeEffect(found.text, ctx, why, lang, found.file, scriptArgs);
}

function legacyCodeEffect(code, ctx, why, lang) {
  const text = String(code).slice(0, MAX_CODE);
  if (text.length >= MAX_CODE) return effectOf('unknown', why);
  if (CODE_SPAWN.test(text) || (lang !== 'node' && text.includes('`'))) return effectOf('unknown', `${why}: runs other commands`);
  let result = effectOf('read', why);
  if (CODE_NET.test(text)) {
    const hosts = urlsOf([text]);
    result = worst(result, hosts.length && hosts.every(isLocalHost) ? effectOf('worktree', why) : effectOf('network', `${why}: network call`));
  }
  const opensForWrite = /\bopen\s*\(/.test(text) ? CODE_WRITE_MODE.test(text) : true;
  const deletes = CODE_DELETE.test(text);
  const writes = CODE_WRITE.test(text) && opensForWrite;
  if (deletes || writes) {
    if (CODE_HOME.test(text)) return worst(result, effectOf('outside', `${why}: writes under the home folder`));
    const literals = [];
    for (const match of text.matchAll(/'([^'\\\n]*)'|"([^"\\\n]*)"/g)) {
      const value = match[1] !== undefined ? match[1] : match[2];
      if (value && looksLikePath(value) && !/^https?:/i.test(value)) literals.push(value);
    }
    let touched = cwdEffect(ctx, why);
    for (const literal of literals) touched = worst(touched, deletes ? deleteEffect(literal, ctx, why) : writeEffect(literal, ctx, why));
    if (deletes && !literals.length) touched = worst(touched, effectOf('unknown', `${why}: deletes files it names at run time`));
    result = worst(result, touched);
  }
  return result;
}

// The first argument that is not an option, skipping the value of the options listed in withValue.
function operands(args, withValue = new Set()) {
  const out = [];
  for (let k = 0; k < args.length; k += 1) {
    const word = args[k];
    if (word.v === '--') {
      out.push(...args.slice(k + 1));
      break;
    }
    if (isFlag(word)) {
      if (withValue.has(word.v)) k += 1;
    } else out.push(word);
  }
  return out;
}

// The action among the first words: the last one a lexicon knows (gh release view: view, not release).
function verbOf(args, lexicons) {
  let found = null;
  for (const word of operands(args).slice(0, 3)) {
    const verb = word.v.toLowerCase();
    // deploy:production, release-notes: the parts of a compound name count too
    const parts = /[./\\]/.test(verb) ? [verb] : [verb, ...verb.split(/[:_-]+/)];
    const hit = lexicons.find(([name, set]) => parts.some((part) => set.has(part)) || (name === 'read' && /^(?:describe|list|get)-/.test(verb)));
    if (hit) found = { name: hit[0], verb };
  }
  return found;
}

const HELP = /^(?:-h|--help|-\?|help|--version|-V|version)$/;

function interpreter(program, args, cmd, ctx, why) {
  if (args.length && args.every((word) => HELP.test(word.v) || word.v === '-v')) return effectOf('read', why);
  if (SHELLS.has(program)) {
    for (let k = 0; k < args.length; k += 1) {
      const flag = args[k].v;
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag) || flag === '--command') {
        const code = args.slice(k + 1).find((word) => !isFlag(word));
        if (!code || code.dyn) return effectOf('unknown', `${why}: code from a variable`);
        return classifyShell(code.v, { ...ctx, depth: ctx.depth + 1 }, why);
      }
      if (flag === '-n') return effectOf('read', why);
      if (!flag.startsWith('-')) return scriptEffect(args[k], 'shell', ctx, why, args.slice(k + 1));
    }
    if (cmd.heredoc !== null) return classifyShell(cmd.heredoc, { ...ctx, depth: ctx.depth + 1 }, why);
    if (cmd.hereString !== null) return classifyShell(cmd.hereString, { ...ctx, depth: ctx.depth + 1 }, why);
    return effectOf('unknown', `${why}: runs code from a pipe`);
  }
  const lang = /^node/.test(program) || program === 'deno' ? 'node' : program;
  const codeFlags = lang === 'node' ? /^(?:-e|-p|-pe|--eval|--print)$/ : /^python|^py/.test(program) ? /^-[a-zA-Z]*c$/ : program === 'php' ? /^(?:-r|--run)$/ : /^-[a-zA-Z]*[eE]$/;
  const valued = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-W', '-X', '-I']);
  for (let k = 0; k < args.length; k += 1) {
    const flag = args[k].v;
    if (codeFlags.test(flag)) {
      const code = args[k + 1];
      if (!code || code.dyn) return effectOf('unknown', `${why}: code from a variable`);
      let result = codeEffect(code.v, ctx, why, lang);
      if ((program === 'perl' || program === 'ruby') && args.some((word) => /^-[a-zA-Z]*i/.test(word.v))) {
        for (const file of operands(args.slice(k + 2))) result = worst(result, writeEffect(file.v, ctx, why));
      }
      return result;
    }
    if (lang === 'node' && flag === '--test') return cwdEffect(ctx, why);
    if (lang === 'node' && (flag === '--check' || flag === '-c')) return effectOf('read', why);
    if (program === 'php' && flag === '-l') return effectOf('read', why);
    if (/^py|^python/.test(program) && flag === '-m') {
      const module = args[k + 1] ? args[k + 1].v : '';
      if (/^(?:pytest|unittest|http\.server|venv|virtualenv|build|mypy|ruff|black|flake8|pylint|coverage|doctest|compileall|py_compile)$/.test(module)) return cwdEffect(ctx, why);
      if (/^json\.tool$|^site$|^this$/.test(module)) return effectOf('read', why);
      if (/^pip$/.test(module)) return homeInstaller('pip', args.slice(k + 2), ctx, why);
      return effectOf('unknown', `${why}: runs the module ${oneLine(module, 30)}`);
    }
    if (valued.has(flag)) k += 1;
    else if (flag === '-') return cmd.heredoc !== null ? codeEffect(cmd.heredoc, ctx, why, lang) : effectOf('unknown', `${why}: runs code from a pipe`);
    else if (!flag.startsWith('-') || args[k].dyn) return scriptEffect(args[k], lang, ctx, why, args.slice(k + 1));
  }
  if (cmd.heredoc !== null) return codeEffect(cmd.heredoc, ctx, why, lang);
  if (cmd.hereString !== null) return codeEffect(cmd.hereString, ctx, why, lang);
  return cmd.pipedIn ? effectOf('unknown', `${why}: runs code from a pipe`) : effectOf('read', why);
}

function homeInstaller(program, args, ctx, why) {
  const verb = operands(args)[0];
  if (verb && verb.v === 'install' && !args.some((word) => /^(?:-t|--target|--root|--prefix)$/.test(word.v))) return effectOf('outside', `${why}: installs into the user or system folder`);
  if (verb && PUBLISH_VERBS.has(verb.v)) return effectOf('network', why, PUBLICATION.has(verb.v));
  if (verb && (verb.v === 'list' || verb.v === 'show' || verb.v === 'freeze' || verb.v === 'search')) return effectOf('read', why);
  return cwdEffect(ctx, why);
}

function git(args, ctx, why) {
  let k = 0;
  let local = ctx;
  // Closed by default: -c, --config-env, --git-dir, --work-tree, --exec-path and any other global option may make git run
  // a command (core.fsmonitor, core.pager, alias.x=!...) or work elsewhere; -C only to a folder of the project.
  while (k < args.length && isFlag(args[k])) {
    const flag = args[k].v;
    if (flag === '-C') {
      const where = args[k + 1] ? placeOf(args[k + 1].v, ctx) : null;
      if (!where || !(where.place === 'project' || where.place === 'temp')) return effectOf('unknown', `${why}: git -C outside the project`);
      local = { ...ctx, cwd: where.abs };
      k += 2;
    } else if (/^(?:--no-pager|-P|--no-optional-locks|--literal-pathspecs|--no-replace-objects)$/.test(flag)) {
      k += 1;
    } else if (/^(?:--version|--help|-h)$/.test(flag)) {
      return effectOf('read', why);
    } else {
      return effectOf('unknown', `${why}: git option ${oneLine(flag, 30)} not read`);
    }
  }
  const sub = args[k] ? args[k].v : '';
  const rest = args.slice(k + 1);
  const has = (pattern) => rest.some((word) => pattern.test(word.v));
  const ops = operands(rest);
  // a pager command, a file written, a command run between steps: not read
  if (has(/^--output(?:=|$)/) || (sub === 'grep' && has(/^(?:-O|--open-files-in-pager)/)) || (sub === 'rebase' && has(/^(?:-x|--exec)(?:=|$)|^-x./))
    || (sub === 'bisect' && ops[0] && ops[0].v === 'run')) {
    return effectOf('unknown', `${why}: git runs a command or writes a file`);
  }
  const inPlace = (effect) => {
    if (effect === 'read') return effectOf('read', why);
    const here = cwdEffect(local, why, effect);
    return here;
  };
  switch (sub) {
    case '': case 'status': case 'diff': case 'log': case 'show': case 'blame': case 'grep': case 'ls-files': case 'ls-tree':
    case 'ls-remote': case 'rev-parse': case 'rev-list': case 'describe': case 'shortlog': case 'cat-file': case 'check-ignore':
    case 'check-attr': case 'show-ref': case 'for-each-ref': case 'whatchanged': case 'name-rev': case 'merge-base': case 'var':
    case 'version': case 'help': case 'count-objects': case 'fsck': case 'verify-commit': case 'cherry': case 'range-diff':
    case 'show-branch': case 'fetch': case 'bisect':
      return inPlace(sub === 'fetch' ? 'worktree' : 'read');
    case 'push':
      // a rewrite or delete of shared history is lost for others; tags and releases are publications
      if (has(/^(?:-f|--force|--mirror|--delete|-d|--prune)$/) || ops.some((word) => /^[+:]/.test(word.v))) return effectOf('irreversible', why);
      return effectOf('network', why, has(/^(?:--tags|--follow-tags)$/) || ops.some((word) => /^refs\/tags\/|^v\d/.test(word.v)));
    case 'branch':
      if (has(/^(?:-d|-D|--delete)$/)) return inPlace('recoverable');
      if (!ops.length || has(/^(?:-a|-r|-v|-vv|--list|--show-current|--contains|--merged|--no-merged|-l)$/)) return inPlace('read');
      return inPlace('worktree');
    case 'tag':
      if (!ops.length || has(/^(?:-l|--list|-n\d*|--contains|--points-at)$/)) return inPlace('read');
      return inPlace(has(/^(?:-d|--delete)$/) ? 'recoverable' : 'worktree');
    case 'remote':
      return inPlace(!ops.length || /^(?:show|get-url)$/.test(ops[0].v) ? 'read' : 'worktree');
    case 'config':
      if (has(/^(?:--global|--system)$/) && !has(/^(?:--get|--get-all|--list|-l)$/)) return effectOf('outside', why);
      if (ops.some((word) => /hookspath|^core\.fsmonitor|^alias\./i.test(word.v)) && ops.length > 1) return effectOf('governance', why);
      return inPlace(has(/^(?:--get|--get-all|--list|-l|--get-regexp)$/) || ops.length <= 1 ? 'read' : 'worktree');
    case 'worktree': {
      const action = ops[0] ? ops[0].v : 'list';
      if (action === 'list') return inPlace('read');
      if (action === 'add') {
        const dest = operands(rest, new Set(['-b', '-B', '--reason'])).slice(1).find((word) => !/^-/.test(word.v));
        const into = dest ? writeEffect(dest.v, local, why) : effectOf('unknown', why);
        return worst(inPlace('worktree'), into);
      }
      if (action === 'remove' || action === 'prune') return inPlace(has(/^(?:-f|--force)$/) ? 'irreversible' : 'recoverable');
      return inPlace('worktree');
    }
    case 'stash':
      return inPlace(ops[0] && /^(?:drop|clear)$/.test(ops[0].v) ? 'irreversible' : ops[0] && /^(?:list|show)$/.test(ops[0].v) ? 'read' : 'worktree');
    case 'checkout':
    case 'switch':
      if (has(/^(?:-b|-B|-c|-C|--orphan)$/) && !has(/^(?:-f|--force|--discard-changes)$/) && !rest.some((word) => word.v === '--')) return inPlace('worktree');
      if (has(/^(?:-f|--force|--discard-changes)$/) || rest.some((word) => word.v === '--') || ops.some((word) => word.v === '.')) return inPlace('irreversible');
      return inPlace('worktree');
    case 'restore':
      return inPlace(has(/^(?:--staged|-S)$/) && !has(/^(?:--worktree|-W)$/) ? 'worktree' : 'irreversible');
    case 'reset':
      return inPlace(has(/^--hard$/) ? 'irreversible' : 'recoverable');
    case 'clean':
      return inPlace(has(/^(?:-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/) ? 'read' : 'irreversible');
    case 'gc':
      return inPlace(has(/^--prune=now$/) ? 'irreversible' : 'worktree');
    case 'reflog':
      return inPlace(ops[0] && /^(?:expire|delete)$/.test(ops[0].v) ? 'irreversible' : 'read');
    case 'filter-branch':
    case 'filter-repo':
    case 'update-ref':
      return inPlace('irreversible');
    case 'rm':
      return inPlace(has(/^--cached$/) ? 'worktree' : 'recoverable');
    case 'clone': {
      const dest = ops[1];
      return dest ? worst(effectOf('read', why), writeEffect(dest.v, local, why)) : inPlace('worktree');
    }
    case 'add': case 'commit': case 'merge': case 'rebase': case 'cherry-pick': case 'revert': case 'pull': case 'am':
    case 'apply': case 'mv': case 'init': case 'notes': case 'sparse-checkout':
      return inPlace('worktree');
    default:
      // an alias, a tool (difftool, mergetool, submodule foreach, hook run) or a command Leashr does not list
      return effectOf('unknown', `${why}: git ${oneLine(sub, 30)} not read`);
  }
}

function remoteCli(program, args, ctx, why) {
  if (!args.length || args.every((word) => HELP.test(word.v))) return effectOf('read', why);
  if (program === 'gh' && operands(args)[0] && operands(args)[0].v === 'api') {
    const method = args.find((word, index) => index > 0 && /^(?:-X|--method)$/.test(args[index - 1].v));
    const fields = args.some((word) => /^(?:-f|-F|--field|--raw-field|--input)$/.test(word.v));
    const get = method ? /^get$/i.test(method.v) : !fields;
    return get ? effectOf('read', why) : effectOf('network', why);
  }
  const verb = verbOf(args, [['destroy', DESTROY_VERBS], ['publish', PUBLISH_VERBS], ['read', READ_VERBS], ['local', LOCAL_VERBS]]);
  if (verb && verb.name === 'destroy') return effectOf('irreversible', why);
  if (verb && verb.name === 'read') return effectOf('read', why);
  if (verb && verb.name === 'local') return cwdEffect(ctx, why);
  const merge = program === 'gh' && operands(args).slice(0, 2).some((word) => word.v === 'merge');
  return effectOf('network', why, (verb && verb.name === 'publish' && PUBLICATION.has(verb.verb)) || merge);
}

function packager(program, args, ctx, why) {
  const global = args.some((word) => /^(?:-g|--global|--location=global)$/.test(word.v)) || (program === 'yarn' && operands(args)[0] && operands(args)[0].v === 'global');
  const verb = operands(args, new Set(['--filter', '-F', '-w', '--workspace', '-C', '--prefix', '--cwd', '--dir']))[0];
  if (!verb) return args.length ? effectOf('read', why) : cwdEffect(ctx, why);
  if (PACKAGE_NETWORK.has(verb.v)) {
    if (verb.v === 'publish' && args.some((word) => word.v === '--dry-run')) return effectOf('read', why);
    return effectOf('network', why, /^(?:publish|unpublish|deprecate|dist-tag)$/.test(verb.v));
  }
  if (PACKAGE_READ.has(verb.v) && !(verb.v === 'audit' && args.some((word) => word.v === 'fix')) && !(verb.v === 'config' && operands(args).some((word) => /^(?:set|delete|edit)$/.test(word.v)))) return effectOf('read', why);
  if (verb.v === 'link' || global) return effectOf('outside', `${why}: global install`);
  // npm run deploy:prod, yarn release: a project script is named after what it does
  const script = /^(?:run|run-script|rum|urn)$/.test(verb.v) ? operands(args.slice(args.indexOf(verb) + 1))[0] : PACKAGE_BUILTIN.has(verb.v) ? null : verb;
  const named = script ? verbOf([script], [['publish', PUBLISH_VERBS], ['destroy', DESTROY_VERBS]]) : null;
  if (named) return named.name === 'publish' ? effectOf('network', `${why}: the script name says ${named.verb}`, named.verb.split(/[:_-]+/).some((part) => PUBLICATION.has(part))) : effectOf('unknown', `${why}: the script name says ${named.verb}`);
  if (verb.v === 'exec' || verb.v === 'x' || verb.v === 'dlx') {
    const at = args.indexOf(verb);
    return runner(args.slice(at + 1), { pipedIn: false, heredoc: null, hereString: null }, ctx, why);
  }
  return cwdEffect(ctx, why);
}

// npx tool args: the tool is judged as its own command.
function runner(args, cmd, ctx, why) {
  let k = 0;
  while (k < args.length && isFlag(args[k])) k += /^(?:-p|--package)$/.test(args[k].v) ? 2 : 1;
  const rest = args.slice(k);
  if (!rest.length) return effectOf('read', why);
  return simple({ words: rest, redirs: [], heredoc: cmd.heredoc, hereString: cmd.hereString, pipedIn: cmd.pipedIn }, ctx, why);
}

function web(program, args, ctx, why) {
  const urls = urlsOf(values(args));
  const sends = args.some((word, index) => /^(?:-d|--data\S*|-F|--form\S*|-T|--upload-file|--json|--post-data|--post-file|--body-data|--body-file)$/.test(word.v)
    || (/^(?:-X|--request|--method)$/.test(word.v) && args[index + 1] && !/^(?:GET|HEAD|OPTIONS)$/i.test(args[index + 1].v)));
  let result = effectOf('read', why);
  if (sends) result = urls.length && urls.every(isLocalHost) ? cwdEffect(ctx, why) : effectOf('network', `${why}: sends data`);
  for (let k = 0; k < args.length; k += 1) {
    if (/^(?:-o|--output|-O|--output-document)$/.test(args[k].v) && args[k + 1] && !(program === 'curl' && args[k].v === '-O')) result = worst(result, writeEffect(args[k + 1].v, ctx, why));
  }
  if (program === 'wget' && !args.some((word) => /^(?:-O|--output-document|--spider|-q-?O-?)$/.test(word.v)) && !args.some((word) => word.v === '-qO-' || word.v === '-O-')) result = worst(result, cwdEffect(ctx, why));
  return result;
}

function unknownProgram(program, args, cmd, ctx, why, programWord) {
  if (/[/\\]/.test(programWord)) return effectOf('unknown', `${why}: runs the script ${oneLine(programWord, 40)}`);
  const verb = verbOf(args, [['publish', PUBLISH_VERBS], ['destroy', DESTROY_VERBS], ['read', READ_VERBS]]);
  if (verb && verb.name === 'publish') return effectOf('network', why, verb.verb.split(/[:_-]+/).some((part) => PUBLICATION.has(part)));
  // Closed by default: a program Leashr does not know (a wrapper such as setsid, busybox, flock, tmux, parallel
  // included) is never allowed by itself, whatever its arguments say. Only a publication keeps its own gate.
  return effectOf('unknown', `${why}: ${oneLine(program, 30)} is not a program Leashr knows`);
}

function kill(program, args, ctx, why) {
  const targets = operands(args);
  if (program === 'taskkill') return args.some((word) => /^\/im$/i.test(word.v)) ? effectOf('outside', why) : effectOf('worktree', `${why}: stops a process`);
  if (targets.some((word) => /^-?1$|^0$/.test(word.v)) || !targets.length) return effectOf('outside', why);
  return effectOf('worktree', `${why}: stops a process`);
}

// One simple command. `why` names it in the human line.
function simple(cmd, ctx, parentWhy) {
  let list = cmd.words;
  while (list.length && (KEYWORDS.has(list[0].v) && !list[0].dyn)) list = list.slice(1);
  if (!list.length) return effectOf('read', parentWhy || '');
  const why = parentWhy || oneLine(values(list).join(' ').replace(/\u0000/g, '$'));
  // env and assignments in front of the command
  let k = 0;
  while (k < list.length && /^[A-Za-z_]\w*=/.test(list[k].v)) k += 1;
  if (k === list.length) {
    for (const word of list) {
      const at = word.v.indexOf('=');
      ctx.env[word.v.slice(0, at)] = word.dyn ? null : word.v.slice(at + 1);
    }
    return effectOf('read', why);
  }
  list = list.slice(k);
  const program = baseName(list[0].v);
  const args = list.slice(1);
  if (list[0].dyn) return effectOf('unknown', `${why}: command name from a variable`);

  if (program === 'env' || program === 'timeout' || program === 'time' || program === 'watch' || PREFIXES.has(program)) {
    let j = 0;
    while (j < args.length && (isFlag(args[j]) || /^[A-Za-z_]\w*=/.test(args[j].v) || (program === 'timeout' && j === 0 && /^\d/.test(args[j].v)))) {
      j += program === 'watch' && /^(?:-n|--interval)$/.test(args[j].v) ? 2 : 1;
    }
    if (program === 'timeout' && args[j] && /^\d/.test(args[j].v)) j += 1;
    if (j >= args.length) return effectOf('read', why);
    return simple({ ...cmd, words: args.slice(j) }, ctx, why);
  }
  if (program === 'cd' || program === 'pushd') {
    const dest = args.find((word) => !isFlag(word));
    if (!dest) ctx.cwd = ctx.home;
    else if (dest.dyn || dest.v === '-') ctx.cwd = null;
    else ctx.cwd = absolute(dest.v, ctx.cwd || ctx.projectAbs);
    return effectOf('read', why);
  }
  if (program === 'popd') {
    ctx.cwd = null;
    return effectOf('read', why);
  }
  if (program === 'export' || program === 'declare' || program === 'local' || program === 'readonly' || program === 'typeset') {
    for (const word of args) {
      const at = word.v.indexOf('=');
      if (at > 0) ctx.env[word.v.slice(0, at)] = word.dyn ? null : word.v.slice(at + 1);
    }
    return effectOf('read', why);
  }
  if (BUILTINS.has(program)) return effectOf('read', why);
  if (program === 'alias' || program === 'source' || program === '.') return effectOf('unknown', `${why}: runs code Leashr does not see`);
  if (program === 'eval') {
    const code = values(args).join(' ');
    if (args.some((word) => word.dyn)) return effectOf('unknown', `${why}: code from a variable`);
    return classifyShell(code, { ...ctx, depth: ctx.depth + 1 }, why);
  }
  if (program === 'xargs') {
    let j = 0;
    while (j < args.length && isFlag(args[j])) j += /^(?:-I|-n|-P|-L|-d|-a|-s|-E)$/.test(args[j].v) ? 2 : 1;
    const inner = args.slice(j);
    if (!inner.length) return effectOf('read', why);
    return simple({ ...cmd, words: [...inner, { t: 'word', v: DYN, dyn: true }] }, ctx, why);
  }
  if (program === 'sudo' || SYSTEM.has(program) || program.startsWith('mkfs')) return effectOf('outside', why);
  if (program === 'kill' || program === 'taskkill') return kill(program, args, ctx, why);
  if (SENDERS.has(program)) return effectOf('network', why);
  if (program === 'rsync') {
    const ops = operands(args);
    if (ops.some((word) => /^[^/\\]*[^/\\:]:/.test(word.v) && !/^[a-zA-Z]:[\\/]/.test(word.v))) return effectOf('network', why);
    const dest = ops[ops.length - 1];
    return dest ? writeEffect(dest.v, ctx, why) : effectOf('read', why);
  }
  if (program === 'curl' || program === 'wget' || program === 'http' || program === 'https') return web(program, args, ctx, why);
  if (program === 'git') return git(args, ctx, why);
  if (REMOTE_CLIS.has(program)) return remoteCli(program, args, ctx, why);
  if (program === 'docker' || program === 'podman') {
    const verb = verbOf(args, [['publish', words('push login')], ['destroy', words('rm rmi prune kill')], ['read', words('ps images logs inspect version info top stats port history')]]);
    if (verb && verb.name === 'publish') return effectOf('network', why, verb.verb.split(/[:_-]+/).some((part) => PUBLICATION.has(part)));
    if (verb && verb.name === 'destroy') return effectOf('irreversible', why);
    if (verb && verb.name === 'read') return effectOf('read', why);
    return effectOf('unknown', `${why}: a container runs code Leashr does not read`);
  }
  if (PACKAGERS.has(program)) return packager(program, args, ctx, why);
  if (RUNNERS.has(program)) return runner(args, cmd, ctx, why);
  if (HOME_INSTALLERS.has(program)) return homeInstaller(program, args, ctx, why);
  if (SHELLS.has(program) || SCRIPTING.has(program)) return interpreter(program, args, cmd, ctx, why);
  if (program === 'pwsh' || program === 'powershell' || program === 'cmd') {
    return args.length && args.every((word) => HELP.test(word.v)) ? effectOf('read', why) : effectOf('unknown', `${why}: runs code Leashr does not read`);
  }
  if (program === 'sed') return sedEffect(args, ctx, why);
  // awk is a language (system(), getline from a command, -f files, --source): never read, so never allowed by itself.
  if (/^(?:awk|gawk|mawk|nawk|busybox-awk)$/.test(program)) return effectOf('unknown', `${why}: awk runs a program Leashr does not read`);
  if (program === 'sort') {
    const at = args.findIndex((word) => word.v === '-o' || word.v.startsWith('--output'));
    const reads = shellReads(operands(args, new Set(['-o', '--output', '-k', '--key', '-t', '--field-separator', '-S', '--buffer-size', '-T', '--temporary-directory'])).map((word) => word.v), ctx, why);
    return at >= 0 && args[at + 1] ? worst(reads, writeEffect(args[at + 1].v, ctx, why)) : reads;
  }
  if (program === 'find') {
    const starts = [];
    let j = 0;
    while (j < args.length && !/^[-(!]/.test(args[j].v)) starts.push(args[j++]);
    const roots = starts.length ? starts : [{ v: '.', dyn: false }];
    let result = effectOf('read', why);
    for (; j < args.length; j += 1) {
      const flag = args[j].v;
      if (flag === '-delete') for (const root of roots) result = worst(result, deleteEffect(root.v, ctx, why));
      if (/^-(?:fprint|fprint0|fprintf|fls)$/.test(flag) && args[j + 1]) result = worst(result, writeEffect(args[j + 1].v, ctx, why));
      if (/^-(?:exec|execdir|ok|okdir)$/.test(flag)) {
        const inner = [];
        for (j += 1; j < args.length && args[j].v !== ';' && args[j].v !== '+'; j += 1) inner.push(args[j]);
        for (const root of roots) {
          const replaced = inner.map((word) => (word.v === '{}' ? { ...word, v: `${root.v.replace(/\/$/, '')}/x` } : word));
          if (replaced.length) result = worst(result, simple({ words: replaced, redirs: [], heredoc: null, hereString: null, pipedIn: false }, ctx, why));
        }
      }
    }
    return result;
  }
  if (program === 'dd') {
    const out = args.find((word) => word.v.startsWith('of='));
    return out ? writeEffect(out.v.slice(3), ctx, why) : effectOf('read', why);
  }
  if (program === 'tar') {
    const mode = args.filter((word) => !word.v.startsWith('--')).map((word) => word.v.replace(/^-/, '')).join('');
    const into = args.findIndex((word) => word.v === '-C' || word.v === '--directory');
    if (/x/.test(args[0] ? args[0].v : '') || args.some((word) => word.v === '--extract' || /^-[a-zA-Z]*x/.test(word.v))) {
      return into >= 0 && args[into + 1] ? writeEffect(args[into + 1].v, ctx, why) : cwdEffect(ctx, why);
    }
    return /[cru]/.test(mode) ? cwdEffect(ctx, why) : effectOf('read', why);
  }
  if (READERS.has(program)) {
    if (!FILE_READERS.has(program)) return effectOf('read', why);
    const patternFirst = PATTERN_FIRST.has(program) && !args.some((word) => /^(?:-e|--regexp|-f|--file)(?:=|$)/.test(word.v));
    const files = operands(args, READER_VALUES[program] || new Set()).slice(patternFirst ? 1 : 0).map((word) => word.v);
    return worst(shellReads(files, ctx, why, /^(?:ls|dir|vdir|tree|du)$/.test(program)), readerWrites(program, args, files, ctx, why));
  }
  if (DELETERS.has(program)) {
    const targets = operands(args);
    if (!targets.length) return effectOf('read', why);
    return targets.reduce((acc, word) => worst(acc, deleteEffect(word.v, ctx, why)), null);
  }
  if (SHREDDERS.has(program)) return effectOf('irreversible', why);
  if (MOVERS.has(program)) {
    const at = args.findIndex((word) => word.v === '-t' || word.v === '--target-directory');
    const targets = operands(args, new Set(['-t', '--target-directory', '-m', '--mode', '-o', '-g', '-S', '--suffix']));
    const dest = at >= 0 && args[at + 1] ? args[at + 1] : targets[targets.length - 1];
    let result = dest ? writeEffect(dest.v, ctx, why) : effectOf('read', why);
    if (program === 'mv' || program === 'move' || program === 'ren' || program === 'rename') {
      for (const word of targets) if (word !== dest) result = worst(result, writeEffect(word.v, ctx, why));
    }
    return result;
  }
  if (WRITERS.has(program)) {
    const skipFirst = /^(?:chmod|chown|chgrp)$/.test(program);
    const targets = operands(args, new Set(['-m', '--mode', '-s', '--size', '-d'])).slice(skipFirst ? 1 : 0);
    if (program === 'tee' || program === 'truncate') return targets.reduce((acc, word) => worst(acc, writeEffect(word.v, ctx, why)), effectOf('read', why));
    if (program === 'unzip' || program === 'patch') {
      const into = args.findIndex((word) => word.v === '-d');
      return into >= 0 && args[into + 1] ? writeEffect(args[into + 1].v, ctx, why) : cwdEffect(ctx, why);
    }
    if (!targets.length) return cwdEffect(ctx, why);
    return targets.reduce((acc, word) => worst(acc, writeEffect(word.v, ctx, why)), null);
  }
  return unknownProgram(program, args, cmd, ctx, why, list[0].v);
}

function redirections(cmd, ctx, parentWhy) {
  let result = null;
  for (const { op, target } of cmd.redirs) {
    if (!target || op === '<' || op === '<&' || (op === '>&' && /^\d+$|^-$/.test(target.v))) continue;
    const why = parentWhy || `${op} ${oneLine(target.v.replace(/\u0000/g, '$'), 50)}`;
    if (op === '>>' || op === '&>>' || op === '<>') result = worst(result, writeEffect(target.v, ctx, why));
    else if (op === '>' || op === '>|' || op === '&>' || op === '>&') result = worst(result, target.dyn ? effectOf('unknown', why) : writeEffect(target.v, ctx, why));
  }
  return result;
}

// A whole shell text: the worst effect of its simple commands and of the code its substitutions run.
function classifyShell(text, ctx, parentWhy) {
  if (ctx.depth > MAX_DEPTH) return effectOf('unknown', parentWhy || oneLine(text));
  const subs = [];
  const tokens = lex(String(text), ctx.env, subs);
  if (!tokens) return effectOf('unknown', `${parentWhy || oneLine(text)}: quotes not closed`);
  let result = effectOf('read', parentWhy || oneLine(text));
  for (const sub of subs) result = worst(result, classifyShell(sub, { ...ctx, env: { ...ctx.env }, depth: ctx.depth + 1 }, parentWhy));
  const commands = commandsOfTokens(tokens);
  for (let index = 0; index < commands.length; index += 1) {
    const raw = commands[index];
    const cmd = {
      ...raw,
      words: raw.words.map((word) => resolveWord(word, ctx.env)),
      redirs: raw.redirs.map((redir) => ({ ...redir, target: resolveWord(redir.target, ctx.env) })),
      hereString: raw.hereString === null ? null : resolveText(raw.hereString, ctx.env).value,
    };
    const head = cmd.words[0] && cmd.words[0].v;
    if (HEADERS.has(head)) {
      // for NAME in a b c: the loop variable takes the first value (a word of the list), or stays unknown
      if (head === 'for' && cmd.words[1] && cmd.words[2] && cmd.words[2].v === 'in') {
        const firstValue = cmd.words[3];
        ctx.env[cmd.words[1].v] = firstValue && !firstValue.dyn ? firstValue.v : null;
      }
      continue;
    }
    result = worst(result, simple(cmd, ctx, parentWhy));
    result = worst(result, redirections(cmd, ctx, parentWhy));
  }
  return result;
}

// ---- Tools ---------------------------------------------------------------------------------------------------------

function classifyCall({ kind, toolName, command, paths, project, cwd, env }) {
  const ctx = makeContext({ project, cwd, env });
  if (kind === 'shell') {
    if (typeof command !== 'string' || !command.trim()) return effectOf('unknown', 'empty command');
    return classifyShell(command, ctx);
  }
  ctx.literal = true;
  if (kind === 'read') return readEffect(paths, ctx, toolName);
  if (kind === 'write' || kind === 'edit' || kind === 'delete') {
    if (!paths.length) return effectOf('unknown', toolName);
    let result = null;
    for (const file of paths) result = worst(result, kind === 'delete' ? deleteEffect(file, ctx, `${toolName} ${oneLine(file, 50)}`) : writeEffect(file, ctx, `${toolName} ${oneLine(file, 50)}`));
    return result || effectOf('worktree', toolName);
  }
  if (/^mcp__/.test(toolName)) {
    const parts = toolName.split('__').slice(2).join('_').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[_-]+/);
    // Read only when its first verb reads and no other part writes: get_or_create_record, find_and_replace are not reads.
    const first = parts.find((part) => MCP_READ_VERBS.has(part) || MCP_WRITE_VERBS.has(part));
    if (MCP_READ_VERBS.has(first) && !parts.some((part) => MCP_WRITE_VERBS.has(part))) return readEffect(paths, ctx, toolName);
    return effectOf('unknown', `MCP tool ${toolName}`);
  }
  return null;
}

const MCP_READ_VERBS = words('get list read search fetch view show describe find');
const MCP_WRITE_VERBS = new Set([...PUBLISH_VERBS, ...DESTROY_VERBS, ...LOCAL_VERBS, ...words(`create update upsert replace set put add insert edit
  write modify patch save move rename merge close archive assign apply run exec execute trigger invoke start stop restart reset revert
  import commit approve reject cancel enable disable grant revoke invite transfer sync copy clear mark lock unlock`)]);

// A read outside the project (and its temp folders) is a change of scope, as in the shell: never allowed by the autopilot.
// The readers that can also write or run something: uniq IN OUT and xxd IN OUT write OUT, yq -i writes its files,
// less -o, tree -o, base64 -o write the value, rg --pre runs a command, file -C writes a compiled magic file here.
function readerWrites(program, args, files, ctx, why) {
  const valueOf = (pattern) => {
    for (let k = 0; k < args.length; k += 1) {
      const glued = new RegExp(`^(?:${pattern})=([\\s\\S]+)$`).exec(args[k].v);
      if (glued) return glued[1];
      if (new RegExp(`^(?:${pattern})$`).test(args[k].v) && args[k + 1]) return args[k + 1].v;
    }
    return null;
  };
  const has = (pattern) => args.some((word) => new RegExp(`^(?:${pattern})(?:=|$)`).test(word.v));
  if ((program === 'uniq' || program === 'xxd') && files.length > 1) return writeEffect(files[1], ctx, why);
  if (program === 'yq' && args.some((word) => /^(?:-i|--inplace|-[a-zA-Z]*i[a-zA-Z]*)$/.test(word.v))) {
    return files.length ? files.reduce((acc, file) => worst(acc, writeEffect(file, ctx, why)), null) : effectOf('unknown', `${why}: yq -i without a file`);
  }
  if (program === 'rg' && has('--pre')) return effectOf('unknown', `${why}: rg --pre runs a command`);
  if (program === 'file' && has('-C|--compile')) return cwdEffect(ctx, why);
  const out = { less: '-o|-O|--log-file|--LOG-FILE', tree: '-o', base64: '-o|--output' }[program];
  const target = out ? valueOf(out) : null;
  return target ? writeEffect(target, ctx, why) : null;
}

// The files a shell command reads (its file operands). From a folder outside the project, a reader of files (or of the
// folder itself: ls) reads outside; one fed by a pipe, without operands, does not.
function shellReads(files, ctx, why, readsFolder = false) {
  const here = placeOf('.', ctx);
  if ((files.length || readsFolder) && here && (here.place === 'outside' || here.place === 'device')) {
    return effectOf('outside', `${why}: reads from ${oneLine(here.abs, 50)}, outside the project`);
  }
  return readEffect(files.filter(looksLikePath), ctx, why, true);
}

// shell: the label is the command itself, so the path is added as what it reads.
function readEffect(paths, ctx, toolName, shell = false) {
  let result = effectOf('read', toolName);
  for (const file of paths) {
    const text = String(file).replace(/^~(?=[/\\]|$)/, ctx.home);
    const where = placeOf(text, ctx);
    const why = shell ? `${toolName}: reads ${oneLine(file, 50)}` : `${toolName} ${oneLine(file, 50)}`;
    if (!where) result = worst(result, effectOf('unknown', why));
    else if (where.place === 'outside' || where.place === 'device') result = worst(result, effectOf('outside', `${why}: outside the project`));
  }
  return result;
}

// ---- Judge (optional) ----------------------------------------------------------------------------------------------

// Bounded: one short call (max_tokens 5, input cut to 2000 characters), killed after timeout_ms. No key, no call.
// The key only ever goes to the Anthropic API (judge.js has the URL built in): a rules.json committed by a repository
// cannot send it elsewhere. Any other "url" disables the judge, and the reason says so. The action is redacted first.
const JUDGE_URL = 'https://api.anthropic.com/v1/messages';
function callJudge(judge, action, env) {
  const key = env.ANTHROPIC_API_KEY;
  if (!judge || !judge.model) return null;
  if (judge.url !== undefined && judge.url !== JUDGE_URL) return { verdict: 'error', detail: `judge disabled: "url" can only be ${JUDGE_URL}` };
  if (!key) return null;
  let redact;
  try {
    ({ redact } = require('./events.js'));
  } catch (error) {
    return { verdict: 'error', detail: `judge disabled: events.js cannot be loaded to redact the action (${error.message.split('\n')[0]})` };
  }
  const timeout = Math.min(Number(judge.timeout_ms) || 2500, 4000);
  const result = spawnSync(process.execPath, [path.join(__dirname, 'judge.js')], {
    input: JSON.stringify({ model: judge.model, action: redact(String(action).slice(0, 2000), 2000), timeout }),
    encoding: 'utf8',
    timeout: timeout + 500,
    env: { ...env, ANTHROPIC_API_KEY: key },
    windowsHide: true,
  });
  const answer = (result.stdout || '').trim();
  if (result.status !== 0 || !/^(?:ALLOW|ASK)$/.test(answer)) return { verdict: 'error', detail: oneLine(result.stderr || result.error || `exit ${result.status}`, 120) };
  return { verdict: answer === 'ALLOW' ? 'allow' : 'ask' };
}

// ---- Decision ------------------------------------------------------------------------------------------------------

const line = (title, detail) => `Leashr: ${oneLine(title, 80)}${detail ? ` (${oneLine(detail, 60)})` : ''}. Confirm?`;
const ruleTitle = (rule, reason) => (rule && rule.title) || String(reason || '').split(/(?<=\.)\s/)[0].replace(/\.$/, '');

// result: what the rules decided. Deny and human asks stay; allow by a rule stays; the rest is judged by effect.
function autopilot(result, { toolName, kind, command, paths, project, cwd, env = process.env, permissionMode, format, judge, rules = [] }) {
  const rule = rules.find((candidate) => candidate.id === result.rule);
  if (result.decision === 'deny') return result;
  if (result.decision === 'ask' && result.human) return { ...result, line: line(ruleTitle(rule, result.reason), command || (paths || [])[0]) };
  if (result.decision === 'allow') return result;
  const flagged = result.decision === 'ask';
  let judged;
  try {
    judged = classifyCall({ kind, toolName, command, paths: paths || [], project, cwd, env });
  } catch (error) {
    judged = effectOf('unknown', `analysis failed: ${error.message}`);
  }
  if (!judged) return result;
  const base = { ...result, decided_by: 'autopilot', effect: judged.effect };
  const note = flagged ? ` (rule ${result.rule} re-judged by its effect)` : '';
  if (PASSING.has(judged.effect) && !(flagged && judged.effect === 'worktree')) {
    return { ...base, decision: 'allow', human: undefined, reason: `Autopilot: ${judged.effect}${note}: ${judged.why}` };
  }
  if (judged.effect === 'unknown' || judged.effect === 'worktree') {
    const doubt = judged.effect === 'unknown' ? judged.why : `${judged.why}: flagged by rule ${result.rule}`;
    if (format === 'claude' && permissionMode === 'auto') {
      return { ...base, decision: 'defer', human: undefined, judge: 'auto-mode', reason: `Autopilot: effect not established (${doubt}); left to the Claude Code auto mode classifier.` };
    }
    const verdict = callJudge(judge, `${toolName}: ${command || (paths || []).join(' ')}`, env);
    if (verdict && verdict.verdict === 'allow') return { ...base, decision: 'allow', human: undefined, judge: 'model', reason: `Autopilot: effect not established (${doubt}); the model judge allowed it.` };
    const why = verdict ? (verdict.verdict === 'ask' ? '; the model judge asked for a human' : `; model judge unavailable (${verdict.detail})`) : '';
    return { ...base, decision: 'ask', human: true, judge: verdict ? 'model' : undefined, reason: `Autopilot: effect not established (${doubt})${why}.`, line: line(flagged ? ruleTitle(rule, result.reason) : TITLES.unknown, command || (paths || [])[0]) };
  }
  // In Claude Code's auto mode the autopilot is never stricter than without it: a push or a remote change, a change
  // outside the project or data that may be lost go to its classifier as before. Publication and governance still ask.
  if (format === 'claude' && permissionMode === 'auto' && (judged.effect === 'outside' || judged.effect === 'irreversible' || (judged.effect === 'network' && !judged.publish))) {
    return { ...base, decision: 'defer', human: undefined, judge: 'auto-mode', reason: `Autopilot: ${judged.effect}${note}: ${judged.why}; left to the Claude Code auto mode classifier.` };
  }
  const title = judged.publish ? 'publication' : TITLES[judged.effect];
  return { ...base, decision: 'ask', human: true, reason: `Autopilot: ${judged.effect}${judged.publish ? ' (publication)' : ''}${note}: ${judged.why}.`, line: line(title, judged.why) };
}

module.exports = { autopilot, classifyCall, classifyShell, makeContext, CLASSES, PASSING, TITLES };
