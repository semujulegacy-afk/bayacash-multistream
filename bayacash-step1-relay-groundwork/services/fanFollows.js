// services/fanFollows.js
//
// The notification fan-out for schema_fan_follows_migration.sql. A fan
// following a creator (routes/fans.js POST /me/follow/:username) is inert
// on its own — this module is what turns "creator X went live" / "creator
// X hit their tip goal" into an actual notification for every fan who
// opted in, via two channels:
//
//   1. In-app (services/notifications.js notifyFan → fan_notifications) —
//      always written, durable, shows up in the fan app's notification bell.
//   2. Web Push (services/pushNotifications.js sendPushToFan) — best-effort,
//      silently no-ops per-fan if that fan never subscribed or push isn't
//      configured (PUSH_VAPID_* unset), same fail-open convention as the
//      creator-side push in services/pushNotifications.js.
//
// Deliberately never throws — called from the hot path of a Twitch/YouTube
// live-status flip and a tip-goal webhook credit (routes/livestream.js,
// services/livestream.js, routes/webhooks.js). A fan-out failure here must
// never roll back or block the event that triggered it, same convention as
// services/notifications.js's own notify().
//
// Fan-out is intentionally sequential-safe but unbounded in this pass — a
// creator with an unusually large follower list will fire one query +
// notification write per follower. Fine at today's scale; if that ever
// becomes a real bottleneck, batch the fan_notifications INSERT and queue
// the push sends the same way services/webhookDeliveryQueue.js queues
// outbound creator webhooks instead of sending them inline.

const db = require('./db');
const { notifyFan } = require('./notifications');
const push = require('./pushNotifications');

async function fanOut(creatorUsername, { type, title, body, data }) {
  let fanIds = [];
  try {
    fanIds = await db.listFollowerFanIdsForCreator(creatorUsername);
  } catch (err) {
    console.error(`[fanFollows] Failed to look up followers for @${creatorUsername}:`, err.message);
    return { notified: 0 };
  }

  if (fanIds.length === 0) return { notified: 0 };

  await Promise.all(fanIds.map(async (fanId) => {
    await notifyFan(fanId, { type, title, body, data }); // never throws, see services/notifications.js

    try {
      await push.sendPushToFan(fanId, { title, body, url: data && data.url });
    } catch (err) {
      // sendPushToFan already fails open per-subscription; this catch is
      // just a backstop in case something upstream of that throws.
      console.error(`[fanFollows] Push send failed for fan ${fanId} (${type}):`, err.message);
    }
  }));

  return { notified: fanIds.length };
}

// Called from routes/livestream.js (Twitch EventSub) and
// services/livestream.js (YouTube poller) whenever a creator's live status
// flips to true — deliberately NOT called on "went offline," same as the
// existing alertBus 'stream_status' event only being interesting to fans
// as a "come watch now" moment, not an ongoing status log.
async function notifyFollowersOfLiveStream(creatorUsername, { platform } = {}) {
  return fanOut(creatorUsername, {
    type:  'creator.live',
    title: `@${creatorUsername} is live!`,
    body:  platform ? `Streaming now on ${platform}.` : 'Streaming now.',
    data:  { creatorUsername, platform, url: `/tip/${creatorUsername}` },
  });
}

// Called from routes/webhooks.js right after a tip goal flips to
// 'completed' — same trigger point as the existing goal.completed outbound
// creator webhook (services/creatorWebhooks.js).
async function notifyFollowersOfGoalReached(creatorUsername, { goalId, label, targetAmount, currency } = {}) {
  return fanOut(creatorUsername, {
    type:  'creator.goal_reached',
    title: `@${creatorUsername} hit their goal!`,
    body:  label ? `"${label}" — ${targetAmount} ${currency} reached.` : `${targetAmount} ${currency} goal reached.`,
    data:  { creatorUsername, goalId, url: `/tip/${creatorUsername}` },
  });
}

module.exports = { notifyFollowersOfLiveStream, notifyFollowersOfGoalReached };
