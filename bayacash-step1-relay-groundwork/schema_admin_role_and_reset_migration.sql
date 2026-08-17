-- BayaCash — Admin RBAC + password reset migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS).
-- Purely additive per DEPLOY_SAFETY.md — no existing column is touched.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Two gaps left over from schema_admin_users_migration.sql, now that
-- per-admin logins are the normal path rather than everyone sharing
-- ADMIN_SECRET_TOKEN:
--
-- 1. No role distinction. Every admin_users row could create/deactivate
--    other admins and withdraw from the crypto platform treasury — a
--    day-to-day reviewer (someone who only needs GET /api/admin/transactions,
--    dispute/KYC review, etc.) had the same blast radius as the person who
--    should actually be able to mint new admins or move platform funds.
--    `role` distinguishes 'admin' (default — day-to-day) from 'superadmin'
--    (admin account management + crypto treasury withdrawals). See
--    middleware/adminAuth.js's requireSuperadmin and its two call sites in
--    routes/admin.js.
--
-- 2. No admin self-serve password reset. A locked-out admin had no path
--    back in except another admin creating them a fresh account, or the
--    master ADMIN_SECRET_TOKEN. This adds an email-a-code flow, the same
--    shape as the existing payout-destination-change OTP
--    (schema_payout_otp_migration.sql) — a 6-digit code, hashed at rest,
--    single active code per admin, capped attempts, capped lifetime.
--    Requires an email on file, hence the new `email` column below.

ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'superadmin'));

-- Nullable — an admin created before this migration, or created without one,
-- simply can't use the self-serve reset flow (POST /forgot-password returns
-- a generic "check your email if an account exists" response either way,
-- so this never leaks which admins have an email on file).
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS email TEXT;

CREATE TABLE IF NOT EXISTS admin_password_resets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_id    UUID REFERENCES admin_users(id) NOT NULL,

    -- Only the hash is stored — same reasoning as admin_users.password_hash
    -- and payout_otp_codes.code_hash. A code is only ever compared, never
    -- read back out.
    code_hash   TEXT NOT NULL,

    attempts    INT NOT NULL DEFAULT 0,
    consumed    BOOLEAN NOT NULL DEFAULT false,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT now()
);

-- Partial index scoped to only the rows that matter for the "does this
-- admin have a pending reset right now" lookup — mirrors
-- idx_payout_otp_active in schema_payout_otp_migration.sql.
CREATE INDEX IF NOT EXISTS idx_admin_password_resets_active
  ON admin_password_resets(admin_id)
  WHERE consumed = false;
