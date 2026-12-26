import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addApiUsage, emptyUsage, costOf, mergeUsage, priceFor } from '../lib/pricing.js';

test('1h cache writes price at 2x input, 5m at 1.25x', () => {
  // Expected values come from priceFor, so a local `prices` override in config.json doesn't break the test.
  const p = priceFor('claude-opus-5-5');
  const a = emptyUsage();
  addApiUsage(a, { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1e6,
    cache_creation: { ephemeral_5m_input_tokens: 250000, ephemeral_1h_input_tokens: 750000 } });
  assert.equal(a.cacheWrite, 1e6); assert.equal(a.cacheWrite1h, 750000);
  assert.ok(Math.abs(costOf({ 'claude-opus-5-5': a }).cost - (0.25 * p.cacheWrite + 0.75 * p.cacheWrite1h)) < 1e-9);
});

test('rows without the 1h split (old usage, other sources) stay at 5m price', () => {
  const p = priceFor('claude-opus-5-5');
  const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6, msgs: 1 };
  assert.ok(Math.abs(costOf({ 'claude-opus-5-5': u }).cost - p.cacheWrite) < 1e-9);
  const m = mergeUsage({ 'claude-opus-5-5': u }, { 'claude-opus-5-5': { ...u, cacheWrite1h: 1e6 } });
  assert.equal(m['claude-opus-5-5'].cacheWrite1h, 1e6);
  assert.ok(Math.abs(costOf(m).cost - (p.cacheWrite + p.cacheWrite1h)) < 1e-9);
});

test('5.6 models are priced like 5.5 (CHITO-56: the CLI bills them the same), not by the bare claude-opus-5 prefix', () => {
  assert.deepEqual(priceFor('claude-opus-5-6'), priceFor('claude-opus-5-5'));
  assert.deepEqual(priceFor('claude-sonnet-5-6'), priceFor('claude-sonnet-5-5'));
});
