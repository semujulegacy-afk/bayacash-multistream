-- BayaCash — Per-API-key rate-limit tiers migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- The public API (/api/v1, routes/publicApi.js) previously shared one flat
-- IP-level rate limit (accountLimiter in server.js) across every key.
-- That's fine at zero real usage, but doesn't distinguish a hobbyist
-- creator hitting GET /api/v1/me from their own script versus a larger
-- creator/agency polling transactions into their own tooling far more
-- often. `tier` lets an operator raise a specific key's limit without
-- touching code — see middleware/apiKeyRateLimit.js for the tier → max
-- requests/minute table and routes/admin.js's POST
-- /api/admin/api-keys/:id/tier for how a tier actually gets changed.
--
-- Every existing key defaults to 'free' — a deliberately conservative
-- default so nothing silently gets MORE access than it had before this
-- migration ran.

ALTER TABLE creator_api_keys ADD COLUMN IF NOT EXISTS tier TEXT NOT NULL DEFAULT 'free'
    CHECK (tier IN ('free', 'standard', 'pro'));
