// routes/analytics.js
//
// Creator-facing analytics dashboard — "how am I doing," scoped to the
// logged-in creator's own transactions only. See services/creatorAnalytics.js
// for the aggregation logic; this file just wires it to a token-verified
// route. Distinct from services/analytics.js (platform-wide, admin-only,
// exposed nowhere near a creator token).

const express = require('express');
const router  = express.Router();

const verifyToken = require('../middleware/auth');
const { generateCreatorMetrics } = require('../services/creatorAnalytics');

// Wraps async route handlers so thrown errors reach the global error handler.
const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/analytics/me?days=30
// Requires a verified creator token (middleware/auth.js) — req.user.username
// is the token's own subject, never a client-supplied value, so a creator
// can only ever see their own numbers, structurally, not by convention.
// `days` is optional (default 30, clamped 1-365 in the service layer).
// ─────────────────────────────────────────────────────────────────────────────
router.get('/me', verifyToken, asyncHandler(async (req, res) => {
  const days = req.query.days !== undefined ? Number(req.query.days) : undefined;
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
    return res.status(400).json({ success: false, message: 'days must be a positive number.' });
  }

  const metrics = await generateCreatorMetrics(req.user.username, { days });
  return res.status(200).json({ success: true, metrics });
}));

module.exports = router;
