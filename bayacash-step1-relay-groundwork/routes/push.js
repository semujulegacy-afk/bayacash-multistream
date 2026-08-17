// routes/push.js
//
// Creator-facing web push subscribe/unsubscribe endpoints. See
// services/pushNotifications.js for send logic and the VAPID no-op
// fallback when it isn't configured.

const express = require('express');
const router = express.Router();

const push = require('../services/pushNotifications');
const verifyToken = require('../middleware/auth');
const fanAuth = require('../middleware/fanAuth');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// GET /api/push/vapid-public-key — public, no auth: the frontend needs
// this to call the browser's PushManager.subscribe() before it even has a
// logged-in creator session in some flows (e.g. subscribing from the
// dashboard's settings page right after registration).
router.get('/vapid-public-key', (req, res) => {
  const key = push.getVapidPublicKey();
  if (!key) return res.status(503).json({ success: false, message: 'Push notifications are not configured.' });
  return res.status(200).json({ success: true, publicKey: key });
});

// POST /api/push/subscribe — body: the standard PushSubscription object
// from PushManager.subscribe().toJSON(): { endpoint, keys: { p256dh, auth } }
router.post('/subscribe', verifyToken, asyncHandler(async (req, res) => {
  try {
    await push.subscribe(req.user.username, req.body.subscription || req.body);
    return res.status(201).json({ success: true, message: 'Subscribed to push notifications.' });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }
}));

// POST /api/push/unsubscribe — body: { endpoint }
router.post('/unsubscribe', verifyToken, asyncHandler(async (req, res) => {
  const { endpoint } = req.body;
  if (!endpoint) return res.status(400).json({ success: false, message: 'endpoint is required.' });
  await push.unsubscribe(endpoint);
  return res.status(200).json({ success: true, message: 'Unsubscribed.' });
}));

// ── Fan-facing push subscribe/unsubscribe ───────────────────────────────────
// Direct mirror of the two creator routes above, against
// fan_push_subscriptions (schema_fan_push_subscriptions_migration.sql)
// instead of push_subscriptions, behind the fan JWT instead of the
// creator one. GET /vapid-public-key above is shared by both — the VAPID
// keypair is one per BayaCash deployment, not one per subscriber type.

// POST /api/push/fan/subscribe — body: the standard PushSubscription
// object from PushManager.subscribe().toJSON(): { endpoint, keys: { p256dh, auth } }
router.post('/fan/subscribe', fanAuth, asyncHandler(async (req, res) => {
  try {
    await push.subscribeFan(req.fan.id, req.body.subscription || req.body);
    return res.status(201).json({ success: true, message: 'Subscribed to push notifications.' });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }
}));

// POST /api/push/fan/unsubscribe — body: { endpoint }
router.post('/fan/unsubscribe', fanAuth, asyncHandler(async (req, res) => {
  const { endpoint } = req.body;
  if (!endpoint) return res.status(400).json({ success: false, message: 'endpoint is required.' });
  await push.unsubscribeFan(endpoint);
  return res.status(200).json({ success: true, message: 'Unsubscribed.' });
}));

module.exports = router;
