'use strict';
// lsh-sync privacy filter (#86, CA-23): every string of an outgoing event passes through scrub() before it is sent.
// Level 1 sends no free text by design (wire-format.json); this is the second wall for identifiers and the title.
const { redact } = require('./events.js');

const MASK = '[REDACTED]';
const WORD = '[^\\\\/\\s"\'<>|:*?]+';
// A name may hold spaces (C:\Users\Jean Dupont\app): spaced words count only when a non-alphanumeric character or the end follows,
// right away or after spaces (`Jean Dupont : ok`; a path separator after spaces starts another path, not the name).
// Cost, said in docs/privacy.md: `fix /home/jdoe bug` and `fix /home/jdoe bug, merci` both become `fix [PATH]`.
const NAME = `(?:${WORD}(?: ${WORD})+(?=[^A-Za-z0-9 ]|$| +(?:[^A-Za-z0-9\\s\\\\/]|$))|${WORD})`;
// Token families that `redact` of events.js (shared by 9 skills, identical copies) does not know.
const EXTRA_TOKENS = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)?/g,
];
// Home directories hold the user name: the whole path goes. The look-behind keeps URLs (https://host/home/x) intact;
// a colon is allowed before the path (cwd:/home/x), the drive letter of C:\Users is matched by the pattern itself.
const HOME_PATH = new RegExp(`(?<![\\w/.\\\\-])(?:file:\\/\\/)?(?:[A-Za-z]:)?[\\\\/](?:Users|home)[\\\\/]${NAME}(?:[\\\\/][^\\s"'<>|]*)?`, 'gi');
const DRIVE_PATH = new RegExp(`(?<![\\w/.-])(?:file:\\/\\/\\/?)?[A-Za-z]:[\\\\/](?:${NAME}[\\\\/])*(?:${NAME})?[^\\s"'<>|]*`, 'g');
// Two addresses stuck together (a@b.cca@b.cc): the first domain swallows a letter of the second, its domain stays behind.
const EMAIL_TAIL = /\[EMAIL\](?:@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)+/gu;
const EMAIL = /[\p{L}\p{N}._%+'!#$&*=?^`{}~-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

function scrub(text) {
  // redact first: `://user:password@host` must lose its password before the email rule sees `password@host`.
  let out = redact(text, Infinity);
  for (const pattern of EXTRA_TOKENS) out = out.replace(pattern, MASK);
  return out.replace(HOME_PATH, '[PATH]').replace(DRIVE_PATH, '[PATH]').replace(EMAIL, '[EMAIL]').replace(EMAIL_TAIL, '[EMAIL]');
}

module.exports = { scrub };
