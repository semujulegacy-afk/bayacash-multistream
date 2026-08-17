-- BayaCash — Weekly earnings digest migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Tracks the last time each creator was sent a weekly earnings digest
-- email (services/earningsDigest.js) so a scheduler restart mid-week can
-- never double-send — the sweep only considers creators whose
-- last_digest_sent_at is more than 7 days ago (or null).

ALTER TABLE creators ADD COLUMN IF NOT EXISTS last_digest_sent_at TIMESTAMPTZ;
