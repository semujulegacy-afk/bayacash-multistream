// services/pushNotifications.js
//
// Standard Web Push (VAPID) — lets a creator get a native OS notification
// ("You got a $5 tip!") even when Bayacash isn't open in a tab, via a
// service worker registered on the frontend. See
// schema_push_subscriptions_migration.sql for the subscription table and
// routes/push.js for the subscribe/unsubscribe endpoints.
//
// FAILS OPEN, same pattern as services/errorMonitor.js (no-op without
// SENTRY_DSN) and services/redisClient.js (local-only without REDIS_URL):
// if PUSH_VAPID_PUBLIC_KEY/PUSH_VAPID_PRIVATE_KEY aren't set, every send
// call below silently no-ops instead of throwing — push notifications are
// a nice-to-have layered on top of the email/in-app alerts that already
// exist (services/notifier.js, services/alertBus.js), never a dependency
// those other paths should be able to break.

const webpush = require('web-push');
const db = require('./db');

const VAPID_PUBLIC_KEY  = process.env.PUSH_VAPID_PUBLIC_KEY  || null;
const VAPID_PRIVATE_KEY = process.env.PUSH_VAPID_PRIVATE_KEY || null;
const VAPID_SUBJECT      = process.env.PUSH_VAPID_SUBJECT || 'mailto:ops@bayacash.example';

const enabled = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

if (enabled) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn('[push] PUSH_VAPID_PUBLIC_KEY/PUSH_VAPID_PRIVATE_KEY not set — push notifications disabled (no-op).');
}

function getVapidPublicKey() {
  return VAPID_PUBLIC_KEY;
}

async function subscribe(username, subscription) {
  if (!subscription || !subscription.endpoint || !subscription.keys) {
    throw new Error('Invalid push subscription object.');
  }
  return db.addPushSubscription(username, {
    endpoint: subscription.endpoint,
    p256dh:   subscription.keys.p256dh,
    auth:     subscription.keys.auth,
  });
}

async function unsubscribe(endpoint) {
  return db.removePushSubscription(endpoint);
}

// Sends `payload` (a plain object — title/body/url is the convention the
// frontend service worker expects) to every device a creator has
// subscribed on. A dead/expired subscription (410 Gone, or 404) is removed
// automatically rather than retried — unlike a webhook endpoint, there's
// no "temporarily down" case for a browser push subscription; those status
// codes mean it's permanently gone.
async function sendPush(username, payload) {
  if (!enabled) return { sent: 0, reason: 'push_not_configured' };

  const subs = await db.listPushSubscriptionsForCreator(username);
  if (subs.length === 0) return { sent: 0, reason: 'no_subscriptions' };

  let sent = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload)
      );
      sent += 1;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await db.removePushSubscription(sub.endpoint).catch(() => {});
      } else {
        console.warn(`[push] Delivery failed for @${username} (${err.statusCode || 'no status'}):`, err.message);
      }
    }
  }));

  return { sent, total: subs.length };
}

// ── Fan push (services/fanFollows.js) ───────────────────────────────────────
// Direct mirror of subscribe/unsubscribe/sendPush above, against
// fan_push_subscriptions/fan id instead of push_subscriptions/creator
// username — see schema_fan_push_subscriptions_migration.sql. Kept as
// separate functions rather than parameterizing the ones above by "owner
// type," same reasoning as that migration's header comment: fan and
// creator identities stay out of shared code paths throughout this file.

async function subscribeFan(fanId, subscription) {
  if (!subscription || !subscription.endpoint || !subscription.keys) {
    throw new Error('Invalid push subscription object.');
  }
  return db.addFanPushSubscription(fanId, {
    endpoint: subscription.endpoint,
    p256dh:   subscription.keys.p256dh,
    auth:     subscription.keys.auth,
  });
}

async function unsubscribeFan(endpoint) {
  return db.removeFanPushSubscription(endpoint);
}

async function sendPushToFan(fanId, payload) {
  if (!enabled) return { sent: 0, reason: 'push_not_configured' };

  const subs = await db.listPushSubscriptionsForFan(fanId);
  if (subs.length === 0) return { sent: 0, reason: 'no_subscriptions' };

  let sent = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload)
      );
      sent += 1;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await db.removeFanPushSubscription(sub.endpoint).catch(() => {});
      } else {
        console.warn(`[push] Delivery failed for fan ${fanId} (${err.statusCode || 'no status'}):`, err.message);
      }
    }
  }));

  return { sent, total: subs.length };
}

module.exports = {
  enabled,
  getVapidPublicKey,
  subscribe,
  unsubscribe,
  sendPush,
  subscribeFan,
  unsubscribeFan,
  sendPushToFan,
};
