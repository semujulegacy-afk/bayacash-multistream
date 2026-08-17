-- BayaCash — Admin users migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / CREATE TABLE IF NOT EXISTS). Purely additive per
-- DEPLOY_SAFETY.md — no existing column is touched, so this ships without
-- any coordinated deploy step.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- routes/admin.js was gated by a single shared ADMIN_SECRET_TOKEN — see
-- schema_admin_audit_migration.sql's comment on why that meant no admin
-- action could be attributed to a real person, only whatever the caller
-- self-reported in X-Admin-Actor. This table is the "upgrade to populating
-- `actor` more precisely" that comment anticipated.
--
-- The master ADMIN_SECRET_TOKEN keeps working (middleware/adminAuth.js
-- accepts it alongside a per-admin JWT) — it's the bootstrap/break-glass
-- path for before any admin_users row exists, or if the JWT signing key
-- ever needs to be rotated out from under a compromised admin session.

CREATE TABLE IF NOT EXISTS admin_users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,

    -- Deactivating (not deleting) preserves the row for admin_audit_log
    -- attribution history — a deactivated admin's past actions should
    -- still resolve to a name, not disappear.
    active        BOOLEAN NOT NULL DEFAULT true,

    created_at    TIMESTAMPTZ DEFAULT now(),
    last_login_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_admin_users_username ON admin_users(username);
