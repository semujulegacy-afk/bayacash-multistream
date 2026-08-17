// services/redisClient.js
//
// Shared Redis connection. Currently used by:
//   - services/rateLimitStore.js, so request counts for the checkout,
//     payout, auth, and admin rate limiters are shared across every
//     BayaCash instance instead of counted separately per-process.
//
// REDIS_URL is OPTIONAL. Without it, getRedisClient() returns null and
// callers fall back to their single-instance behavior (express-rate-limit's
// normal in-memory store, in this case) — correct and sufficient as long
// as BayaCash runs on exactly one server process, same as it does today.
// The moment a second instance is added (a second Railway replica,
// horizontal scale-out), an in-memory counter silently stops being
// accurate — each instance enforces its own limit independently, so a
// "5 withdrawals/minute" cap quietly becomes "5 × instance-count" with no
// error anywhere. REDIS_URL is what closes that gap; this module exists
// so every caller that needs a shared, cross-instance counter can share
// one Redis connection instead of opening its own.

const Redis = require('ioredis');

let client = null;
let warned = false;

/**
 * Returns the shared Redis client, creating it on first call. Returns
 * null (and logs a one-time warning) if REDIS_URL isn't set — callers
 * must treat null as "fall back to single-instance behavior," not as an
 * error to throw on.
 */
function getRedisClient() {
  if (!process.env.REDIS_URL) {
    if (!warned) {
      console.warn(
        '[redis] REDIS_URL not set — rate limiting will use in-memory, ' +
        'per-process counters. This is fine on a single server instance, ' +
        'but silently under-enforces limits the moment BayaCash runs on ' +
        'more than one instance at once. Set REDIS_URL before scaling out.'
      );
      warned = true;
    }
    return null;
  }

  if (client) return client;

  client = new Redis(process.env.REDIS_URL, {
    // Rate limiting sits in front of every checkout/payout/auth/admin
    // request — a slow or down Redis must never make those requests hang
    // waiting on retries. Fail fast so the caller (rateLimitStore.js) can
    // fall open instead of blocking real traffic.
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });

  client.on('error', (err) => {
    // ioredis requires an 'error' listener or it crashes the process on
    // connection failure — this also gives ops a signal in logs the
    // moment Redis becomes unreachable, before any request even fails.
    console.error('[redis] Connection error:', err.message);
  });

  client.on('connect', () => {
    console.log('[redis] Connected.');
  });

  return client;
}

module.exports = { getRedisClient };
