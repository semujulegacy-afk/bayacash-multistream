// services/redisPubSub.js
//
// Shared Redis pub/sub connections used by services/alertBus.js and
// services/messageBus.js so live SSE delivery (OBS tip alerts, creator
// dashboard / fan inbox messaging) works across more than one BayaCash
// instance. Deliberately separate from the client in services/redisClient.js
// rather than reusing it, for two reasons:
//
//   1. Redis puts a connection into a special mode the moment SUBSCRIBE
//      or PSUBSCRIBE is called on it — that connection can no longer run
//      ordinary commands (GET/SET/PUBLISH). Publishing and subscribing
//      each need their own connection.
//   2. redisClient.js is deliberately fail-fast (maxRetriesPerRequest: 1,
//      no offline queue) because it sits in front of every checkout/payout
//      request and a slow Redis must never make those hang. A pub/sub
//      connection is the opposite: it's long-lived, expected to reconnect
//      on its own after a blip, and a missed live push is a UX gap (a
//      creator's OBS overlay or inbox tab doesn't update instantly) —
//      never a reason to fail or delay a real HTTP request.
//
// REDIS_URL is OPTIONAL, same convention as redisClient.js: when unset,
// getPublisher()/getSubscriber() both return null and every caller falls
// back to local-only, single-process delivery — correct and sufficient as
// long as BayaCash runs on exactly one server instance. The moment a
// second instance is added, that's the point this module exists for: a
// tip credited or a message sent on instance B needs to reach a
// connection that happens to be open on instance A.

const Redis = require('ioredis');

let publisherClient = null;
let subscriberClient = null;
let warned = false;

function warnOnce() {
  if (warned) return;
  warned = true;
  console.warn(
    '[redis-pubsub] REDIS_URL not set — live SSE push (tip alerts, ' +
    'messaging) only reaches connections on the same process that ' +
    'published them. Fine on a single instance; set REDIS_URL before ' +
    'running more than one, or a fan/creator connected to a different ' +
    'instance than the one handling their event will miss the live push ' +
    '(the underlying data — the tip, the message — is never lost, only ' +
    'the instant on-screen update).'
  );
}

function makeClient() {
  const client = new Redis(process.env.REDIS_URL, {
    // Unlike redisClient.js's fail-fast rate limiter connection, this one
    // should keep trying: a dropped subscribe just means missed live
    // pushes until it reconnects, never a hung request.
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    // ioredis reconnects automatically by default; explicit for clarity.
    retryStrategy(times) {
      return Math.min(times * 500, 5000);
    },
  });
  client.on('error', (err) => {
    // Required listener or ioredis crashes the process on connection
    // failure — also gives ops a signal in logs the moment this
    // connection drops.
    console.error('[redis-pubsub] connection error:', err.message);
  });
  return client;
}

/** Returns the shared publisher connection, or null if REDIS_URL isn't set. */
function getPublisher() {
  if (!process.env.REDIS_URL) { warnOnce(); return null; }
  if (!publisherClient) publisherClient = makeClient();
  return publisherClient;
}

/**
 * Returns the shared subscriber connection, or null if REDIS_URL isn't
 * set. Once any caller PSUBSCRIBEs on this connection, it can only be
 * used for further (P)SUBSCRIBE calls and receiving messages — this is a
 * Redis protocol restriction, not something this module enforces.
 */
function getSubscriber() {
  if (!process.env.REDIS_URL) { warnOnce(); return null; }
  if (!subscriberClient) subscriberClient = makeClient();
  return subscriberClient;
}

module.exports = { getPublisher, getSubscriber };
