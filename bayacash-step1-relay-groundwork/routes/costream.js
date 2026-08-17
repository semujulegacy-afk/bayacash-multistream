// routes/costream.js
//
// Lets two creators pair up to co-stream and split fan tips. This file only
// manages the PAIRING (invite / accept / revoke / list) — the fan-facing
// split checkout itself lives in routes/checkout.js under /co/:slug/...,
// and the actual crediting-both-creators logic lives in
// routes/webhooks.js's creditCreatorIfNeeded(). See
// schema_costream_split_tip_migration.sql for the full picture.

const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();

const db = require('../services/db');
const verifyToken = require('../middleware/auth');
const { validateCoStreamSlug, validateCoStreamInvite } = require('../middleware/validate');

// Wraps async route handlers so thrown errors reach the global error handler.
const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Short, URL-safe, unguessable slug for the fan-facing /co/:slug checkout
 * link. Not a security boundary by itself (co_streams.status still gates
 * whether it's usable) — just avoids sequential/guessable IDs leaking one
 * creator's pairing history to another.
 */
function generateSlug() {
  return crypto.randomBytes(6).toString('hex'); // 12 lowercase hex chars
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/costream — creator A invites a partner to co-stream
// Body: { partnerUsername }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/', verifyToken, validateCoStreamInvite, asyncHandler(async (req, res) => {
  const creatorAUsername = req.user.username;
  const { partnerUsername } = req.body;

  if (partnerUsername === creatorAUsername) {
    return res.status(400).json({ success: false, message: 'You cannot co-stream with yourself.' });
  }

  const [creatorA, creatorB] = await Promise.all([
    db.getCreator(creatorAUsername),
    db.getCreator(partnerUsername),
  ]);
  if (!creatorA) {
    return res.status(404).json({ success: false, message: 'Your creator profile was not found.' });
  }
  if (!creatorB) {
    return res.status(404).json({ success: false, message: `@${partnerUsername} was not found.` });
  }

  // Both sides of a split tip are recorded in the SAME currency as the
  // fan's single charge (see feeEngine.js splitInboundQuote) — there's no
  // FX conversion in the split path itself, only the existing
  // fan-currency conversion routes/checkout.js already does for the whole
  // charge. Requiring matching creator currencies at invite time keeps
  // "creator A's 60%" and "creator B's 40%" meaning the same currency on
  // both ledger rows, with no silent mismatch to catch later.
  if (creatorA.currency !== creatorB.currency) {
    return res.status(400).json({
      success: false,
      message: `Co-streaming requires both creators to use the same payout currency (you: ${creatorA.currency}, @${partnerUsername}: ${creatorB.currency}).`,
    });
  }

  const slug = generateSlug();

  try {
    const coStream = await db.createCoStream(creatorAUsername, partnerUsername, slug);
    console.log(`[costream] @${creatorAUsername} invited @${partnerUsername} to co-stream (slug: ${slug})`);
    return res.status(201).json({ success: true, coStream });
  } catch (err) {
    if (err.isDuplicateCoStream) {
      return res.status(409).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/costream/:slug/accept — the invited partner (creator B) accepts
// ─────────────────────────────────────────────────────────────────────────────
router.post('/:slug/accept', verifyToken, validateCoStreamSlug, asyncHandler(async (req, res) => {
  const coStream = await db.acceptCoStream(req.params.slug, req.user.username);
  if (!coStream) {
    return res.status(404).json({
      success: false,
      message: 'No pending co-stream invite found for you at this link.',
    });
  }
  console.log(`[costream] @${req.user.username} accepted co-stream ${req.params.slug} with @${coStream.creatorA}`);
  return res.status(200).json({ success: true, coStream });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/costream/:slug/revoke — either creator ends the pairing
// ─────────────────────────────────────────────────────────────────────────────
router.post('/:slug/revoke', verifyToken, validateCoStreamSlug, asyncHandler(async (req, res) => {
  const coStream = await db.revokeCoStream(req.params.slug, req.user.username);
  if (!coStream) {
    return res.status(404).json({
      success: false,
      message: 'No pending or active co-stream found for you at this link.',
    });
  }
  console.log(`[costream] @${req.user.username} revoked co-stream ${req.params.slug}`);
  return res.status(200).json({ success: true, coStream });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/costream/mine — every co-stream (any status) the caller is part of
// ─────────────────────────────────────────────────────────────────────────────
router.get('/mine', verifyToken, asyncHandler(async (req, res) => {
  const coStreams = await db.listCoStreamsForCreator(req.user.username);
  return res.status(200).json({ success: true, coStreams });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/costream/:slug — full pairing detail, either party only.
// (Public checkout config for FANS is GET /api/checkout/co/:slug/config —
// this route is for the creator dashboard and requires auth.)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:slug', verifyToken, validateCoStreamSlug, asyncHandler(async (req, res) => {
  const coStream = await db.getCoStreamBySlug(req.params.slug);
  if (!coStream || (coStream.creatorA !== req.user.username && coStream.creatorB !== req.user.username)) {
    return res.status(404).json({ success: false, message: 'Co-stream not found.' });
  }
  return res.status(200).json({ success: true, coStream });
}));

module.exports = router;
