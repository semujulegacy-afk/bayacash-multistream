// routes/messages.js
//
// Creator/fan direct messaging. See schema_messaging_migration.sql for the
// original tables and the tip-gated, either-side-can-open design rationale,
// schema_messaging_v2_migration.sql for fan-side blocking/attachments/
// reports added on top, and services/messaging.js for the gating +
// validation + notification logic.
//
// Two independent surfaces sharing one router, each behind its own auth:
//   /api/messages/*      — creator side (middleware/auth.js, req.user)
//   /api/messages/fan/*  — fan side     (middleware/fanAuth.js, req.fan)
// Every handler re-checks that the authenticated actor actually owns their
// side of the conversation before reading/writing it — a conversation id
// alone is not authorization, same principle as every other
// creator-scoped/fan-scoped resource in this codebase (e.g. payout OTP,
// team member routes). That check now also covers attachment downloads
// and reports, not just the original read/send/block routes.
//
// A message may carry an optional image attachment (attachmentBase64, a
// data URL — decoded/validated in services/messaging.js) and/or text; at
// least one of the two is required. Attachment bytes are never inlined
// into a conversation/message listing — fetch them one at a time via the
// .../messages/:messageId/attachment routes below.
//
// Blocking is now symmetric: a creator can block a fan (blocked_by_creator,
// original) and a fan can block a creator (blocked_by_fan, new) — each one
// stops further sends from the OTHER side in that thread only, never
// touching message history. Either side can also file an abuse report
// (optionally against one specific message) for admin review — see the
// /api/admin/message-reports queue in routes/admin.js.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const messaging = require('../services/messaging');
const messageBus = require('../services/messageBus');
const sseTickets = require('../services/sseTickets');
const verifyToken = require('../middleware/auth');
const fanAuth = require('../middleware/fanAuth');
const { sanitizeString } = require('../middleware/validate');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const MAX_MESSAGE_LEN = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateConversationId(req, res, next) {
  if (!UUID_RE.test(req.params.id || '')) {
    return res.status(400).json({ success: false, message: 'Invalid conversation id.' });
  }
  next();
}

function sanitizeBody(rawBody) {
  return sanitizeString(rawBody, MAX_MESSAGE_LEN);
}

const MAX_REPORT_REASON_LEN = 500;

function sanitizeReason(rawReason) {
  return sanitizeString(rawReason, MAX_REPORT_REASON_LEN);
}

// Streams an already-loaded attachment ({ data, mime }) as the response —
// shared by all four attachment-download handlers below so the
// Content-Type/Cache-Control/body-send logic lives in exactly one place.
function sendAttachment(res, attachment) {
  res.set({
    'Content-Type': attachment.mime,
    // Private: this is one participant's own chat image, not a public
    // asset — never cached by a shared/CDN cache the way routes/assets.js's
    // generated PNGs are.
    'Cache-Control': 'private, max-age=86400',
  });
  return res.send(attachment.data);
}

// ═══════════════════════════════════════════════════════════════════════════
// Creator side
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/messages/unread-count — cheap poll target for a dashboard badge.
// Kept even now that live push exists below: it's the fallback a dashboard
// reads once on page load (before any SSE connection is open) and the
// safety net a frontend can still poll on a slow interval in case a push
// was ever missed — see the multi-instance caveat in services/messageBus.js.
router.get('/unread-count', verifyToken, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const count = await db.countUnreadMessagesForCreator(creator.id);
  return res.status(200).json({ success: true, count });
}));

// POST /api/messages/events/ticket — mints a one-time, 30s ticket
// (services/sseTickets.js) that the dashboard immediately hands to the
// EventSource URL below. Needed because native EventSource can't send an
// Authorization header, and putting the actual JWT in a URL's query
// string would leave it sitting in access logs — see sseTickets.js's
// header comment for the full reasoning.
router.post('/events/ticket', verifyToken, asyncHandler(async (req, res) => {
  const ticket = sseTickets.issueTicket('creator', req.user.username);
  return res.status(200).json({ success: true, ticket });
}));

// GET /api/messages/events?ticket=... — live message push for the creator
// dashboard. Opened once per dashboard session; services/messaging.js's
// sendMessage() publishes here the moment a fan replies, so an open
// dashboard sees a new message and updated unread count without polling.
router.get('/events', asyncHandler(async (req, res) => {
  const username = sseTickets.consumeTicket('creator', req.query.ticket);
  if (!username) {
    return res.status(401).json({ success: false, message: 'Invalid or expired ticket.' });
  }

  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection:      'keep-alive',
    // Disable response buffering on nginx/other reverse proxies so
    // messages arrive immediately instead of sitting in a proxy buffer —
    // same as routes/overlay.js's SSE endpoint.
    'X-Accel-Buffering': 'no',
  });
  res.write('\n');

  const unsubscribe = messageBus.subscribeCreator(username, res);

  // Heartbeat every 20s — keeps the connection alive through proxies/load
  // balancers that close idle connections, without triggering the
  // frontend's onmessage handler (SSE comment lines start with ':').
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* connection already gone */ }
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}));

// POST /api/messages/start { fanId } — creator opens (or reopens) a
// thread with a fan. Gated by services/messaging.js#startConversationWithFan
// on the fan having tipped this creator at least once — a creator can't
// reach an arbitrary fan who's never supported them.
router.post('/start', verifyToken, asyncHandler(async (req, res) => {
  const fanId = sanitizeString(req.body.fanId, 64);
  if (!fanId) {
    return res.status(400).json({ success: false, message: 'fanId is required.' });
  }
  try {
    const conversation = await messaging.startConversationWithFan(req.user.username, fanId);
    return res.status(200).json({ success: true, conversation });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// GET /api/messages/conversations
router.get('/conversations', verifyToken, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const conversations = await db.listConversationsForCreator(creator.id, { limit });
  return res.status(200).json({ success: true, conversations });
}));

// GET /api/messages/conversations/:id — thread + messages
router.get('/conversations/:id', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const messages = await db.listMessages(conversation.id, { limit });
  return res.status(200).json({ success: true, conversation, messages });
}));

// POST /api/messages/conversations/:id — creator replies
// Body: { body?, attachmentBase64? } — at least one is required; the cheap
// "both blank" case 400s here before ever calling sendMessage(), and
// sendMessage() re-validates (it also has to decode/size-check whatever
// attachment did come in, so it can't skip the check even though this
// route already ran it once — same defense-in-depth as elsewhere).
router.post('/conversations/:id', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const body = sanitizeBody(req.body.body);
  if (!body && !req.body.attachmentBase64) {
    return res.status(400).json({ success: false, message: 'Message body or attachment is required.' });
  }
  try {
    const message = await messaging.sendMessage(conversation, 'creator', body, req.body.attachmentBase64);
    return res.status(201).json({ success: true, message });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// GET /api/messages/conversations/:id/messages/:messageId/attachment
router.get('/conversations/:id/messages/:messageId/attachment', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const attachment = await db.getMessageAttachment(req.params.messageId);
  if (!attachment || attachment.conversationId !== conversation.id) {
    return res.status(404).json({ success: false, message: 'Attachment not found.' });
  }
  return sendAttachment(res, attachment);
}));

// POST /api/messages/conversations/:id/report — creator flags a thread
// (optionally one message within it) for admin review.
// Body: { reason, messageId? }
router.post('/conversations/:id/report', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const reason = sanitizeReason(req.body.reason);
  const messageId = req.body.messageId && UUID_RE.test(req.body.messageId) ? req.body.messageId : null;
  try {
    const report = await messaging.reportConversation(conversation, 'creator', reason, messageId);
    return res.status(201).json({ success: true, report });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// POST /api/messages/conversations/:id/read
router.post('/conversations/:id/read', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  await db.markConversationRead(conversation.id, 'creator');
  return res.status(200).json({ success: true });
}));

// POST /api/messages/conversations/:id/block — stop this fan from sending
// further messages in this thread (their past messages stay visible).
router.post('/conversations/:id/block', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const updated = await db.setConversationBlocked(conversation.id, true);
  // Best-effort live push so an open fan inbox immediately disables its
  // send box, rather than only finding out on the next failed send/poll.
  // Not wrapping read-receipt syncing the same way — read state carries no
  // "can I still send" consequence for the other party, so it isn't worth
  // the extra event type; unread badges resolve on next poll/reload.
  try {
    messageBus.publishToFan(conversation.fanId, { type: 'blocked', conversationId: conversation.id, blockedByCreator: true });
  } catch (err) {
    console.error('[messageBus] publish error:', err.message);
  }
  return res.status(200).json({ success: true, conversation: updated });
}));

// POST /api/messages/conversations/:id/unblock
router.post('/conversations/:id/unblock', verifyToken, validateConversationId, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.creatorId !== creator.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const updated = await db.setConversationBlocked(conversation.id, false);
  try {
    messageBus.publishToFan(conversation.fanId, { type: 'blocked', conversationId: conversation.id, blockedByCreator: false });
  } catch (err) {
    console.error('[messageBus] publish error:', err.message);
  }
  return res.status(200).json({ success: true, conversation: updated });
}));

// ═══════════════════════════════════════════════════════════════════════════
// Fan side
// ═══════════════════════════════════════════════════════════════════════════

// POST /api/messages/fan/events/ticket — fan-side mirror of the creator
// ticket route above. See services/sseTickets.js for why a ticket exists
// at all rather than putting the fan's JWT directly in the EventSource URL.
router.post('/fan/events/ticket', fanAuth, asyncHandler(async (req, res) => {
  const ticket = sseTickets.issueTicket('fan', req.fan.id);
  return res.status(200).json({ success: true, ticket });
}));

// GET /api/messages/fan/events?ticket=... — live message push for the fan
// inbox. Fan side has no unread-count badge endpoint today (only the
// creator dashboard does), so this push is purely "new message arrived in
// an open conversation" / "creator blocked you" — the fan inbox re-fetches
// conversations on its own poll for anything beyond that.
router.get('/fan/events', asyncHandler(async (req, res) => {
  const fanId = sseTickets.consumeTicket('fan', req.query.ticket);
  if (!fanId) {
    return res.status(401).json({ success: false, message: 'Invalid or expired ticket.' });
  }

  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection:      'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('\n');

  const unsubscribe = messageBus.subscribeFan(fanId, res);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* connection already gone */ }
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}));

// POST /api/messages/fan/start { creatorUsername } — get-or-create a
// conversation. Gated on having tipped this creator at least once (see
// services/messaging.js#startConversation) — a fresh fan account with no
// tip history gets a 403 here, not a silently-created empty thread.
router.post('/fan/start', fanAuth, asyncHandler(async (req, res) => {
  const creatorUsername = sanitizeString(req.body.creatorUsername, 32);
  if (!creatorUsername) {
    return res.status(400).json({ success: false, message: 'creatorUsername is required.' });
  }
  try {
    const conversation = await messaging.startConversation(req.fan, creatorUsername);
    return res.status(200).json({ success: true, conversation });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// GET /api/messages/fan/conversations
router.get('/fan/conversations', fanAuth, asyncHandler(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const conversations = await db.listConversationsForFan(req.fan.id, { limit });
  return res.status(200).json({ success: true, conversations });
}));

// GET /api/messages/fan/conversations/:id
router.get('/fan/conversations/:id', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const messages = await db.listMessages(conversation.id, { limit });
  return res.status(200).json({ success: true, conversation, messages });
}));

// POST /api/messages/fan/conversations/:id — fan replies (thread must
// already exist — see /fan/start; this route never creates one).
// Body: { body?, attachmentBase64? } — same either-or-both rule as the
// creator-side send route above.
router.post('/fan/conversations/:id', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const body = sanitizeBody(req.body.body);
  if (!body && !req.body.attachmentBase64) {
    return res.status(400).json({ success: false, message: 'Message body or attachment is required.' });
  }
  try {
    const message = await messaging.sendMessage(conversation, 'fan', body, req.body.attachmentBase64);
    return res.status(201).json({ success: true, message });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// POST /api/messages/fan/conversations/:id/read
router.post('/fan/conversations/:id/read', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  await db.markConversationRead(conversation.id, 'fan');
  return res.status(200).json({ success: true });
}));

// POST /api/messages/fan/conversations/:id/block — fan-side mirror of the
// creator's block/unblock above (blocked_by_fan): stops further messages
// FROM the creator in this thread, without touching history. The one
// asymmetry that stays: only a creator can message an arbitrary-tipped fan
// in the first place (startConversationWithFan), so this is the fan's only
// lever once a thread exists — same shape as blocking, no separate
// "unmatch" concept needed.
router.post('/fan/conversations/:id/block', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const updated = await db.setConversationBlockedByFan(conversation.id, true);
  try {
    messageBus.publishToCreator(conversation.creatorUsername, { type: 'blocked', conversationId: conversation.id, blockedByFan: true });
  } catch (err) {
    console.error('[messageBus] publish error:', err.message);
  }
  return res.status(200).json({ success: true, conversation: updated });
}));

// POST /api/messages/fan/conversations/:id/unblock
router.post('/fan/conversations/:id/unblock', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const updated = await db.setConversationBlockedByFan(conversation.id, false);
  try {
    messageBus.publishToCreator(conversation.creatorUsername, { type: 'blocked', conversationId: conversation.id, blockedByFan: false });
  } catch (err) {
    console.error('[messageBus] publish error:', err.message);
  }
  return res.status(200).json({ success: true, conversation: updated });
}));

// GET /api/messages/fan/conversations/:id/messages/:messageId/attachment
router.get('/fan/conversations/:id/messages/:messageId/attachment', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const attachment = await db.getMessageAttachment(req.params.messageId);
  if (!attachment || attachment.conversationId !== conversation.id) {
    return res.status(404).json({ success: false, message: 'Attachment not found.' });
  }
  return sendAttachment(res, attachment);
}));

// POST /api/messages/fan/conversations/:id/report — fan-side mirror of the
// creator report route above. Body: { reason, messageId? }
router.post('/fan/conversations/:id/report', fanAuth, validateConversationId, asyncHandler(async (req, res) => {
  const conversation = await db.getConversationById(req.params.id);
  if (!conversation || conversation.fanId !== req.fan.id) {
    return res.status(404).json({ success: false, message: 'Conversation not found.' });
  }
  const reason = sanitizeReason(req.body.reason);
  const messageId = req.body.messageId && UUID_RE.test(req.body.messageId) ? req.body.messageId : null;
  try {
    const report = await messaging.reportConversation(conversation, 'fan', reason, messageId);
    return res.status(201).json({ success: true, report });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

module.exports = router;
