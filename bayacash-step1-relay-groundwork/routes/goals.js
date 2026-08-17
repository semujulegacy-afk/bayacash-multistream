// routes/goals.js
//
// Creator-set fundraising goals ("$500 for a new mic") that fill up live on
// the OBS overlay as fiat tips land. See schema_tip_goals_migration.sql for
// the table shape, services/db.js for the locked read-modify-write on
// current_amount, and routes/webhooks.js (creditCreatorIfNeeded) for where
// progress actually gets incremented — every credited fiat tip calls
// db.incrementGoalProgress() there, not in this file.
//
// SCOPE: fiat tips only — see the migration file for why crypto tips don't
// currently count toward a goal.

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();

const db = require('../services/db');
const alertBus = require('../services/alertBus');
const { validateUsername, sanitizeString } = require('../middleware/validate');
const { isValidAmount } = require('../services/feeEngine');
const verifyToken = require('../middleware/auth');

const MAX_LABEL_LEN = 120;

// Wraps async route handlers so thrown errors reach the global error handler.
const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/goals/:username — public, read-only
// Returns the creator's active goal, or { goal: null } if they don't have
// one. Called by routes/overlay.js on initial page load (the live SSE
// updates after that come from alertBus, not repeated polling of this).
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:username', validateUsername, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.params.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator profile not found.' });
  }

  const goal = await db.getActiveGoal(req.params.username);
  return res.status(200).json({ success: true, goal });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/goals — creator sets a new active goal
// Body: { label, targetAmount }
// Requires no existing active goal — reset the current one first
// (POST /api/goals/reset) if the creator wants to change it mid-flight.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/', verifyToken, asyncHandler(async (req, res) => {
  const label = sanitizeString(req.body.label, MAX_LABEL_LEN);
  const { targetAmount } = req.body;

  if (!label) {
    return res.status(400).json({ success: false, message: 'label is required.' });
  }
  if (!isValidAmount(targetAmount)) {
    return res.status(400).json({ success: false, message: 'Invalid targetAmount.' });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const goalId = `goal_${uuidv4()}`;

  try {
    const goal = await db.createGoal(req.user.username, {
      goalId,
      label,
      targetAmount: String(targetAmount),
      // Goals are tracked in the creator's own ledger currency — the same
      // currency tipAmount/creatorReceives are already stored in, so a tip
      // credit (routes/webhooks.js) can add straight to current_amount with
      // no conversion needed.
      currency: creator.currency,
    });

    console.log(`[goals] @${req.user.username} set a new goal: "${label}" (${goal.targetAmount} ${goal.currency})`);

    // Live update — build the progress bar on an already-open overlay
    // immediately, same mechanism as the reset path above and the
    // increment publish in routes/webhooks.js.
    alertBus.publish(req.user.username, {
      type:          'goal_progress',
      goalId:        goal.goalId,
      label:         goal.label,
      targetAmount:  goal.targetAmount,
      currentAmount: goal.currentAmount,
      currency:      goal.currency,
      status:        goal.status,
    });

    return res.status(201).json({ success: true, goal });
  } catch (err) {
    if (err.isDuplicateActiveGoal) {
      return res.status(409).json({
        success: false,
        message: 'You already have an active goal. Reset it first via POST /api/goals/reset.',
      });
    }
    throw err;
  }
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/goals/reset — cancel the creator's active goal
// ─────────────────────────────────────────────────────────────────────────────
router.post('/reset', verifyToken, asyncHandler(async (req, res) => {
  const cancelled = await db.cancelActiveGoal(req.user.username);
  if (!cancelled) {
    return res.status(404).json({ success: false, message: 'No active goal to reset.' });
  }

  console.log(`[goals] @${req.user.username} reset their goal "${cancelled.label}"`);

  // Live update — if this creator's OBS overlay is open right now, remove
  // the progress bar immediately rather than leaving stale progress showing
  // until their next tip lands. No-op if nobody's connected (see
  // alertBus.publish's own doc comment). Mirrors the goal_progress publish
  // in routes/webhooks.js's creditCreatorIfNeeded — same event `type` so the
  // overlay's single onmessage handler can route both through updateGoalUI().
  alertBus.publish(req.user.username, {
    type:   'goal_progress',
    goalId: cancelled.goalId,
    status: 'cancelled',
  });

  return res.status(200).json({ success: true, goal: cancelled });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/goals/:username/history — creator's own goal history
// REQUIRES AUTH — token username must match the requested username, same
// pattern as GET /api/checkout/transactions/:username.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:username/history', verifyToken, validateUsername, asyncHandler(async (req, res) => {
  if (req.user.username !== req.params.username) {
    return res.status(403).json({ success: false, message: 'Access denied.' });
  }

  const goals = await db.listGoalsForCreator(req.params.username);
  return res.status(200).json({ success: true, goals });
}));

module.exports = router;
