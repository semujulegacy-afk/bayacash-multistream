// services/messageBus.js
//
// Pub/sub for live creator/fan messaging, delivered to the dashboard and
// fan inbox over Server-Sent Events (SSE) — same shape and same reasoning
// as services/alertBus.js (OBS tip alerts), reused here rather than
// generalizing the two together because the subscriber key spaces are
// genuinely different (a creator username vs. a fan id) and keeping them
// as separate small modules is easier to reason about than one module
// juggling two identity types.
//
// FLOW:
//   routes/messages.js  GET /events, GET /fan/events  → dashboard / fan
//                        inbox subscribes (see services/sseTickets.js for
//                        how the connection authenticates — EventSource
//                        can't send an Authorization header)
//   services/messaging.js  sendMessage()               → publishToCreator()
//                                                          / publishToFan()
//                                                          after the DB
//                                                          insert commits
//   routes/messages.js   read / block / unblock routes → same publish
//                        calls, so a second open tab/device for the same
//                        user stays in sync without polling
//
// SCALING ACROSS INSTANCES — via services/redisPubSub.js, same mechanism
// and same reasoning as services/alertBus.js: each SSE connection still
// lives in the local map below (a connection object can't cross
// processes), but when REDIS_URL is set, publishToCreator()/publishToFan()
// broadcast over a Redis channel instead of writing to the local map
// directly, and every instance — including the one that published —
// delivers to whichever local connections match once the message
// round-trips back through its own subscription. That's what closes the
// original gap: a creator's dashboard connected to instance A now
// receives a fan's reply even when it was handled on instance B.
//
// Without REDIS_URL, publishing falls straight to local delivery, same as
// this file always worked.

const { getPublisher, getSubscriber } = require('./redisPubSub');

const CREATOR_CHANNEL_PREFIX = 'messagebus:creator:';
const FAN_CHANNEL_PREFIX = 'messagebus:fan:';

// Two independent subscriber maps rather than one map with prefixed keys —
// keeps subscriberCount()/closeAllConnections() simple and makes it
// impossible to accidentally cross-deliver a creator event to a fan
// subscriber (or vice versa) through a key collision. Keys are coerced to
// strings (String(key)) everywhere below — fan ids come through as
// whatever type the caller has on hand (a DB row's numeric id in one
// place, a JWT claim or Redis-parsed channel suffix, always a string, in
// another) and a subscribe/publish pair that disagrees on key type would
// silently miss every delivery via a failed Map lookup.
const creatorSubscribers = new Map(); // username -> Set<res>
const fanSubscribers = new Map();     // fanId (string) -> Set<res>

function subscribeMap(map, key, res) {
  const k = String(key);
  if (!map.has(k)) map.set(k, new Set());
  map.get(k).add(res);
  return function unsubscribe() {
    const set = map.get(k);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) map.delete(k);
  };
}

function deliverLocalToMap(map, key, payload) {
  const set = map.get(String(key));
  if (!set || set.size === 0) return; // nobody's dashboard/inbox open on this instance
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try {
      res.write(data);
    } catch (err) {
      // Dead connection — req.on('close') in the route cleans it up via
      // unsubscribe(); nothing further to do here, same as alertBus.js.
    }
  }
}

/**
 * Publishes to Redis if configured, falling back to local-only delivery
 * otherwise. Shared by publishToCreator()/publishToFan() below — same
 * "never throws, never awaited" contract as alertBus.publish(), since a
 * live-push failure must never affect the message already saved to the DB.
 */
function publishToMap(map, channelPrefix, key, payload) {
  const redisPub = getPublisher();
  if (!redisPub) {
    deliverLocalToMap(map, key, payload); // single-instance / no Redis configured
    return;
  }
  redisPub.publish(`${channelPrefix}${key}`, JSON.stringify(payload)).catch((err) => {
    console.error('[messageBus] Redis publish failed, delivering to this instance only:', err.message);
    deliverLocalToMap(map, key, payload);
  });
}

// One-time setup: if Redis is configured, listen for both channel
// families on a single subscriber connection and route each message to
// whichever local map it belongs to. Same "delivery only happens via this
// listener when Redis is configured" reasoning as alertBus.js, to avoid
// double-delivering on the instance that originated the publish.
const redisSub = getSubscriber();
if (redisSub) {
  redisSub.psubscribe('messagebus:*').catch((err) => {
    console.error('[messageBus] failed to subscribe to Redis channel:', err.message);
  });
  redisSub.on('pmessage', (_pattern, channel, message) => {
    let payload;
    try {
      payload = JSON.parse(message);
    } catch {
      return; // malformed message — drop it rather than crash a shared listener
    }
    if (channel.startsWith(CREATOR_CHANNEL_PREFIX)) {
      deliverLocalToMap(creatorSubscribers, channel.slice(CREATOR_CHANNEL_PREFIX.length), payload);
    } else if (channel.startsWith(FAN_CHANNEL_PREFIX)) {
      deliverLocalToMap(fanSubscribers, channel.slice(FAN_CHANNEL_PREFIX.length), payload);
    }
  });
}

/** Subscribes an SSE response to a creator's live message events. */
function subscribeCreator(username, res) {
  return subscribeMap(creatorSubscribers, username, res);
}

/** Subscribes an SSE response to a fan's live message events. */
function subscribeFan(fanId, res) {
  return subscribeMap(fanSubscribers, fanId, res);
}

/**
 * Pushes an event to every open dashboard connection for this creator, on
 * any instance. Never throws — a live-push failure must never affect the
 * message that was already saved to the DB, same convention as
 * alertBus.publish().
 * @param {string} username
 * @param {object} payload - e.g. { type: 'message', conversationId, message, unreadCount }
 */
function publishToCreator(username, payload) {
  publishToMap(creatorSubscribers, CREATOR_CHANNEL_PREFIX, username, payload);
}

/** Fan-side mirror of publishToCreator(). */
function publishToFan(fanId, payload) {
  publishToMap(fanSubscribers, FAN_CHANNEL_PREFIX, fanId, payload);
}

function creatorSubscriberCount(username) {
  return creatorSubscribers.get(String(username))?.size || 0;
}

function fanSubscriberCount(fanId) {
  return fanSubscribers.get(String(fanId))?.size || 0;
}

/**
 * Ends every open SSE connection (both sides) and clears both maps.
 * Called once from server.js's graceful shutdown handler — same reasoning
 * as alertBus.closeAllConnections(): an SSE connection never ends on its
 * own, so without this a deploy would sit out the full forced-exit timeout
 * waiting for every open dashboard/inbox tab to naturally disconnect.
 * EventSource reconnects automatically, landing on the new instance,
 * which is already up and passing health checks before this one gets
 * SIGTERM (see DEPLOY_SAFETY.md).
 */
function closeAllConnections() {
  let count = 0;
  for (const map of [creatorSubscribers, fanSubscribers]) {
    for (const [, set] of map) {
      for (const res of set) {
        try {
          res.end();
          count++;
        } catch { /* already gone */ }
      }
    }
    map.clear();
  }
  return count;
}

module.exports = {
  subscribeCreator,
  subscribeFan,
  publishToCreator,
  publishToFan,
  creatorSubscriberCount,
  fanSubscriberCount,
  closeAllConnections,
};
