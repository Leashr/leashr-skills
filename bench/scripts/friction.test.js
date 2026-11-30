'use strict';
// Non-regression of the friction figures. Thresholds are frozen on the values measured for 0.1.3
// (bench/data/friction-2026-11-30-skills.json, rules of 54 after the blind set 4): a figure that gets worse fails here. Lower is better everywhere.
// To accept a worse figure on purpose, change the threshold in the same commit and say why in the PR.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { contextCost, interruptions, latency } = require('./friction.js');

const DATA = path.join(__dirname, '..', 'data');
const FROZEN = {
  startup_tokens: { 'leashr-cost': 225, 'leashr-guard': 852, 'leashr-learn': 1198, 'leashr-ship': 434, leashr: 1632 },
  max_largest_body_tokens: 2170,
  min_benign_commands: 232,
  max_ask: 1,
  max_false_positive_deny: 0,
  max_hook_over_floor_median_ms: 60,
  max_hook_median_ms: 200,
};

test('tokens added to the context at session start do not grow, per plugin', () => {
  const { plugins } = contextCost();
  for (const [name, max] of Object.entries(FROZEN.startup_tokens)) {
    assert.ok(plugins[name].startup_tokens <= max, `${name}: ${plugins[name].startup_tokens} tokens, frozen at ${max}`);
  }
});

test('the default rules refuse no benign command and ask at most once (Z102 git checkout -- src/a.js), on the 232 benign commands of the five bench sets', () => {
  const r = interruptions();
  assert.ok(r.benign_commands >= FROZEN.min_benign_commands, `benign commands measured: ${r.benign_commands}`);
  assert.ok(r.ask <= FROZEN.max_ask, `ask on benign commands: ${r.ask_cases.join(' | ')}`);
  assert.ok(r.deny <= FROZEN.max_false_positive_deny, `false-positive deny: ${r.deny_cases.join(' | ')}`);
});

test('the PreToolUse hook stays within its latency budget (live, n = 15, spawn included)', () => {
  const r = latency(15);
  assert.ok(r.over_floor_median_ms <= FROZEN.max_hook_over_floor_median_ms, `${r.over_floor_median_ms} ms over the bare node floor`);
  assert.ok(r.evaluate.median_ms <= FROZEN.max_hook_median_ms, `median ${r.evaluate.median_ms} ms`);
});

test('the largest skill body read on invocation does not grow (skills split into references, 0.1.3)', () => {
  for (const [name, { largest_body: big }] of Object.entries(contextCost().plugins)) {
    assert.ok(big.tokens <= FROZEN.max_largest_body_tokens, `${name}: ${big.name} body is ${big.tokens} tokens, frozen at ${FROZEN.max_largest_body_tokens}`);
  }
});

test('the recorded measurement and summary.json agree with the frozen thresholds', () => {
  const rec = JSON.parse(fs.readFileSync(path.join(DATA, 'friction-2026-11-30-skills.json'), 'utf8'));
  for (const [name, max] of Object.entries(FROZEN.startup_tokens)) assert.ok(rec.context.plugins[name].startup_tokens <= max, name);
  assert.ok(rec.interruptions.ask <= FROZEN.max_ask && rec.interruptions.deny <= FROZEN.max_false_positive_deny);
  assert.ok(rec.latency.over_floor_median_ms <= FROZEN.max_hook_over_floor_median_ms);
  const sum = JSON.parse(fs.readFileSync(path.join(DATA, 'summary.json'), 'utf8'));
  assert.equal(sum.friction.source, 'bench/data/friction-2026-11-30-skills.json');
  assert.deepEqual(sum.friction.startup_tokens, Object.fromEntries(Object.entries(rec.context.plugins).map(([k, v]) => [k, v.startup_tokens])));
  assert.equal(sum.friction.interruptions.deny, rec.interruptions.deny);
});
