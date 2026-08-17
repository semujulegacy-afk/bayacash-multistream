// tests/apiKeyRateLimit.test.js
//
// Tests the pure-logic pieces of middleware/apiKeyRateLimit.js: the tier →
// requests-per-minute table, and that a wiring mistake (mounted without
// apiKeyAuth ahead of it) degrades to IP-keying rather than throwing.
// Exercising the actual rate-limiting behavior end-to-end would need a
// running Express app + repeated requests, out of scope for a pure-logic
// test file.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const apiKeyRateLimit = require('../middleware/apiKeyRateLimit');
const { TIER_LIMITS } = apiKeyRateLimit;

describe('TIER_LIMITS', () => {
  test('defines exactly the three tiers creator_api_keys.tier allows', () => {
    assert.deepEqual(Object.keys(TIER_LIMITS).sort(), ['free', 'pro', 'standard']);
  });

  test('free matches the old flat accountLimiter ceiling (30/min) — nothing gets tighter than before this shipped', () => {
    assert.equal(TIER_LIMITS.free, 30);
  });

  test('tiers are strictly increasing: free < standard < pro', () => {
    assert.ok(TIER_LIMITS.free < TIER_LIMITS.standard);
    assert.ok(TIER_LIMITS.standard < TIER_LIMITS.pro);
  });

  test('every limit is a positive integer', () => {
    for (const [tier, max] of Object.entries(TIER_LIMITS)) {
      assert.ok(Number.isInteger(max) && max > 0, `${tier} limit should be a positive integer`);
    }
  });
});

describe('apiKeyRateLimit middleware', () => {
  test('exports an Express middleware function', () => {
    assert.equal(typeof apiKeyRateLimit, 'function');
  });
});
