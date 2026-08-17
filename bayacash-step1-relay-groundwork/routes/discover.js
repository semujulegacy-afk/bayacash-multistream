// routes/discover.js
//
// Public, unauthenticated creator search — GET /api/discover/creators.
// Powers a "browse creators" page: a fan with no direct link can search
// by name/bio or filter by country and find creators who've opted to be
// publicly listed (see schema_creator_discoverable_migration.sql —
// creators are discoverable by default; a creator can turn this off via
// PATCH /api/auth/me/profile).
//
// Deliberately returns only public-safe fields — the same shape as what
// checkout.html already shows a fan (routes/checkout.js's
// GET /config/:username): username, displayName, bio, avatarUrl, country,
// currency. Never balance, email, payout config, or anything else on the
// creators row.

const express = require('express');
const router = express.Router();

const db = require('../services/db');

const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Same 2-letter ISO shape check used everywhere else in this app
// (routes/auth.js, middleware/validate.js) — a malformed country value
// just means the filter matches nothing rather than erroring, since this
// is an optional query param a fan is typing/picking from a dropdown.
const COUNTRY_RE = /^[A-Za-z]{2}$/;

// ── GET /api/discover/creators ──────────────────────────────────────────────
// Query: ?q=<text>&country=<ISO2>&limit=<1-50>&offset=<n>
router.get('/creators', asyncHandler(async (req, res) => {
  const { q, country, limit, offset } = req.query;

  if (country && !COUNTRY_RE.test(String(country))) {
    return res.status(400).json({ success: false, message: 'country must be a 2-letter ISO code (e.g. UG, NG, BR).' });
  }

  const results = await db.searchCreators({
    q,
    country: country ? String(country).toUpperCase() : undefined,
    limit,
    offset,
  });

  return res.status(200).json({
    success: true,
    count: results.length,
    creators: results,
  });
}));

module.exports = router;
