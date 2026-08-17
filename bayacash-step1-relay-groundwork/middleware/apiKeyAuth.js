// middleware/apiKeyAuth.js
//
// Verifies the X-API-Key header against creator_api_keys. Looks up the
// row by the key's prefix (indexed, not secret), then bcrypt-verifies the
// full presented key against that one row's hash — same two-step shape
// middleware/adminAuth.js uses for its master token, just with a per-key
// hash instead of one shared timing-safe comparison.
//
// On success, sets req.apiKeyCreator = { id, username, balance, currency,
// scopes, tier } for the route handler to use. `id` and `tier` exist
// specifically for middleware/apiKeyRateLimit.js, mounted right after this
// middleware on /api/v1 — it keys the limiter by the key's own id (not the
// caller's IP) and scales the allowed rate by tier. Updates last_used_at
// fire-and-forget — a slow/failed audit write should never block or fail
// the actual API request.

const db = require('../services/db');
const { verifyApiKey, KEY_PREFIX_LEN } = require('../services/apiKeys');

async function apiKeyAuth(req, res, next) {
  const key = req.header('X-API-Key');
  if (!key) {
    return res.status(401).json({ success: false, message: 'Missing X-API-Key header.' });
  }

  const prefix = key.slice(0, KEY_PREFIX_LEN);
  const row = await db.getApiKeyByPrefix(prefix);
  if (!row) {
    return res.status(401).json({ success: false, message: 'Invalid or revoked API key.' });
  }

  const valid = await verifyApiKey(key, row.key_hash);
  if (!valid) {
    return res.status(401).json({ success: false, message: 'Invalid or revoked API key.' });
  }

  db.touchApiKeyLastUsed(row.id); // fire-and-forget

  req.apiKeyCreator = {
    id:       row.id,
    username: row.username,
    balance:  row.balance,
    currency: row.currency,
    scopes:   row.scopes,
    tier:     row.tier || 'free',
  };
  next();
}

module.exports = apiKeyAuth;
