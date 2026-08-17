// routes/apiKeys.js
//
// Creator self-service: create/list/revoke API keys for the read-only
// public API (routes/publicApi.js). Mounted at /api/api-keys, behind the
// normal creator JWT (verifyToken) — a logged-in creator manages their own
// keys here; the keys themselves are what routes/publicApi.js accepts
// instead of a JWT.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const verifyToken = require('../middleware/auth');
const { generateApiKey, hashApiKey } = require('../services/apiKeys');
const { sanitizeString } = require('../middleware/validate');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const ALLOWED_SCOPES = ['read']; // the only scope routes/publicApi.js checks today — kept as an array so a write scope can be added later without a route-signature change

// POST /api/api-keys — create a new key. Body: { label? }
router.post('/', verifyToken, asyncHandler(async (req, res) => {
  const label = req.body.label ? sanitizeString(req.body.label, 80) : null;

  const { fullKey, keyPrefix } = generateApiKey();
  const keyHash = await hashApiKey(fullKey);

  const key = await db.createApiKey(req.user.username, { keyPrefix, keyHash, label, scopes: ALLOWED_SCOPES });

  console.log(`[api-keys] @${req.user.username} created a new API key (${keyPrefix}...).`);
  return res.status(201).json({
    success: true,
    apiKey: fullKey,
    keyPrefix: key.keyPrefix,
    message: 'Save this key now — it will not be shown again. Send it as the X-API-Key header.',
  });
}));

// GET /api/api-keys — list own keys (redacted — prefix only, never the full key).
router.get('/', verifyToken, asyncHandler(async (req, res) => {
  const keys = await db.listApiKeysForCreator(req.user.username);
  return res.status(200).json({ success: true, apiKeys: keys });
}));

// DELETE /api/api-keys/:id — revoke a key.
router.delete('/:id', verifyToken, asyncHandler(async (req, res) => {
  const revoked = await db.revokeApiKey(req.user.username, req.params.id);
  if (!revoked) return res.status(404).json({ success: false, message: 'API key not found or already revoked.' });
  return res.status(200).json({ success: true, message: 'API key revoked.' });
}));

module.exports = router;
