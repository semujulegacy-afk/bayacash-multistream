// middleware/apiKeyRateLimit.js
//
// Per-API-key rate limiting for the public API (/api/v1, routes/publicApi.js).
// Previously the ONLY rate limit on this surface was the flat, IP-keyed
// accountLimiter applied in server.js to the whole /api/v1 mount — every
// key, regardless of who holds it, shared the same ceiling, and a creator
// behind a NAT or shared IP with other API traffic could be limited by
// noise that had nothing to do with their own key. This middleware keys
// limiting by the API key's own id instead of the caller's IP, and scales
// the allowed rate by the key's tier (schema_api_key_tiers_migration.sql,
// set via POST /api/admin/api-keys/:id/tier in routes/admin.js).
//
// MUST be mounted AFTER middleware/apiKeyAuth.js on any route that uses it
// — it reads req.apiKeyCreator.id/tier, which apiKeyAuth sets. Falls back
// to IP-keying only in the defensive case where it's ever mounted without
// apiKeyAuth ahead of it (a wiring mistake), so it still limits *something*
// rather than throwing.

const { ipKeyGenerator } = require('express-rate-limit');
const { createLimiter } = require('../services/rateLimitStore');

// Requests per minute, by tier. 'free' matches the old flat accountLimiter
// ceiling (30/min) so no existing key gets tighter limits than before this
// shipped; 'standard' and 'pro' are meaningfully higher for creators/
// agencies with real polling needs.
const TIER_LIMITS = {
  free: 30,
  standard: 120,
  pro: 600,
};

function tierMax(req) {
  const tier = req.apiKeyCreator?.tier || 'free';
  return TIER_LIMITS[tier] || TIER_LIMITS.free;
}

const apiKeyRateLimit = createLimiter('api_key', {
  windowMs: 60 * 1000,
  max: tierMax,
  standardHeaders: true,
  legacyHeaders: false,
  // Keyed by the API key's own id when present (the expected case, since
  // this is mounted after apiKeyAuth); falls back to the IP-based key
  // generator so a wiring mistake degrades to IP-limiting rather than an
  // unhandled error. express-rate-limit v8 requires IP fallbacks to go
  // through ipKeyGenerator() rather than raw req.ip, so IPv6 addresses are
  // normalized to their subnet instead of letting each address bypass the
  // limit individually.
  keyGenerator: (req, res) => req.apiKeyCreator?.id ? `key:${req.apiKeyCreator.id}` : ipKeyGenerator(req, res),
  message: { success: false, message: 'API rate limit exceeded for this key. Upgrade your key tier or retry shortly.' },
});

module.exports = apiKeyRateLimit;
module.exports.TIER_LIMITS = TIER_LIMITS;
