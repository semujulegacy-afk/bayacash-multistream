-- BayaCash — Admin audit log migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / CREATE TABLE IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- routes/admin.js is protected by a single shared ADMIN_SECRET_TOKEN — there
-- is no per-person login, so there is no way to know FROM THE TOKEN ALONE
-- who took a given action. Before this, the only trace of an admin action
-- like a manual platform-treasury crypto withdrawal
-- (POST /api/admin/crypto/withdraw) was a console.log line — gone the
-- moment logs rotate, and never queryable ("did anyone withdraw BTC last
-- Tuesday?" had no answer short of grepping a hosting provider's log
-- retention window, if it even still had one).
--
-- This table is an append-only log written by services/auditLog.js,
-- covering every admin action that moves money or changes a security-
-- sensitive setting — starting with POST /api/admin/crypto/withdraw. It's
-- deliberately NOT tied to a `admins` table (none exists — see the token
-- comment above); instead it captures whatever the caller identified
-- themselves as (X-Admin-Actor header, defaulting to 'unknown') plus the
-- request IP, so a real accountability trail exists even under a
-- single-shared-secret auth model, and upgrading to per-admin logins later
-- only means populating `actor` more precisely — the table doesn't change.
--
-- Nothing here ever gates or blocks an admin action — see the
-- best-effort-write comment in services/auditLog.js. A logging failure
-- must never be the reason a legitimate withdrawal doesn't go through.

CREATE TABLE IF NOT EXISTS admin_audit_log (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- What happened, e.g. 'crypto_withdraw', 'holds_release_sweep'.
    -- Not a CHECK-constrained enum on purpose — new admin actions should be
    -- auditable without a schema migration for each one.
    action      TEXT NOT NULL,

    -- Best-effort identification of who did this. There is no admins
    -- table (single shared ADMIN_SECRET_TOKEN — see comment above), so
    -- this is whatever the caller sent in X-Admin-Actor, or 'unknown' if
    -- they didn't bother. Not cryptographically verified — this is an
    -- accountability convention, not an auth mechanism.
    actor       TEXT NOT NULL DEFAULT 'unknown',
    ip          TEXT,

    -- 'success' | 'failure' — did the action itself complete. A failed
    -- crypto withdrawal (e.g. NOWPayments rejected it) is still worth a
    -- row: "someone tried to send $4,000 to this wallet and it failed" is
    -- exactly the kind of thing you want in the trail, not just successes.
    outcome     TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),

    -- Action-specific context (amount, coin, destination wallet, error
    -- message, etc.) — a JSONB blob rather than a wide fixed-column table
    -- because different admin actions carry entirely different fields and
    -- new action types shouldn't require a new set of nullable columns.
    detail      JSONB,

    created_at  TIMESTAMPTZ DEFAULT now()
);

-- Supports GET /api/admin/audit-log (the common "show me recent activity"
-- view, optionally filtered to one action type) without a full table scan.
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created
  ON admin_audit_log(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_action_created
  ON admin_audit_log(action, created_at DESC);
