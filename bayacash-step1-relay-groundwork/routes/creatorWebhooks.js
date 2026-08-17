// routes/creatorWebhooks.js
//
// Creator self-service config for OUTBOUND webhooks (their own server
// receiving our events) — deliberately separate from routes/webhooks.js,
// which handles INBOUND webhooks from payment providers. Mounted at
// /api/creator-webhooks.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const verifyToken = require('../middleware/auth');
const { isSafeWebhookUrl, generateWebhookSecret, attemptDelivery, replayDelivery, EVENT_CATALOG } = require('../services/creatorWebhooks');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const ALLOWED_EVENTS = ['tip.received', 'goal.completed'];

// POST /api/creator-webhooks/configure — create or replace the creator's
// webhook config. Body: { url, events?: string[] }
router.post('/configure', verifyToken, asyncHandler(async (req, res) => {
  const { url } = req.body;
  const events = Array.isArray(req.body.events) && req.body.events.length
    ? req.body.events.filter(e => ALLOWED_EVENTS.includes(e))
    : ALLOWED_EVENTS;

  if (!url) return res.status(400).json({ success: false, message: 'url is required.' });

  const check = await isSafeWebhookUrl(url);
  if (!check.safe) {
    return res.status(400).json({ success: false, message: check.reason });
  }
  if (events.length === 0) {
    return res.status(400).json({ success: false, message: 'No valid events specified.' });
  }

  const secret = generateWebhookSecret();
  const config = await db.upsertCreatorWebhook(req.user.username, { url, secret, events });

  return res.status(201).json({
    success: true,
    webhook: { url: config.url, events: config.events, enabled: config.enabled, secret: config.secret },
    message: 'Save this secret now — it will not be shown again in full. Use it to verify the X-Bayacash-Signature header on incoming deliveries.',
  });
}));

// GET /api/creator-webhooks/config — view own config (secret redacted).
router.get('/config', verifyToken, asyncHandler(async (req, res) => {
  const config = await db.getCreatorWebhook(req.user.username);
  if (!config) return res.status(404).json({ success: false, message: 'No webhook configured.' });

  return res.status(200).json({
    success: true,
    webhook: {
      url: config.url, events: config.events, enabled: config.enabled,
      disabledReason: config.disabledReason, secretLast4: config.secret.slice(-4),
    },
  });
}));

// POST /api/creator-webhooks/rotate-secret — issue a new signing secret.
router.post('/rotate-secret', verifyToken, asyncHandler(async (req, res) => {
  const secret = generateWebhookSecret();
  const config = await db.rotateCreatorWebhookSecret(req.user.username, secret);
  if (!config) return res.status(404).json({ success: false, message: 'No webhook configured.' });

  return res.status(200).json({
    success: true, secret,
    message: 'Save this secret now — it will not be shown again in full.',
  });
}));

// POST /api/creator-webhooks/enable
router.post('/enable', verifyToken, asyncHandler(async (req, res) => {
  const config = await db.setCreatorWebhookEnabled(req.user.username, true, null);
  if (!config) return res.status(404).json({ success: false, message: 'No webhook configured.' });
  return res.status(200).json({ success: true, webhook: { enabled: config.enabled } });
}));

// POST /api/creator-webhooks/disable
router.post('/disable', verifyToken, asyncHandler(async (req, res) => {
  const config = await db.setCreatorWebhookEnabled(req.user.username, false, 'Disabled by creator.');
  if (!config) return res.status(404).json({ success: false, message: 'No webhook configured.' });
  return res.status(200).json({ success: true, webhook: { enabled: config.enabled } });
}));

// DELETE /api/creator-webhooks — remove config entirely.
router.delete('/', verifyToken, asyncHandler(async (req, res) => {
  const config = await db.deleteCreatorWebhook(req.user.username);
  if (!config) return res.status(404).json({ success: false, message: 'No webhook configured.' });
  return res.status(200).json({ success: true, message: 'Webhook configuration removed.' });
}));

// POST /api/creator-webhooks/test — send a synthetic tip.received event
// right now, so the creator can confirm their endpoint is wired up
// correctly before relying on a real tip to test it.
router.post('/test', verifyToken, asyncHandler(async (req, res) => {
  const config = await db.getCreatorWebhook(req.user.username);
  if (!config) return res.status(404).json({ success: false, message: 'No webhook configured.' });

  try {
    await attemptDelivery(config.url, config.secret, 'tip.received', {
      test: true, creatorUsername: req.user.username, amount: '5.00', currency: 'USD',
    });
    return res.status(200).json({ success: true, message: 'Test event delivered successfully.' });
  } catch (err) {
    return res.status(502).json({ success: false, message: `Test delivery failed: ${err.message}` });
  }
}));

// GET /api/creator-webhooks/deliveries — recent delivery attempts, for
// debugging a misbehaving endpoint. Every attempt is recorded now
// (success or failure), not just retried failures — see
// schema_webhook_replay_migration.sql.
router.get('/deliveries', verifyToken, asyncHandler(async (req, res) => {
  const deliveries = await db.listRecentWebhookDeliveries(req.user.username, 20);
  return res.status(200).json({ success: true, deliveries });
}));

// POST /api/creator-webhooks/deliveries/:id/replay — manually re-fire a
// specific past event right now, against the CURRENT config's url/secret.
// Useful after fixing a bug on the creator's own endpoint that caused the
// original delivery to fail (or just to re-test an old event on demand).
router.post('/deliveries/:id/replay', verifyToken, asyncHandler(async (req, res) => {
  const delivery = await db.getWebhookDeliveryById(req.user.username, req.params.id);
  if (!delivery) return res.status(404).json({ success: false, message: 'Delivery not found.' });

  try {
    const result = await replayDelivery(db, delivery);
    return res.status(200).json({ success: true, message: 'Delivery replayed successfully.', delivery: result });
  } catch (err) {
    if (err.isDisabled) return res.status(409).json({ success: false, message: err.message });
    return res.status(502).json({ success: false, message: err.message, delivery: err.delivery });
  }
}));

// GET /api/creator-webhooks/event-catalog — documented list of every event
// type a creator can subscribe to, with an example payload shape, so they
// don't have to read source code to know what a delivery looks like.
router.get('/event-catalog', verifyToken, asyncHandler(async (req, res) => {
  return res.status(200).json({ success: true, events: EVENT_CATALOG });
}));

module.exports = router;
