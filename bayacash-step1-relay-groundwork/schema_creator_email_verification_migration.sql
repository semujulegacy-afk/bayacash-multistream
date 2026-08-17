-- BayaCash — Creator email verification migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md — no existing column is touched.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- routes/auth.js POST /register let anyone create a creator account with
-- ANY email address — no proof of ownership was ever required. That email
-- is where payout-destination OTPs, password-reset codes, and KYC decision
-- notices all get delivered (see routes/payouts.js, POST
-- /api/auth/forgot-password, services/notifier.js sendKycDecisionEmail).
-- Registering with an email you don't control doesn't let you steal
-- another creator's money directly, but it does mean the platform has no
-- guarantee the account holder can actually be reached at the address on
-- file for any of those flows.
--
-- This closes that gap using the same shape as every other sensitive-action
-- confirmation already in this codebase (schema_fan_email_verification_migration.sql,
-- schema_payout_otp_migration.sql, schema_admin_role_and_reset_migration.sql):
-- a hashed one-time code, a single active code per creator, capped
-- attempts, capped lifetime.
--
-- Until a creator's email is verified:
--   - routes/auth.js login is refused — an attacker who registered an
--     account with someone else's email but can't read that inbox can
--     never verify it, and therefore can never log in either.
--
-- BACKFILL NOTE: unlike fan accounts (a newer feature with no pre-existing
-- rows), creators is the platform's original, populated-since-day-one
-- table. Defaulting email_verified to false and stopping there would lock
-- every existing creator out of their own account on the next login. So
-- this migration backfills every EXISTING row to verified — the gate is
-- new behavior for accounts created from this point forward, not a
-- retroactive lockout for accounts that had no chance to go through it.
--
-- KNOWN TRADE-OFF: because `creators.email` is UNIQUE, an attacker who
-- registers first with a victim's email still occupies that email address
-- until the row is cleaned up — the victim can't register their own
-- account with their own email in the meantime. That's an availability
-- annoyance (account squatting), not a fund-theft bug, and is a reasonable
-- interim state — same trade-off already accepted for fans, see
-- schema_fan_email_verification_migration.sql.

ALTER TABLE creators ADD COLUMN IF NOT EXISTS
  email_verified BOOLEAN NOT NULL DEFAULT false;

-- Backfill — see BACKFILL NOTE above. Only affects rows that predate this
-- migration; any row inserted after this point starts out false and must
-- go through POST /api/auth/verify-email like everyone new.
UPDATE creators SET email_verified = true WHERE email_verified = false;

CREATE TABLE IF NOT EXISTS creator_email_verifications (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id  UUID REFERENCES creators(id) NOT NULL,

    -- Only the hash is stored — same reasoning as
    -- fan_email_verifications.code_hash and payout_otp_codes.code_hash. A
    -- code is only ever compared, never read back out.
    code_hash   TEXT NOT NULL,

    attempts    INT NOT NULL DEFAULT 0,
    consumed    BOOLEAN NOT NULL DEFAULT false,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT now()
);

-- Partial index scoped to only the rows that matter for the "does this
-- creator have a pending verification code right now" lookup — mirrors
-- idx_fan_email_verifications_active, idx_payout_otp_active, and
-- idx_admin_password_resets_active.
CREATE INDEX IF NOT EXISTS idx_creator_email_verifications_active
  ON creator_email_verifications(creator_id)
  WHERE consumed = false;
