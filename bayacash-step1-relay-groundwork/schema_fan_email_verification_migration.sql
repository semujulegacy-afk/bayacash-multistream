-- BayaCash — Fan email verification migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md — no existing column is touched.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_fan_accounts_migration.sql let anyone register a fan account with
-- ANY email address — no proof of ownership was ever required. Combined
-- with linkFanGuestActivity() running immediately at registration (see
-- routes/fans.js), that meant anyone who knew a target's email could
-- register an account with it and immediately read that person's tip and
-- subscription history via GET /me/tips and GET /me/subscriptions. No
-- password reset, no confirmation link, nothing stood in the way.
--
-- This closes that gap using the same shape as every other sensitive-action
-- confirmation already in this codebase (schema_payout_otp_migration.sql,
-- schema_admin_role_and_reset_migration.sql): a hashed one-time code, a
-- single active code per fan, capped attempts, capped lifetime.
--
-- Until a fan's email is verified:
--   - routes/fans.js does NOT run linkFanGuestActivity() for that account —
--     no past guest activity is exposed to an unverified registrant.
--   - routes/fans.js login is refused — an attacker who registered an
--     account with someone else's email but can't read that inbox can never
--     verify it, and therefore can never log in or trigger the linking
--     sweep either.
--
-- KNOWN TRADE-OFF: because `fans.email` is UNIQUE, an attacker who
-- registers first with a victim's email still occupies that email address
-- until the row is cleaned up — the victim can't register their own
-- account with their own email in the meantime. That's a availability
-- annoyance (account squatting), not a data-exposure bug, and is a
-- reasonable interim state; a follow-up (TTL-expiring unverified fan rows
-- so the email frees up automatically) is intentionally left as a
-- separate, smaller change rather than folded into this migration.

ALTER TABLE fans ADD COLUMN IF NOT EXISTS
  email_verified BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS fan_email_verifications (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fan_id      UUID REFERENCES fans(id) NOT NULL,

    -- Only the hash is stored — same reasoning as payout_otp_codes.code_hash
    -- and admin_password_resets.code_hash. A code is only ever compared,
    -- never read back out.
    code_hash   TEXT NOT NULL,

    attempts    INT NOT NULL DEFAULT 0,
    consumed    BOOLEAN NOT NULL DEFAULT false,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT now()
);

-- Partial index scoped to only the rows that matter for the "does this fan
-- have a pending verification code right now" lookup — mirrors
-- idx_payout_otp_active and idx_admin_password_resets_active.
CREATE INDEX IF NOT EXISTS idx_fan_email_verifications_active
  ON fan_email_verifications(fan_id)
  WHERE consumed = false;
