-- BayaCash — Creator API keys migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Lets a creator generate a scoped, revocable API key to call the
-- read-only public API (routes/publicApi.js, mounted at /api/v1) from
-- their own tooling/spreadsheets/dashboards — a natural companion to the
-- outbound webhooks feature (schema_creator_webhooks_migration.sql).
--
-- Only a bcrypt hash of the key is ever stored — same as passwords and
-- payout PINs. The full key (bk_live_...) is shown to the creator exactly
-- once, at creation time, and never again. key_prefix (the first 12 chars,
-- NOT secret) is stored in the clear so a lookup can find the right row
-- without a full-table bcrypt-compare scan — middleware/apiKeyAuth.js
-- looks up by prefix first, then bcrypt-verifies the full key against
-- that one row's hash.

CREATE TABLE IF NOT EXISTS creator_api_keys (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id    UUID REFERENCES creators(id) NOT NULL,
    key_prefix    TEXT UNIQUE NOT NULL,
    key_hash      TEXT NOT NULL,
    label         TEXT,
    scopes        TEXT[] NOT NULL DEFAULT ARRAY['read'],
    last_used_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ DEFAULT now(),
    revoked_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_creator_api_keys_creator ON creator_api_keys(creator_id);
