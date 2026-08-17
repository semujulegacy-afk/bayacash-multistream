// services/rateLimitStore.js
//
// Wraps express-rate-limit so every limiter created in server.js is backed
// by Redis when REDIS_URL is configured (see services/redisClient.js),
// instead of express-rate-limit's default in-memory store. In-memory
// counters live inside one Node process — the moment BayaCash runs more
// than one instance, each instance enforces the configured limit
// independently against its own count, so "5 withdrawals/minute" quietly
// becomes "5 × instance-count withdrawals/minute" with no error, no log,
// nothing. A shared Redis store makes every instance count against the
// same number.
//
// Falls back to express-rate-limit's normal in-memory store when
// REDIS_URL isn't set — correct as long as BayaCash runs on exactly one
// instance, same as it does today.

const rateLimit  = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { getRedisClient } = require('./redisClient');

/**
 * Same options object express-rate-limit's own rateLimit() accepts, plus
 * a required `name` used as the Redis key prefix so the checkout, payout,
 * auth, and admin limiters — which all share one Redis instance — never
 * collide with each other's counters.
 *
 * @param {string} name    - short, unique identifier for this limiter
 *                           (e.g. 'checkout', 'payout', 'auth', 'admin')
 * @param {object} options - express-rate-limit options (windowMs, max,
 *                           message, standardHeaders, etc.)
 */
function createLimiter(name, options) {
  if (!name) {
    throw new Error('createLimiter: a unique `name` is required (used as the Redis key prefix).');
  }

  const redis = getRedisClient();
  const config = { ...options };

  if (redis) {
    config.store = new RedisStore({
      prefix: `rl:${name}:`,
      sendCommand: (...args) => redis.call(...args),
    });

    // A Redis outage or network blip must never turn into every checkout,
    // withdrawal, login, or admin request failing with a 500 — that would
    // make Redis a new single point of failure for money-moving traffic,
    // which is strictly worse than the in-memory-only behavior this is
    // replacing. passOnStoreError logs the failure and allows the request
    // through unrate-limited for that one request, rather than blocking it.
    config.passOnStoreError = true;
  }

  return rateLimit(config);
}

module.exports = { createLimiter };
