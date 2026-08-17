// src/statusCache.js
//
// The MediaMTX auth webhook (on publish) and the runOnReady hook (moments
// later, once the stream is actually flowing) both need the same backend
// status lookup for the same connect. This is a tiny TTL cache so the
// second call is free, NOT a substitute for the periodic re-poll in
// fanoutManager.js — entries expire fast on purpose (config.statusCacheTtlMs).

const { fetchRelayStatus } = require('./backendClient');

function createStatusCache(config) {
  const cache = new Map(); // username -> { expiresAt, promise }

  async function getStatus(username) {
    const now = Date.now();
    const hit = cache.get(username);
    if (hit && hit.expiresAt > now) {
      return hit.promise;
    }
    const promise = fetchRelayStatus(username, config);
    cache.set(username, { expiresAt: now + config.statusCacheTtlMs, promise });
    // Don't cache a rejected lookup — a transient backend hiccup shouldn't
    // poison the cache for the full TTL.
    promise.catch(() => cache.delete(username));
    return promise;
  }

  function invalidate(username) {
    cache.delete(username);
  }

  return { getStatus, invalidate };
}

module.exports = { createStatusCache };
