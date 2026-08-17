// routes/leaderboard.js
//
// Public "top tippers" leaderboard — GET /api/leaderboard/:username, scoped
// by period (today/month/all). Pure read/aggregation over the transactions
// table; see services/db.js's getLeaderboard() for the query, its scope
// (fiat tips only — same reasoning as tip goals) and its one documented
// simplification (all anonymous tips group into a single "Anonymous" row).
//
// No auth — same trust level as GET /api/goals/:username and the overlay
// itself: this is meant to be shown publicly on stream and/or a creator's
// public page.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const { validateUsername } = require('../middleware/validate');

const ALLOWED_PERIODS = ['today', 'month', 'all'];
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/leaderboard/:username?period=today|month|all&limit=10
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:username', validateUsername, asyncHandler(async (req, res) => {
  const period = req.query.period || 'all';
  if (!ALLOWED_PERIODS.includes(period)) {
    return res.status(400).json({
      success: false,
      message: `Invalid period. Must be one of: ${ALLOWED_PERIODS.join(', ')}.`,
    });
  }

  // Same clamp getLeaderboard() applies internally — clamped here too so a
  // clearly-bad value (e.g. limit=-5) fails fast with a real error instead
  // of silently being coerced deep in the query layer.
  let limit = DEFAULT_LIMIT;
  if (req.query.limit !== undefined) {
    limit = Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return res.status(400).json({
        success: false,
        message: `Invalid limit. Must be an integer between 1 and ${MAX_LIMIT}.`,
      });
    }
  }

  const leaderboard = await db.getLeaderboard(req.params.username, period, limit);
  if (!leaderboard) {
    return res.status(404).json({ success: false, message: 'Creator profile not found.' });
  }

  return res.status(200).json({ success: true, ...leaderboard });
}));

module.exports = router;
