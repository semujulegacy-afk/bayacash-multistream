// services/alertBus.js
//
// Pub/sub for live on-stream tip alerts, delivered to OBS browser sources
// over Server-Sent Events (SSE). SSE is one-directional (server →
// browser), which is exactly what a "tip just landed, show a popup" push
// needs, and OBS's Chromium-based browser source supports the plain
// EventSource() API natively.
//
// FLOW:
//   routes/overlay.js   GET /tip/:username/events  → OBS widget subscribes
//   routes/webhooks.js  after a tip is credited     → publish(username, {...})
//
// SCALING ACROSS INSTANCES — via services/redisPubSub.js:
// Each SSE connection still lives in this process's memory (subscribers
// map below) — a connection object can't be handed to another process.
// What crosses instances is the *publish*: when REDIS_URL is set,
// publish() broadcasts over a Redis channel instead of writing to the
// local map directly, and every instance (including the one that
// published) delivers to whichever local SSE connections match once the
// message round-trips back through its own subscription. That's what
// closes the original gap: a creator's OBS overlay connected to instance A
// now receives an alert even when the webhook that credited their tip
// landed on instance B.
//
// Without REDIS_URL, publish() falls straight to local delivery, same as
// this file always worked — correct and sufficient on a single instance.

const { getPublisher, getSubscriber } = require('./redisPubSub');

const CHANNEL_PREFIX = 'alertbus:';

const subscribers = new Map(); // username -> Set<res>

/** Writes payload to every locally-open SSE connection for this username. */
function deliverLocal(username, payload) {
  const set = subscribers.get(username);
  if (!set || set.size === 0) return; // no overlay open on this instance — nothing to do

  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try {
      res.write(data);
    } catch (err) {
      // Connection already dead — req.on('close') in the route will clean
      // it up via unsubscribe(); nothing further to do here.
    }
  }
}

// One-time setup: if Redis is configured, listen for alerts published by
// any instance (including this one — publish() below always goes through
// Redis when it's available, rather than writing locally AND publishing,
// which would double-deliver on the publishing instance) and hand them to
// deliverLocal() so whichever connections are open on THIS process get
// them.
const redisSub = getSubscriber();
if (redisSub) {
  redisSub.psubscribe(`${CHANNEL_PREFIX}*`).catch((err) => {
    console.error('[alertBus] failed to subscribe to Redis channel:', err.message);
  });
  redisSub.on('pmessage', (_pattern, channel, message) => {
    const username = channel.slice(CHANNEL_PREFIX.length);
    let payload;
    try {
      payload = JSON.parse(message);
    } catch {
      return; // malformed message — drop it rather than crash a shared listener
    }
    deliverLocal(username, payload);
  });
}

/**
 * Registers an SSE response stream to receive alerts for one creator.
 * @param {string} username
 * @param {import('express').Response} res - already in SSE mode (headers sent)
 * @returns {Function} unsubscribe - call on connection close
 */
function subscribe(username, res) {
  if (!subscribers.has(username)) subscribers.set(username, new Set());
  subscribers.get(username).add(res);

  return function unsubscribe() {
    const set = subscribers.get(username);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) subscribers.delete(username);
  };
}

/**
 * Pushes an alert to every OBS overlay currently open for this creator,
 * on any instance. Safe to call even if nobody is connected — the alert
 * is just dropped, same as a notification with no listener. Never
 * throws, and never awaits the Redis round-trip: a live-alert failure or
 * delay must never affect the tip-credit flow that calls this, since
 * that flow is already handling real money by the time it gets here.
 *
 * @param {string} username
 * @param {object} payload - e.g. { amount, currency, txId }
 */
function publish(username, payload) {
  const redisPub = getPublisher();
  if (!redisPub) {
    deliverLocal(username, payload); // single-instance / no Redis configured
    return;
  }
  redisPub.publish(`${CHANNEL_PREFIX}${username}`, JSON.stringify(payload)).catch((err) => {
    // Redis publish failed (e.g. connection down) — fail open by still
    // delivering to whatever's connected on this instance, rather than
    // silently dropping the alert everywhere.
    console.error('[alertBus] Redis publish failed, delivering to this instance only:', err.message);
    deliverLocal(username, payload);
  });
}

function subscriberCount(username) {
  return subscribers.get(username)?.size || 0;
}

/**
 * Ends every currently-open SSE connection across every creator, and
 * clears the subscriber map. Called once from server.js's graceful
 * shutdown handler.
 *
 * WHY THIS EXISTS: an SSE connection never ends on its own — the browser
 * holds it open indefinitely, which is the whole point of a live overlay.
 * That means Node's server.close() (which waits for every open connection
 * to finish before its callback fires) would never see a natural close for
 * any OBS overlay that's currently on-screen, and every deploy would sit
 * out the full forced-exit timeout in server.js before the old instance
 * actually goes down. Proactively ending the response here makes
 * server.close() resolve as soon as ordinary short-lived requests finish,
 * so a deploy exits promptly instead of always taking the maximum time.
 *
 * This is safe for viewers: EventSource reconnects automatically on any
 * connection drop (see the client-side comment in routes/overlay.js), and
 * the new instance is already up and passing health checks before the
 * platform sends SIGTERM to this one (see server.js's shutdown comment) —
 * so the reconnect lands on a server that's ready to serve it immediately.
 * The gap is at most the time it takes Chromium's EventSource to notice
 * the drop and retry, typically well under a second.
 */
function closeAllConnections() {
  let count = 0;
  for (const [, set] of subscribers) {
    for (const res of set) {
      try {
        res.end();
        count++;
      } catch { /* already gone */ }
    }
  }
  subscribers.clear();
  return count;
}

module.exports = { subscribe, publish, subscriberCount, closeAllConnections };
