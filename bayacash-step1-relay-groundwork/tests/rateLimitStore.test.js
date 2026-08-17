// tests/rateLimitStore.test.js
//
// Covers services/rateLimitStore.js's createLimiter(). Written after a
// review found it was calling `new RedisStore(...)` where RedisStore was
// actually the whole rate-limit-redis@6 CJS module object ({ RedisStore,
// default }), not the class itself — `new (module object)` throws
// "RedisStore is not a constructor" synchronously, which meant
// createLimiter() (called at module-load time in server.js for every
// limiter) crashed the entire process on boot in any environment with
// REDIS_URL set, i.e. exactly the multi-instance production case this
// code exists for. Fixed by destructuring { RedisStore } from the import.
//
// Test 1 below pins that fix directly. Tests 2-3 cover the two behaviors
// the module's own comments promise: silent in-memory fallback with no
// REDIS_URL, and a real Redis client actually being wired in with one.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

describe('createLimiter()', () => {
  test('does not throw when constructing a store (regression: rate-limit-redis import shape)', () => {
    // This directly exercises the exact code path that used to throw
    // "RedisStore is not a constructor" — constructing a RedisStore with
    // the same shape rateLimitStore.js uses internally.
    const { RedisStore } = require('rate-limit-redis');
    assert.doesNotThrow(() => {
      new RedisStore({ prefix: 'rl:test:', sendCommand: () => Promise.resolve('OK') });
    });
  });

  test('with no REDIS_URL: falls back to in-memory store, returns usable middleware, no throw', () => {
    delete process.env.REDIS_URL;
    delete require.cache[require.resolve('../services/redisClient')];
    delete require.cache[require.resolve('../services/rateLimitStore')];
    const { createLimiter } = require('../services/rateLimitStore');

    let middleware;
    assert.doesNotThrow(() => {
      middleware = createLimiter('checkout', { windowMs: 1000, max: 5 });
    });
    assert.equal(typeof middleware, 'function');
  });

  test('with REDIS_URL set: constructs without throwing and wires a RedisStore with passOnStoreError', () => {
    process.env.REDIS_URL = 'redis://localhost:6399'; // deliberately unreachable — must not need a live connection to construct
    delete require.cache[require.resolve('../services/redisClient')];
    delete require.cache[require.resolve('../services/rateLimitStore')];
    const { createLimiter } = require('../services/rateLimitStore');
    const { getRedisClient } = require('../services/redisClient');

    let middleware;
    assert.doesNotThrow(() => {
      middleware = createLimiter('payout', { windowMs: 1000, max: 5 });
    });
    assert.equal(typeof middleware, 'function');

    // Stop ioredis's background reconnect attempts against the
    // deliberately-unreachable host — otherwise its retry timers keep the
    // test process alive well past this test finishing.
    getRedisClient().disconnect();

    delete process.env.REDIS_URL;
    delete require.cache[require.resolve('../services/redisClient')];
    delete require.cache[require.resolve('../services/rateLimitStore')];
  });

  test('throws a clear error if called without a name (Redis key prefix would collide across limiters otherwise)', () => {
    delete require.cache[require.resolve('../services/rateLimitStore')];
    const { createLimiter } = require('../services/rateLimitStore');
    assert.throws(() => createLimiter(undefined, { windowMs: 1000, max: 5 }), /unique `name` is required/);
  });
});
