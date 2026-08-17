-- BayaCash — Creator + fan password reset migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout (IF NOT EXISTS
-- everywhere). Purely additive per DEPLOY_SAFETY.md.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_admin_role_and_reset_migration.sql gave admins a self-serve
-- password reset. Creators (routes/auth.js) and fans (routes/fans.js) had
-- no recovery path at all if they forgot a password — the only way back in
-- was contacting support out-of-band. This extends the exact same
-- hashed-code / single-active-code / capped-attempts shape to both.
--
-- FAN PASSWORD RESET ALSO DOUBLES AS EMAIL RE-PROOF
-- ─────────────────────────────────────────────────────────────────────────
-- See schema_fan_email_verification_migration.sql: a fan's email isn't
-- trusted until they enter a code sent to it. Successfully completing a
-- password reset is that same proof — the code was emailed to the address
-- on file and the right person entered it — so POST /api/fans/reset-password
-- also marks the account verified if it wasn't already (routes/fans.js).
-- This is what closes the account-squatting trade-off noted in that
-- migration: if someone registers an account with a victim's email but
-- never verifies it, the real owner can still reclaim it end-to-end via
-- forgot-password → reset-password, without needing a separate
-- unverified-account cleanup job.

CREATE TABLE IF NOT EXISTS creator_password_resets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id  UUID REFERENCES creators(id) NOT NULL,

    -- Only the hash is stored — same reasoning as creators.password_hash
    -- and every other *_password_resets/otp table. A code is only ever
    -- compared, never read back out.
    code_hash   TEXT NOT NULL,

    attempts    INT NOT NULL DEFAULT 0,
    consumed    BOOLEAN NOT NULL DEFAULT false,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_creator_password_resets_active
  ON creator_password_resets(creator_id)
  WHERE consumed = false;

CREATE TABLE IF NOT EXISTS fan_password_resets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fan_id      UUID REFERENCES fans(id) NOT NULL,

    code_hash   TEXT NOT NULL,

    attempts    INT NOT NULL DEFAULT 0,
    consumed    BOOLEAN NOT NULL DEFAULT false,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fan_password_resets_active
  ON fan_password_resets(fan_id)
  WHERE consumed = false;
