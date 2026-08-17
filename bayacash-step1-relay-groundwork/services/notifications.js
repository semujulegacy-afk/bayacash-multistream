// services/notifications.js
//
// In-app notification center — see schema_notifications_migration.sql. This
// is the durable, in-app fallback that ties together the same events that
// already fire an email (services/notifier.js), a push notification
// (services/pushNotifications.js), and/or an outbound creator webhook
// (services/creatorWebhooks.js): tip received, payout failed, dispute
// opened, KYC decision. Call notify() alongside those, not instead of them
// — this is one more channel, not a replacement.
//
// Deliberately never throws: a failed in-app notification write must never
// mask or block the money-moving/alerting code path that triggered it,
// same convention as services/auditLog.js.

const db = require('./db');

/**
 * @param {string} creatorUsername
 * @param {object} params
 * @param {string} params.type   - e.g. 'tip.received', 'payout.failed', 'dispute.opened', 'kyc.decision'
 * @param {string} params.title - short, human-readable headline shown in the feed
 * @param {string} [params.body]
 * @param {object} [params.data] - structured payload for deep-linking (txId, disputeId, amount, ...)
 */
async function notify(creatorUsername, { type, title, body, data }) {
  try {
    return await db.createNotification(creatorUsername, { type, title, body, data });
  } catch (err) {
    console.error(`[notifications] Failed to record in-app notification for @${creatorUsername} (${type}):`, err.message);
    return null;
  }
}

// Fan-side counterpart, keyed by fan id (callers here already have it —
// see services/fanFollows.js) rather than resolving a username. Same
// never-throws convention as notify() above: a failed in-app write must
// never mask or block whatever triggered it.
async function notifyFan(fanId, { type, title, body, data }) {
  try {
    return await db.createFanNotification(fanId, { type, title, body, data });
  } catch (err) {
    console.error(`[notifications] Failed to record in-app notification for fan ${fanId} (${type}):`, err.message);
    return null;
  }
}

module.exports = { notify, notifyFan };
