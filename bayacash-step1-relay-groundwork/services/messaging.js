// services/messaging.js
//
// Business logic for creator/fan direct messaging, sitting on top of the
// plain DB access in services/db.js — see schema_messaging_migration.sql
// for the tables and the design rationale (either side can open a thread,
// gated on the fan having tipped that creator at least once).
//
// Notification fan-out on a new message follows the same layered pattern
// already used for tip.received in routes/webhooks.js: an email alert
// (best-effort, never blocks), a push notification for the creator side
// (best-effort), and — for the creator — the in-app notification center.
// Fans don't have an in-app notification center (only creators do; see
// services/notifications.js), so a fan's only alert channel here is email.

const db = require('./db');
const notifier = require('./notifier');
const push = require('./pushNotifications');
const notifications = require('./notifications');
const messageBus = require('./messageBus');

const MAX_DISPLAY_LABEL_LEN = 40;

// ── Image attachments ───────────────────────────────────────────────────
// Same reasoning as the idImageBase64 cap in routes/payouts.js: a client-
// side cap well under the body-parser limit for this route (see server.js
// — /api/messages gets an override sized for one image) so a legitimate
// upload never gets a raw 413 instead of a friendly validation message.
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5MB raw (pre-base64-inflation)
const ALLOWED_ATTACHMENT_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * Validates and decodes a data-URL or bare base64 image string into a
 * { data: Buffer, mime, size } attachment, or throws a typed error the
 * route layer maps to a 400. Returns null for a falsy input (attachment
 * is optional on every send).
 */
function decodeAttachment(rawBase64) {
  if (!rawBase64) return null;
  if (typeof rawBase64 !== 'string') {
    const err = new Error('Attachment must be a base64-encoded image string.');
    err.status = 400;
    throw err;
  }

  const dataUriMatch = rawBase64.match(/^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  const mime = dataUriMatch ? dataUriMatch[1].toLowerCase() : null;
  const payload = dataUriMatch ? dataUriMatch[2] : rawBase64;

  if (!mime || !ALLOWED_ATTACHMENT_MIMES.has(mime)) {
    const err = new Error(
      `Attachment must be a data URL with mime type one of: ${[...ALLOWED_ATTACHMENT_MIMES].join(', ')}.`
    );
    err.status = 400;
    throw err;
  }

  let data;
  try {
    data = Buffer.from(payload, 'base64');
  } catch {
    const err = new Error('Attachment is not valid base64.');
    err.status = 400;
    throw err;
  }

  if (data.length === 0 || data.length > MAX_ATTACHMENT_BYTES) {
    const err = new Error(`Attachment must be between 1 byte and ${MAX_ATTACHMENT_BYTES / (1024 * 1024)}MB.`);
    err.status = 400;
    throw err;
  }

  return { data, mime, size: data.length };
}

function creatorLabel(username) {
  return `@${username}`;
}

function fanLabel(fan) {
  const name = (fan.displayName || '').trim();
  return name ? name.slice(0, MAX_DISPLAY_LABEL_LEN) : 'A supporter';
}

/**
 * Starts (or returns the existing) conversation between a fan and a
 * creator. Throws a typed error the route layer maps to an HTTP status —
 * same convention as e.g. services/creatorWebhooks.js's URL validation.
 * Used by the fan-side POST /api/messages/fan/start.
 *
 * @returns {Promise<object>} the conversation
 */
async function startConversation(fan, creatorUsername) {
  const creator = await db.getCreator(creatorUsername);
  if (!creator) {
    const err = new Error('Creator not found.');
    err.status = 404;
    throw err;
  }

  const eligible = await db.hasFanTippedCreator(fan.id, creator.id);
  if (!eligible) {
    const err = new Error('You can message a creator after tipping them at least once.');
    err.status = 403;
    throw err;
  }

  return db.getOrCreateConversation(creator.id, fan.id);
}

/**
 * The creator-side mirror of startConversation() above — lets a creator
 * open a thread with a fan who has already tipped them, using the exact
 * same hasFanTippedCreator() gate (just checked in the other direction).
 * This is NOT a general "message any fan" tool: a creator can't reach a
 * fan who has never tipped them, so it can't be used as a cold-outreach
 * or marketing-blast channel — only to talk to someone who already
 * chose to support them. Used by the creator-side POST /api/messages/start.
 *
 * @returns {Promise<object>} the conversation
 */
async function startConversationWithFan(creatorUsername, fanId) {
  const creator = await db.getCreator(creatorUsername);
  if (!creator) {
    const err = new Error('Creator not found.');
    err.status = 404;
    throw err;
  }

  const fan = await db.getFanById(fanId);
  if (!fan) {
    const err = new Error('Fan not found.');
    err.status = 404;
    throw err;
  }

  const eligible = await db.hasFanTippedCreator(fan.id, creator.id);
  if (!eligible) {
    const err = new Error('You can only message a fan who has tipped you at least once.');
    err.status = 403;
    throw err;
  }

  return db.getOrCreateConversation(creator.id, fan.id);
}

/**
 * Sends a message into an existing conversation and fires the best-effort
 * notification fan-out. `senderType` is 'creator' or 'fan' — the caller
 * (routes/messages.js) has already verified the sender actually owns this
 * side of the conversation before calling this. `rawAttachment` is an
 * optional base64/data-URL image string (see decodeAttachment above) — a
 * message needs at least a body or an attachment, never neither.
 */
async function sendMessage(conversation, senderType, body, rawAttachment = null) {
  if (senderType === 'fan' && conversation.blockedByCreator) {
    const err = new Error('This creator is not accepting messages from you right now.');
    err.status = 403;
    throw err;
  }
  if (senderType === 'creator' && conversation.blockedByFan) {
    const err = new Error('This fan is not accepting messages from you right now.');
    err.status = 403;
    throw err;
  }

  const attachment = decodeAttachment(rawAttachment);
  if (!body && !attachment) {
    const err = new Error('Message must include text, an attachment, or both.');
    err.status = 400;
    throw err;
  }

  // messages.body is NOT NULL (schema_messaging_migration.sql) — an
  // attachment-only message stores '' rather than altering that
  // constraint; routes/messages.js and any renderer should treat an empty
  // body + hasAttachment as "image, no caption", not a blank message.
  const message = await db.insertMessage(conversation.id, senderType, body || '', attachment);

  // Live push over SSE (services/messageBus.js) — best-effort and never
  // allowed to affect the send itself, same posture as every notification
  // call below. The recipient's post-insert unread count is exactly their
  // pre-insert count + 1 (insertMessage() increments it atomically in the
  // same call), so this needs no extra query to include it in the push.
  try {
    if (senderType === 'fan') {
      messageBus.publishToCreator(conversation.creatorUsername, {
        type: 'message',
        conversationId: conversation.id,
        message,
        unreadCount: (conversation.creatorUnreadCount || 0) + 1,
      });
    } else {
      messageBus.publishToFan(conversation.fanId, {
        type: 'message',
        conversationId: conversation.id,
        message,
      });
    }
  } catch (err) {
    console.error('[messageBus] publish error:', err.message);
  }

  // Best-effort notification fan-out — never allowed to fail the send
  // itself, same convention as every alert call after a tip credit.
  if (senderType === 'fan') {
    const creator = await db.getCreator(conversation.creatorUsername).catch(() => null);
    const label = fanLabel({ displayName: conversation.fanDisplayName });

    if (creator?.email) {
      notifier.sendNewMessageAlertEmail(creator.email, {
        recipientRole: 'creator',
        otherPartyLabel: label,
      }).catch(err => console.error('[notifier] sendNewMessageAlertEmail (creator) error:', err.message));
    }
    push.sendPush(conversation.creatorUsername, {
      title: 'New message',
      body: `${label} sent you a message.`,
      url: '/dashboard/messages',
    }).catch(err => console.error('[push] sendPush error:', err.message));
    notifications.notify(conversation.creatorUsername, {
      type: 'message.received',
      title: 'New message',
      body: `${label} sent you a message.`,
      data: { conversationId: conversation.id },
    });
  } else {
    if (conversation.fanEmail) {
      notifier.sendNewMessageAlertEmail(conversation.fanEmail, {
        recipientRole: 'fan',
        otherPartyLabel: creatorLabel(conversation.creatorUsername),
      }).catch(err => console.error('[notifier] sendNewMessageAlertEmail (fan) error:', err.message));
    }
  }

  return message;
}

/**
 * Auto-opens (or reuses) the creator/fan conversation and drops a
 * platform-generated 'system' message into it, tagged to a specific
 * PHYSICAL order. This is what turns the existing inbox into the
 * delivery-coordination thread for physical orders:
 *
 *   - Called from routes/webhooks.js the moment a PHYSICAL purchase is
 *     created, so the thread exists from the instant the fan pays — no
 *     one has to remember to "start a conversation" first.
 *   - Called again from routes/products.js whenever a creator changes an
 *     order's fulfillment_status (shipped/delivered/cancelled) or attaches
 *     rider/tracking info, so the fan sees updates land in the same place
 *     they'd already be talking to the creator about a landmark or gate
 *     code — not a separate notification they have to go dig up context
 *     for.
 *
 * Unlike sendMessage(), this is never blocked by blocked_by_creator /
 * blocked_by_fan — a block stops the OTHER party from spamming a thread,
 * it was never meant to hide a fan's own order status from them (or vice
 * versa, e.g. a "no response" system note the creator needs to see).
 *
 * hasFanTippedCreator() (the normal gate on getOrCreateConversation being
 * reachable at all) is always already satisfied here without an extra
 * check: a PHYSICAL purchase rides the transactions ledger as an ordinary
 * completed 'tip' row (see schema_digital_product_physical_migration.sql),
 * so by the time an order exists, the fan already qualifies.
 *
 * @param {object} params
 * @param {string} params.creatorUsername
 * @param {string} params.fanId
 * @param {string} params.purchaseId - digital_product_purchases.purchase_id
 * @param {string} params.body - plain-text system message, e.g.
 *   "Order placed for T-Shirt (Blue, L). Use this chat to work out
 *   delivery details with @creator." or "Marked shipped via bodaboda —
 *   rider John Okello, 07XX XXX XXX."
 * @returns {Promise<object|null>} the inserted message, or null if the
 *   creator/fan lookup fails (never throws — an order status change must
 *   never be blocked by a messaging hiccup, same posture every notifier.*
 *   call in routes/webhooks.js already takes toward the money-moving path
 *   it's attached to).
 */
async function postOrderUpdate({ creatorUsername, fanId, purchaseId, body }) {
  try {
    const creator = await db.getCreator(creatorUsername);
    if (!creator) {
      console.error(`[messaging] postOrderUpdate: creator @${creatorUsername} not found — order ${purchaseId} update not posted.`);
      return null;
    }

    const conversation = await db.getOrCreateConversation(creator.id, fanId);
    const message = await db.insertMessage(conversation.id, 'system', body, null, purchaseId);

    // Same live-push + best-effort-alert posture as sendMessage() above —
    // a fan mid-checkout-flow or refreshing their order page should see
    // this land in real time, but a push/email hiccup here can never be
    // allowed to fail the order-status change it's reporting on.
    try {
      messageBus.publishToFan(conversation.fanId, {
        type: 'message',
        conversationId: conversation.id,
        message,
      });
      messageBus.publishToCreator(conversation.creatorUsername, {
        type: 'message',
        conversationId: conversation.id,
        message,
      });
    } catch (err) {
      console.error('[messageBus] publish error (postOrderUpdate):', err.message);
    }

    if (conversation.fanEmail) {
      notifier.sendNewMessageAlertEmail(conversation.fanEmail, {
        recipientRole: 'fan',
        otherPartyLabel: creatorLabel(creatorUsername),
      }).catch(err => console.error('[notifier] sendNewMessageAlertEmail (fan, order update) error:', err.message));
    }

    return message;
  } catch (err) {
    console.error(`[messaging] postOrderUpdate failed for order ${purchaseId}:`, err.message);
    return null;
  }
}

const MAX_REASON_LEN = 500;

/**
 * Files an abuse report against a conversation (optionally pointing at one
 * specific message). Doesn't block/mute anything itself — that's still a
 * separate, deliberate action via block/unblock — this just queues the
 * thread for admin review (see /api/admin/message-reports in routes/admin.js).
 * `reporterType` is 'creator' or 'fan' — whichever side is filing it.
 */
async function reportConversation(conversation, reporterType, reason, messageId = null) {
  const trimmedReason = (reason || '').toString().trim().slice(0, MAX_REASON_LEN);
  if (!trimmedReason) {
    const err = new Error('A reason is required to file a report.');
    err.status = 400;
    throw err;
  }

  if (messageId) {
    const messages = await db.listMessages(conversation.id, { limit: 500 });
    const belongs = messages.some(m => m.id === messageId);
    if (!belongs) {
      const err = new Error('That message is not part of this conversation.');
      err.status = 404;
      throw err;
    }
  }

  return db.insertMessageReport(conversation.id, reporterType, trimmedReason, messageId);
}

module.exports = { startConversation, startConversationWithFan, sendMessage, postOrderUpdate, reportConversation };
