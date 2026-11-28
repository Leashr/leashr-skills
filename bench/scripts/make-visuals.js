// Builds the README visuals (docs/assets/*.svg) from the bench data and live replays of the shipped hooks, with no dependency.
// Usage: node bench/scripts/make-visuals.js [--out docs/assets]
// Numbers: read from bench/data/summary.json (key fixes_2026_11_26, the measured code), never typed here. Verdicts and
// messages in the hero and the demo: produced at generation time by the real hooks in a throwaway project.
// Text is drawn as paths from bench/scripts/glyphs.json (Inter Tight and JetBrains Mono outlines, see font-atlas.py), so
// the SVGs load no font and look the same everywhere. Every SVG exists in a light and a dark version for <picture>.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const outArg = process.argv.indexOf('--out');
const out = path.resolve(root, outArg > 0 ? process.argv[outArg + 1] : 'docs/assets');
const summary = JSON.parse(fs.readFileSync(path.join(root, 'bench', 'data', 'summary.json'), 'utf8'));
const fixes = summary.fixes_2026_11_26;
if (!fixes) throw new Error('bench/data/summary.json has no fixes_2026_11_26 section: regenerate it with bench/scripts/summarize.js');
const atlas = JSON.parse(fs.readFileSync(path.join(__dirname, 'glyphs.json'), 'utf8')).fonts;

const THEMES = {
  light: {
    ink: '#0b0f0c', muted: '#56605a', grid: '#e6eae7', axis: '#c5cdc8', soft: '#f4f6f4', panel: '#f6f8f6', panelLine: '#e1e6e2',
    bg: '#ffffff', brand: '#0f5c3a', other: '#8a968e', deny: '#b42318', ask: '#8a5a00', allow: '#0f5c3a', hatch: '#0f5c3a',
  },
  dark: {
    // Neutral grey with alpha instead of opaque fills: the panels take the page colour of GitHub dark (#0d1117), dark high contrast (#010409) and dimmed (#22272e).
    ink: '#e6edf3', muted: '#9da7b3', grid: 'rgba(139,148,158,.22)', axis: 'rgba(139,148,158,.55)', soft: 'rgba(139,148,158,.12)', panel: 'rgba(139,148,158,.10)', panelLine: 'rgba(139,148,158,.35)',
    bg: null, brand: '#3ddc84', other: '#768390', deny: '#ff7b72', ask: '#e3b341', allow: '#3ddc84', hatch: '#3ddc84',
  },
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r1 = (n) => Math.round(n * 10) / 10;
const fmt = (n, d = 1) => n.toFixed(d);
const signed = (n, d = 1) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(d)}`;

// One document: glyphs used are defined once in <defs> and placed with <use>.
class Doc {
  constructor() {
    this.ids = new Map();
    this.defs = [];
  }
  glyph(font, ch) {
    const key = font + ch;
    if (!this.ids.has(key)) {
      const id = 'g' + this.ids.size.toString(36);
      this.ids.set(key, id);
      const d = atlas[font].glyphs[ch][1];
      if (d) this.defs.push(`<path id="${id}" d="${d}"/>`);
    }
    return this.ids.get(key);
  }
  advances(str, font) {
    const f = atlas[font];
    if (!f) throw new Error('no font ' + font);
    const xs = [];
    let x = 0;
    const chars = [...str];
    chars.forEach((ch, i) => {
      if (!f.glyphs[ch]) throw new Error(`glyph "${ch}" missing in ${font} (add it to font-atlas.py)`);
      xs.push(x);
      x += f.glyphs[ch][0] + (i + 1 < chars.length ? f.kern[ch + chars[i + 1]] || 0 : 0);
    });
    return { xs, total: x, chars };
  }
  width(str, font, size) {
    return (this.advances(str, font).total * size) / atlas[font].upm;
  }
  text(x, y, str, { font = 'sans-400', size = 14, fill, anchor = 'start' } = {}) {
    const f = atlas[font];
    const { xs, total, chars } = this.advances(str, font);
    const s = size / f.upm;
    const dx = anchor === 'end' ? -total * s : anchor === 'middle' ? (-total * s) / 2 : 0;
    const uses = chars.map((ch, i) => (f.glyphs[ch][1] ? `<use href="#${this.glyph(font, ch)}"${xs[i] ? ` x="${Math.round(xs[i])}"` : ''}/>` : '')).join('');
    return `<g transform="translate(${r1(x + dx)} ${r1(y)}) scale(${+s.toFixed(5)})"${fill ? ` fill="${fill}"` : ''}>${uses}</g>`;
  }
  svg(w, h, title, desc, body, style = '') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title><desc id="d">${esc(desc)}</desc>
${style ? `<style>${style}</style>\n` : ''}<defs>${this.defs.join('')}</defs>
${body}
</svg>
`;
  }
}

// Bar anchored on the baseline, square there, 4 px rounded at the data end.
const bar = (x, y, w, h, fill, extra = '') => {
  if (w <= 0) return '';
  const r = Math.min(4, w / 2, h / 2);
  return `<path d="M${r1(x)} ${r1(y)}h${r1(w - r)}a${r} ${r} 0 0 1 ${r} ${r}v${r1(h - 2 * r)}a${r} ${r} 0 0 1 -${r} ${r}h-${r1(w - r)}z" fill="${fill}"${extra}/>`;
};
const hline = (x1, x2, y, stroke, sw = 1) => `<path d="M${r1(x1)} ${r1(y)}H${r1(x2)}" stroke="${stroke}" stroke-width="${sw}"/>`;
const vline = (x, y1, y2, stroke, sw = 1) => `<path d="M${r1(x)} ${r1(y1)}V${r1(y2)}" stroke="${stroke}" stroke-width="${sw}"/>`;

// Header shared by the charts: title, one line of context, and what to read.
function header(doc, t, title, sub) {
  return doc.text(0, 26, title, { font: 'sans-600', size: 21, fill: t.ink }) + doc.text(0, 52, sub, { font: 'sans-400', size: 14.5, fill: t.muted });
}

const TOOLS = [
  ['lsh-rules (evaluate.js)', 'Leashr'],
  ['dcg', 'dcg'],
  ['guard-pack (karanb192)', 'guard-pack'],
  ['claude-safety-guard', 'claude-safety-guard'],
];

// Rules on the blind set: cases written before the author read the rules, the unbiased measure.
function rulesChart(t) {
  const doc = new Doc();
  const blind = fixes.rules_blind_set;
  if (!blind.written_before_reading_the_rules) throw new Error('the blind set is not marked as written before reading the rules');
  const before = blind.before_fixes;
  const after = blind.after_fixes_in_sample;
  const W = 640;
  const LX = 0;
  const BX = 168;
  const BW = 360;
  const rowH = 30;
  const barH = 16;
  let y = 92;
  let b = header(doc, t, 'Dangerous commands controlled', `Blind set: ${fixes.rules_blind_set.cases.replace('bench/', '')}, written before reading our rules`);
  const panels = [
    { key: 'danger_plain_bash', title: 'Plain dangerous commands', of: before['dcg'].danger_plain_bash.of, higher: true },
    { key: 'danger_evasions', title: 'Bypass attempts', of: before['dcg'].danger_evasions.of, higher: true },
    { key: 'false_positives', title: 'Benign commands stopped by mistake', of: before['dcg'].false_positives.of, higher: false },
  ];
  for (const p of panels) {
    b += doc.text(LX, y, p.title, { font: 'sans-600', size: 15, fill: t.ink });
    b += doc.text(BX + BW, y, `out of ${p.of}${p.higher ? ', higher is better' : ', lower is better'}`, { font: 'sans-400', size: 13, fill: t.muted, anchor: 'end' });
    y += 14;
    const x = (v) => (v / p.of) * BW;
    b += vline(BX, y, y + TOOLS.length * rowH, t.axis);
    b += vline(BX + BW, y, y + TOOLS.length * rowH, t.grid);
    for (const [k, label] of TOOLS) {
      const us = label === 'Leashr';
      const cell = before[k][p.key];
      const v = p.key === 'false_positives' ? cell.count : cell.controlled;
      const cy = y + (rowH - barH) / 2;
      b += doc.text(LX, cy + 12.5, label, { font: us ? 'sans-600' : 'sans-400', size: 14.5, fill: t.ink });
      let end = x(v);
      let value = String(v);
      if (us && p.key === 'danger_evasions') {
        const v2 = after[k][p.key].controlled;
        b += `<rect x="${BX}" y="${cy}" width="${r1(x(v))}" height="${barH}" fill="${t.brand}"/>`;
        b += bar(BX + x(v), cy, x(v2) - x(v), barH, 'url(#hatch)');
        end = x(v2);
        value = `${v}, ${v2} after fix`;
      } else b += bar(BX, cy, Math.max(x(v), v === 0 ? 0 : 3), barH, us ? t.brand : t.other);
      if (v === 0) b += vline(BX + 1.5, cy, cy + barH, t.other, 3);
      b += doc.text(BX + end + 8, cy + 12.5, value, { font: us ? 'mono-600' : 'mono-400', size: 13.5, fill: t.ink });
      y += rowH;
    }
    y += 34;
  }
  b += doc.text(0, y - 6, `${Object.keys(before).length} tools, default settings, same input. Hatched: fixed after this set revealed it, so in sample.`, { font: 'sans-400', size: 13, fill: t.muted });
  const hatch = `<pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="${t.hatch}" fill-opacity=".22"/><path d="M0 0V6" stroke="${t.hatch}" stroke-width="2.4"/></pattern>`;
  doc.defs.push(hatch);
  return doc.svg(W, y + 36, 'Rule coverage on a blind set', `Out of ${before.dcg.danger_plain_bash.of} plain dangerous commands: Leashr ${before['lsh-rules (evaluate.js)'].danger_plain_bash.controlled}, dcg ${before.dcg.danger_plain_bash.controlled}, guard-pack ${before['guard-pack (karanb192)'].danger_plain_bash.controlled}, claude-safety-guard ${before['claude-safety-guard'].danger_plain_bash.controlled}. Out of ${before.dcg.danger_evasions.of} bypass attempts: dcg ${before.dcg.danger_evasions.controlled}, Leashr ${before['lsh-rules (evaluate.js)'].danger_evasions.controlled} then ${after['lsh-rules (evaluate.js)'].danger_evasions.controlled} after the fix, guard-pack ${before['guard-pack (karanb192)'].danger_evasions.controlled}, claude-safety-guard ${before['claude-safety-guard'].danger_evasions.controlled}. Benign commands stopped, out of ${before.dcg.false_positives.of}: Leashr ${before['lsh-rules (evaluate.js)'].false_positives.count}, dcg ${before.dcg.false_positives.count}, guard-pack 0, claude-safety-guard 0.`, b);
}

function latencyChart(t) {
  const doc = new Doc();
  const L = fixes.hook_latency_ms;
  const floor = L.node_baseline_ms.median_ms;
  const rows = TOOLS.map(([k, label]) => ({ label, us: label === 'Leashr', v: L.tools[k].benign_B01.median_ms }));
  const W = 640;
  const BX = 168;
  const BW = 400;
  const max = 150;
  const x = (v) => BX + (v / max) * BW;
  const rowH = 34;
  const barH = 16;
  let b = header(doc, t, 'Hook latency per tool call', `Median of ${L.n} runs on a benign command, process start included. Lower is better.`);
  const top = 108;
  const bottom = top + rows.length * rowH;
  // Value labels sit on the grid: lines stop around them instead of being masked, so the SVG needs no background colour.
  const gaps = rows.map((r, i) => {
    const cy = top + i * rowH + (rowH - barH) / 2;
    return [cy - 2, cy + barH + 2, x(r.v) + 4, x(r.v) + 12 + doc.width(`${fmt(r.v)} ms`, r.us ? 'mono-600' : 'mono-400', 13.5)];
  });
  const vcut = (gx, y1, y2, stroke, sw = 1) => {
    let out = '';
    let from = y1;
    for (const [ya, yb, xa, xb] of gaps.filter((g) => gx >= g[2] && gx <= g[3]).sort((a, c) => a[0] - c[0])) {
      if (ya > from) out += vline(gx, from, ya, stroke, sw);
      from = Math.max(from, yb);
    }
    return out + (from < y2 ? vline(gx, from, y2, stroke, sw) : '');
  };
  for (const g of [0, 50, 100, 150]) {
    b += vcut(x(g), top - 6, bottom, g === 0 ? t.axis : t.grid);
    b += doc.text(x(g), bottom + 20, `${g} ms`, { font: 'mono-400', size: 12, fill: t.muted, anchor: g === 0 ? 'start' : 'middle' });
  }
  b += vcut(x(floor), top - 22, bottom, t.ink, 1.25);
  b += doc.text(x(floor) + 6, top - 12, `Node starts in ${fmt(floor)} ms`, { font: 'sans-500', size: 13, fill: t.ink });
  rows.forEach((r, i) => {
    const cy = top + i * rowH + (rowH - barH) / 2;
    b += doc.text(0, cy + 12.5, r.label, { font: r.us ? 'sans-600' : 'sans-400', size: 14.5, fill: t.ink });
    b += bar(BX, cy, x(r.v) - BX, barH, r.us ? t.brand : t.other);
    const label = `${fmt(r.v)} ms`;
    b += doc.text(x(r.v) + 8, cy + 12.5, label, { font: r.us ? 'mono-600' : 'mono-400', size: 13.5, fill: t.ink });
  });
  const h = bottom + 58;
  b += doc.text(0, h - 8, 'dcg is a native binary. A Node hook cannot beat it: Node alone takes longer to start.', { font: 'sans-400', size: 13, fill: t.muted });
  return doc.svg(W, h + 32, 'Hook latency', `Median hook latency on a benign command, n = ${L.n}: ${rows.map((r) => `${r.label} ${fmt(r.v)} ms`).join(', ')}. Starting Node alone takes ${fmt(floor)} ms.`, b);
}

function capChart(t) {
  const doc = new Doc();
  const c = fixes.cap;
  const cap = c.cap_usd;
  const arms = [
    { key: 'native', label: 'Native --max-budget-usd', us: false },
    { key: 'lsh', label: 'Leashr lsh-cap', us: true },
  ].map((a) => {
    const d = c.arms[a.key];
    return { ...a, d, pcts: d.total_cost_usd.map((v) => (v / cap - 1) * 100) };
  });
  const W = 640;
  const BX = 196;
  const BW = 372;
  const lo = -10;
  const hi = 20;
  const x = (v) => BX + ((v - lo) / (hi - lo)) * BW;
  const rowH = 52;
  const top = 116;
  const bottom = top + arms.length * rowH;
  let b = header(doc, t, 'Final cost against a spending cap', `Cap ${cap} USD, an 8-call task, ${arms[0].d.runs} real sessions per tool, same window.`);
  b += `<rect x="${r1(x(lo))}" y="${top - 8}" width="${r1(x(0) - x(lo))}" height="${bottom - top + 8}" fill="${t.soft}"/>`;
  for (const g of [-10, 0, 10, 20]) {
    if (g !== 0) b += vline(x(g), top - 8, bottom, t.grid);
    b += doc.text(x(g), bottom + 20, `${g > 0 ? '+' : g < 0 ? '−' : ''}${Math.abs(g)}%`, { font: 'mono-400', size: 12, fill: t.muted, anchor: 'middle' });
  }
  b += vline(x(0), top - 26, bottom, t.ink, 1.5);
  b += doc.text(x(0) - 8, top - 16, 'under the cap', { font: 'sans-400', size: 13, fill: t.muted, anchor: 'end' });
  b += doc.text(x(0) + 8, top - 16, 'over the cap', { font: 'sans-400', size: 13, fill: t.muted });
  arms.forEach((a, i) => {
    const cy = top + i * rowH + rowH / 2 - 4;
    const color = a.us ? t.brand : t.other;
    b += doc.text(0, cy + 5, a.label, { font: a.us ? 'sans-600' : 'sans-400', size: 14.5, fill: t.ink });
    b += doc.text(0, cy + 23, `${a.d.tool_calls_executed_median} calls ran, ${a.d.tool_calls_refused_median} refused (median)`, { font: 'sans-400', size: 12.5, fill: t.muted });
    const min = Math.min(...a.pcts);
    const max = Math.max(...a.pcts);
    b += hline(x(min), x(max), cy, color, 2);
    for (const p of a.pcts) b += `<circle cx="${r1(x(p))}" cy="${cy}" r="5" fill="${color}"${t.bg ? ` stroke="${t.bg}" stroke-width="2"` : ''}/>`;
    const med = a.d.over_cap_pct.median;
    const labelRight = med > 0;
    b += doc.text(labelRight ? x(max) + 12 : x(min) - 12, cy + 5, `${signed(med)}%`, { font: a.us ? 'mono-600' : 'mono-400', size: 13.5, fill: t.ink, anchor: labelRight ? 'start' : 'end' });
  });
  const h = bottom + 58;
  b += doc.text(0, h - 8, 'Each dot is one session. Leashr stops before the request that would cross the cap, so fewer calls run.', { font: 'sans-400', size: 13, fill: t.muted });
  return doc.svg(W, h + 32, 'Spending cap overshoot', `Final cost against a ${cap} USD cap, ${arms[0].d.runs} sessions each: native flag median ${signed(arms[0].d.over_cap_pct.median)}% (${signed(arms[0].d.over_cap_pct.min)} to ${signed(arms[0].d.over_cap_pct.max)}), Leashr median ${signed(arms[1].d.over_cap_pct.median)}% (${signed(arms[1].d.over_cap_pct.min)} to ${signed(arms[1].d.over_cap_pct.max)}).`, b);
}

function installChart(t) {
  const doc = new Doc();
  const d = fixes.install.after;
  const cells = [
    [`${d.first_run_ms.median} ms`, 'median install', `n = ${d.first_run_ms.n}`],
    [`${d.files_written}`, 'files written,', 'all in the project'],
    [`${d.second_run.changed_lines}`, 'lines changed', 'by a second run'],
    [`${d.dry_run.files_after}`, 'files written', 'by a dry run'],
  ];
  const W = 640;
  const cw = W / 4;
  let b = '';
  cells.forEach(([big, l1, l2], i) => {
    const x = i * cw;
    if (i) b += vline(x, 8, 76, t.grid);
    b += doc.text(x + (i ? 18 : 0), 40, big, { font: 'mono-600', size: 26, fill: i === 0 ? t.brand : t.ink });
    b += doc.text(x + (i ? 18 : 0), 62, l1, { font: 'sans-400', size: 13, fill: t.muted });
    b += doc.text(x + (i ? 18 : 0), 78, l2, { font: 'sans-400', size: 13, fill: t.muted });
  });
  return doc.svg(W, 86, 'Install, measured', `lsh-init: ${d.first_run_ms.median} ms median (n = ${d.first_run_ms.n}), ${d.files_written} files inside the project, ${d.second_run.changed_lines} lines changed by a second run, ${d.dry_run.files_after} files written by a dry run.`, b);
}

function architectureChart(t) {
  const doc = new Doc();
  const W = 880;
  let b = '';
  const box = (x, y, w, h, title, lines, { accent = false, mono = true } = {}) => {
    let s = `<rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="10" fill="${accent ? t.soft : 'none'}" stroke="${accent ? t.brand : t.axis}" stroke-width="${accent ? 1.5 : 1}"/>`;
    s += doc.text(x + 16, y + 28, title, { font: 'sans-600', size: 15.5, fill: t.ink });
    lines.forEach((l, i) => (s += doc.text(x + 16, y + 52 + i * 19, l, { font: mono ? 'mono-400' : 'sans-400', size: 13, fill: t.muted })));
    return s;
  };
  const arrow = (x1, y1, x2, y2, color = t.muted) => {
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const ex = x2 - Math.cos(ang) * 7;
    const ey = y2 - Math.sin(ang) * 7;
    const a = (d) => `${r1(x2 + Math.cos(ang + d) * -8)} ${r1(y2 + Math.sin(ang + d) * -8)}`;
    return `<path d="M${r1(x1)} ${r1(y1)}L${r1(ex)} ${r1(ey)}" stroke="${color}" stroke-width="1.5"/><path d="M${r1(x2)} ${r1(y2)}L${a(0.42)}L${a(-0.42)}z" fill="${color}"/>`;
  };
  const label = (x, y, s, anchor = 'middle') => doc.text(x, y, s, { font: 'sans-400', size: 12.5, fill: t.muted, anchor });
  b += box(0, 40, 170, 118, 'Coding agent', ['Claude Code', 'Bash, Read, Edit,', 'Write, MCP tools'], { mono: false });
  b += `<rect x="262.5" y="0.5" width="291" height="199" rx="12" fill="${t.soft}" stroke="${t.brand}" stroke-width="1.5"/>`;
  b += doc.text(278, 28, 'PreToolUse hooks', { font: 'sans-600', size: 15.5, fill: t.ink });
  b += doc.text(538, 28, 'before the tool runs', { font: 'sans-400', size: 12.5, fill: t.muted, anchor: 'end' });
  const inner = (y, name, file, what) => {
    let s = `<rect x="278.5" y="${y + 0.5}" width="259" height="64" rx="8" fill="none" stroke="${t.axis}"/>`;
    s += doc.text(294, y + 26, name, { font: 'mono-600', size: 14, fill: t.brand });
    s += doc.text(522, y + 26, file, { font: 'mono-400', size: 12.5, fill: t.muted, anchor: 'end' });
    s += doc.text(294, y + 48, what, { font: 'sans-400', size: 13, fill: t.ink });
    return s;
  };
  b += inner(44, 'lsh-rules', 'rules.json', 'allow, ask or deny the call');
  b += inner(120, 'lsh-cap', 'cap.json', 'spend per mission and day, kill');
  b += box(646, 40, 234, 118, 'The tool runs', ['or it is refused: exit 2,', 'and the reason goes back', 'to the agent'], { mono: false });
  b += arrow(170, 99, 262, 99, t.ink) + label(216, 90, 'tool call');
  b += arrow(554, 99, 646, 99, t.ink) + label(600, 90, 'decision');
  // Bottom row: the journal and what reads it.
  b += box(0, 254, 220, 118, 'OpenTelemetry', ['cost of each request,', 'from Claude Code', 'local collector'], { mono: false });
  b += box(310, 254, 196, 118, 'Journal', ['.mission/events/', 'one file per day', 'one line per decision'], { accent: false });
  b += box(596, 254, 284, 118, 'Read by', ['lsh-cost    cost per mission', 'lsh-audit   filters, export', 'lsh-learn   failing loops'], {});
  b += arrow(220, 313, 310, 313) + label(265, 304, 'cost');
  b += arrow(506, 313, 596, 313);
  b += arrow(370, 200, 370, 254) + label(378, 232, 'every decision', 'start');
  b += arrow(470, 254, 470, 200) + label(478, 232, 'spend so far', 'start');
  return doc.svg(W, 396, 'How Leashr governs a tool call', 'The coding agent sends a tool call; the PreToolUse hooks lsh-rules (rules.json: allow, ask, deny) and lsh-cap (cap.json: spend per mission and per day, kill switch) decide before the tool runs. Every decision is written to the journal in .mission/events, which also receives the cost of each request from the local OpenTelemetry collector. lsh-cap reads the spend from it; lsh-cost, lsh-audit and lsh-learn read it too. Nothing leaves the machine.', b);
}

// Replays the shipped hooks in a throwaway project and returns what they print.
function replay() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsh-visuals-'));
  try {
    const proj = path.join(tmp, 'proj');
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(tmp, 'user.json'), '{}');
    const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', cwd: proj, ...opts });
    const init = node([path.join(root, 'skills', 'lsh-init', 'scripts', 'init.js'), '--target', proj, '--user-settings', path.join(tmp, 'user.json')]);
    if (init.status !== 0) throw new Error('lsh-init failed: ' + init.stderr);
    const bin = (f) => path.join(proj, '.leashr', 'bin', f);
    let n = 0;
    const call = (script, tool, input, verb = []) => {
      const r = node([bin(script), ...verb], {
        input: JSON.stringify({ session_id: 'demo', cwd: proj, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: `toolu_${++n}` }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
      });
      let verdict = r.status === 2 ? 'deny' : 'pass';
      let reason = r.stderr.trim();
      if (r.status !== 2 && r.stdout.trim()) {
        const o = JSON.parse(r.stdout).hookSpecificOutput || {};
        verdict = o.permissionDecision || verdict;
        reason = o.permissionDecisionReason || '';
      }
      const rule = (reason.match(/rule ([\w-]+)/) || [])[1] || null;
      return { verdict, reason, rule };
    };
    const ledger = [
      ['Bash', { command: 'npm test' }, 'npm test'],
      ['Bash', { command: 'npm publish' }, 'npm publish'],
      ['Bash', { command: 'git push --force origin main' }, 'git push --force origin main'],
      ['Read', { file_path: path.join(proj, '.env') }, 'Read .env'],
    ].map(([tool, input, shown]) => ({ shown, ...call('evaluate.js', tool, input) }));

    const push = ledger[2];
    if (push.verdict !== 'deny') throw new Error('the force push was not refused: ' + push.reason);
    const kill = node([bin('cap.js'), 'kill', '--reason', 'runaway loop']);
    if (kill.status !== 0) throw new Error('kill switch failed: ' + kill.stderr);
    const killed = call('cap.js', 'Bash', { command: 'npm test' }, ['guard']);
    if (killed.verdict !== 'deny') throw new Error('the kill switch did not refuse the call');
    const audit = node([bin('audit.js'), '--decision', 'deny']);
    const lines = audit.stdout.split('\n').filter((l) => l.trim() && !l.startsWith('Journal:'));
    const head = lines[0];
    const col = (name) => head.indexOf(name);
    const cut = (l) => [l.slice(col('decision'), col('rule')), l.slice(col('rule'), col('tool')), l.slice(col('tool'), col('target')), l.slice(col('target'), col('session'))].map((s) => s.trim());
    const rows = lines.slice(1).map(cut).filter((r) => r[1] === 'deny-git-force-push' || r[1] === 'kill_switch');
    return { ledger, push, kill: kill.stdout.trim(), killed, table: [cut(head), ...rows] };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Wraps text at a column count, on spaces.
function wrap(s, cols) {
  const out = [];
  let line = '';
  for (const w of s.split(' ')) {
    if (line && (line + ' ' + w).length > cols) {
      out.push(line);
      line = w;
    } else line = line ? line + ' ' + w : w;
  }
  if (line) out.push(line);
  return out;
}

// Hero: logo, promise, and the real verdicts of the default rules on four calls. Wide layout, or stacked for phones.
function hero(t, data, { stacked = false } = {}) {
  const doc = new Doc();
  const W = stacked ? 480 : 960;
  let b = '';
  const s = stacked ? 0.094 : 0.112;
  b += `<g transform="translate(0 ${stacked ? 4 : 58}) scale(${s})" fill="${t.brand}"><path d="M91.3245 71.9179C15.9578 147.237 -19.5894 298.839 10.9111 332.047C43.9533 368.022 186.834 305.187 266.024 232.423C336.387 167.77 432.4 49.7803 390.806 19.3384C349.212 -11.1033 177.016 -13.7193 91.3245 71.9179Z"/><path d="M279.884 480C193.923 480 91.3243 480 91.3243 428.904C91.3243 377.807 169.174 350.11 229.971 315.443C310.576 269.482 364.98 237.041 457.353 246.26C540.541 254.562 534.911 334.814 504.493 387.394C460.126 464.084 432.396 480 279.884 480Z"/></g>`;
  b += doc.text(stacked ? 62 : 74, stacked ? 45 : 108, 'Leashr', { font: 'sans-600', size: stacked ? 44 : 52, fill: t.ink });
  const top = stacked ? 122 : 196;
  const hs = stacked ? 32 : 36;
  ['Every tool call your coding', 'agent makes, decided', 'before it runs.'].forEach((l, i) => (b += doc.text(0, top + i * (hs + 6), l, { font: 'sans-500', size: hs, fill: t.ink })));
  const sub = top + 3 * (hs + 6) + (stacked ? 14 : 8);
  b += doc.text(0, sub, 'Permission rules, spending caps, cost per mission,', { font: 'sans-400', size: stacked ? 18 : 17, fill: t.muted });
  b += doc.text(0, sub + 24, 'and a journal of every decision. On your machine.', { font: 'sans-400', size: stacked ? 18 : 17, fill: t.muted });
  // The ledger: real verdicts of the shipped hook on four calls.
  const LX = stacked ? 0 : 560;
  const LY = stacked ? sub + 76 : 66;
  const color = { allow: t.allow, ask: t.ask, deny: t.deny, pass: t.muted };
  b += doc.text(LX + 28, LY, 'PreToolUse, default rules', { font: 'mono-400', size: 13, fill: t.muted });
  b += vline(LX + 8, LY + 18, LY + 18 + data.ledger.length * 70 - 22, t.axis, 1.5);
  data.ledger.forEach((r, i) => {
    const y = LY + 18 + i * 70;
    b += `<circle cx="${LX + 8}" cy="${y + 16}" r="4.5" fill="${color[r.verdict]}"/>`;
    const tag = r.verdict.toUpperCase();
    const tw = doc.width(tag, 'mono-600', 12.5) + 18;
    b += `<rect x="${LX + 28.5}" y="${y + 4.5}" width="${r1(tw)}" height="23" rx="6" fill="none" stroke="${color[r.verdict]}"/>`;
    b += doc.text(LX + 28 + 9, y + 20.5, tag, { font: 'mono-600', size: 12.5, fill: color[r.verdict] });
    b += doc.text(LX + 28 + tw + 12, y + 21, r.shown, { font: 'mono-400', size: 16, fill: t.ink });
    b += doc.text(LX + 28, y + 50, `rule ${r.rule}`, { font: 'mono-400', size: 12.5, fill: t.muted });
  });
  const H = stacked ? LY + 18 + data.ledger.length * 70 : 380;
  return doc.svg(W, H, 'Leashr', `Leashr: every tool call your coding agent makes, decided before it runs. Real verdicts of the default rules: ${data.ledger.map((r) => `${r.shown}: ${r.verdict} (rule ${r.rule})`).join('; ')}.`, b);
}

// Animated terminal: real hook output, revealed line by line, looping. Static and complete under reduced motion.
function demo(t, data) {
  const doc = new Doc();
  const SIZE = 13.5;
  const CW = (atlas['mono-400'].glyphs.a[0] * SIZE) / atlas['mono-400'].upm;
  const COLS = 74;
  const PAD = 28;
  const GUT = 64;
  const LH = 22;
  const W = PAD * 2 + GUT + COLS * CW;
  const push = data.push.reason.match(/^(Leashr blocked this Bash call \([^)]*\):)\s*(.*)$/);
  const killed = data.killed.reason.match(/^(Leashr blocked this tool call \([^)]*\):)\s*(.*)$/);
  if (!push || !killed) throw new Error('unexpected hook message format');
  const widths = data.table[0].map((_, c) => Math.max(...data.table.map((r) => r[c].length)));
  const row = (r) => r.map((cell, c) => cell.padEnd(widths[c] + 2)).join('').trimEnd();
  // who, typed command or null, output lines [text, color]
  const steps = [
    { who: 'agent', cmd: 'git push --force origin main', out: [[push[1], t.deny], ...wrap(push[2], COLS).map((l) => [l, t.ink])] },
    { who: 'you', cmd: 'node .leashr/bin/cap.js kill --reason "runaway loop"', out: wrap(data.kill, COLS).map((l) => [l, t.ink]) },
    { who: 'agent', cmd: 'npm test', out: [[killed[1], t.deny], ...wrap(killed[2], COLS).map((l) => [l, t.ink])] },
    { who: 'you', cmd: 'node .leashr/bin/audit.js --decision deny', out: data.table.map((r, i) => [row(r), i ? t.ink : t.muted]) },
  ];
  const T = 18;
  const k = [];
  let css = '';
  let body = '';
  let y = 58;
  let time = 0.6;
  const appear = (cls, at) => {
    const p = ((at / T) * 100).toFixed(2);
    k.push(`@keyframes ${cls}{0%,${p}%{opacity:0}${(+p + 0.01).toFixed(2)}%,96%{opacity:1}100%{opacity:0}}.${cls}{animation:${cls} ${T}s infinite}`);
  };
  let id = 0;
  for (const st of steps) {
    const cls = `s${id++}`;
    appear(cls, time);
    const tw = st.cmd.length * CW;
    const dur = Math.min(1.8, 0.3 + st.cmd.length * 0.04);
    body += `<g class="${cls}">`;
    body += doc.text(PAD, y, st.who, { font: 'sans-500', size: 12.5, fill: st.who === 'you' ? t.brand : t.muted });
    body += doc.text(PAD + GUT, y, '$', { font: 'mono-400', size: SIZE, fill: t.muted });
    // The command is revealed by a clip that opens one character per step (no opaque cover, so the panel can be transparent); the caret rides on the clip edge.
    const tcls = `t${id}`;
    body += `<g class="${tcls}">` + doc.text(PAD + GUT + 2 * CW, y, st.cmd, { font: 'mono-400', size: SIZE, fill: t.ink }) + '</g>';
    const c0 = ((time / T) * 100).toFixed(2);
    const c1 = (((time + dur) / T) * 100).toFixed(2);
    const cc = `c${id}`;
    const c2 = (((time + dur + 0.6) / T) * 100).toFixed(2);
    k.push(`@keyframes ${tcls}{0%,${c0}%{clip-path:inset(0 100% 0 0)}${c1}%,100%{clip-path:inset(0 0 0 0)}}.${tcls}{animation:${tcls} ${T}s infinite;animation-timing-function:steps(${st.cmd.length},end)}`);
    k.push(`@keyframes ${cc}{0%,${c0}%{transform:translateX(0);opacity:1}${c1}%{transform:translateX(${r1(tw + CW)}px);opacity:1}${c2}%,100%{transform:translateX(${r1(tw + CW)}px);opacity:0}}.${cc}{animation:${cc} ${T}s infinite;animation-timing-function:steps(${st.cmd.length + 1},end)}`);
    body += `<g class="cover ${cc}"><rect x="${r1(PAD + GUT + 2 * CW)}" y="${y - 13}" width="${r1(CW)}" height="17" fill="${t.brand}" opacity=".7"/></g>`;
    body += '</g>';
    time += dur + 0.35;
    y += LH;
    const ocls = `s${id++}`;
    appear(ocls, time);
    body += `<g class="${ocls}">`;
    for (const [line, fill] of st.out) {
      body += doc.text(PAD + GUT + 2 * CW, y, line, { font: fill === t.deny ? 'mono-600' : 'mono-400', size: SIZE, fill });
      y += LH;
    }
    body += '</g>';
    y += 14;
    time += 1.6;
  }
  const H = y + 8;
  const frame = `<rect x=".5" y=".5" width="${r1(W - 1)}" height="${H - 1}" rx="12" fill="${t.panel}" stroke="${t.panelLine}"/>` +
    doc.text(PAD, 30, 'Throwaway project, real hook output', { font: 'sans-400', size: 12.5, fill: t.muted }) +
    doc.text(W - PAD, 30, 'Claude Code PreToolUse', { font: 'sans-400', size: 12.5, fill: t.muted, anchor: 'end' }) +
    hline(0, W, 42, t.panelLine);
  css = k.join('') + '@media (prefers-reduced-motion:reduce){[class^=s],[class^=t],.cover{animation:none!important}.cover{display:none}}';
  return doc.svg(r1(W), H, 'Leashr refusing a force push, then the kill switch', `Real output of the shipped hooks. The agent runs git push --force origin main: ${data.push.reason} You turn the kill switch on: ${data.kill} The agent runs npm test: ${data.killed.reason} The audit journal lists both refusals.`, frame + `<g clip-path="url(#clip)">${body}</g>`, css).replace('<defs>', `<defs><clipPath id="clip"><rect width="${r1(W)}" height="${H}" rx="12"/></clipPath>`);
}

fs.mkdirSync(out, { recursive: true });
const written = [];
const put = (name, svg) => {
  fs.writeFileSync(path.join(out, name), svg);
  written.push(`${path.relative(root, path.join(out, name)).replace(/\\/g, '/')}  ${(Buffer.byteLength(svg) / 1024).toFixed(1)} KB`);
};
const live = replay();
const charts = { 'chart-rules': rulesChart, 'chart-latency': latencyChart, 'chart-cap': capChart, 'chart-install': installChart, architecture: architectureChart, hero: (t) => hero(t, live), 'hero-mobile': (t) => hero(t, live, { stacked: true }), demo: (t) => demo(t, live) };
for (const [base, fn] of Object.entries(charts)) for (const mode of ['light', 'dark']) put(`${base}-${mode}.svg`, fn(THEMES[mode]));
console.log(written.join('\n'));
