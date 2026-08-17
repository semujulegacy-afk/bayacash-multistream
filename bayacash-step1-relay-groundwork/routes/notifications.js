// routes/notifications.js
//
// Creator-facing in-app notification center — the unified history a
// creator can scroll through in the dashboard, regardless of whether the
// matching email/push notification was ever seen. See
// schema_notifications_migration.sql and services/notifications.js.
// Mounted at /api/notifications, behind the normal creator JWT.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const verifyToken = require('../middleware/auth');
const fanAuth = require('../middleware/fanAuth');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// GET /api/notifications?limit=50&unread=true
router.get('/', verifyToken, asyncHandler(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const unreadOnly = req.query.unread === 'true';
  const notifications = await db.listNotificationsForCreator(req.user.username, { limit, unreadOnly });
  return res.status(200).json({ success: true, notifications });
}));

// GET /api/notifications/unread-count — cheap poll target for a dashboard
// badge, separate from the full feed fetch above.
router.get('/unread-count', verifyToken, asyncHandler(async (req, res) => {
  const count = await db.countUnreadNotifications(req.user.username);
  return res.status(200).json({ success: true, count });
}));

// POST /api/notifications/:id/read
router.post('/:id/read', verifyToken, asyncHandler(async (req, res) => {
  const notification = await db.markNotificationRead(req.user.username, req.params.id);
  if (!notification) {
    return res.status(404).json({ success: false, message: 'Notification not found or already read.' });
  }
  return res.status(200).json({ success: true, notification });
}));

// POST /api/notifications/read-all
router.post('/read-all', verifyToken, asyncHandler(async (req, res) => {
  const count = await db.markAllNotificationsRead(req.user.username);
  return res.status(200).json({ success: true, markedRead: count });
}));

// ── Fan-facing notification center ──────────────────────────────────────────
// Direct mirror of the four creator routes above, against fan_notifications
// (schema_fan_notifications_migration.sql) instead of creator_notifications,
// behind the fan JWT instead of the creator one. Fed by
// services/fanFollows.js whenever a followed creator goes live or hits a
// tip goal. Same /api/notifications mount (server.js), so these live under
// /fan/* to stay distinguishable from the creator routes right above —
// same pattern routes/messages.js uses for its own creator vs. fan split.

// GET /api/notifications/fan?limit=50&unread=true
router.get('/fan', fanAuth, asyncHandler(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const unreadOnly = req.query.unread === 'true';
  const notifications = await db.listNotificationsForFan(req.fan.id, { limit, unreadOnly });
  return res.status(200).json({ success: true, notifications });
}));

// GET /api/notifications/fan/unread-count
router.get('/fan/unread-count', fanAuth, asyncHandler(async (req, res) => {
  const count = await db.countUnreadFanNotifications(req.fan.id);
  return res.status(200).json({ success: true, count });
}));

// POST /api/notifications/fan/:id/read
router.post('/fan/:id/read', fanAuth, asyncHandler(async (req, res) => {
  const notification = await db.markFanNotificationRead(req.fan.id, req.params.id);
  if (!notification) {
    return res.status(404).json({ success: false, message: 'Notification not found or already read.' });
  }
  return res.status(200).json({ success: true, notification });
}));

// POST /api/notifications/fan/read-all
router.post('/fan/read-all', fanAuth, asyncHandler(async (req, res) => {
  const count = await db.markAllFanNotificationsRead(req.fan.id);
  return res.status(200).json({ success: true, markedRead: count });
}));

module.exports = router;
