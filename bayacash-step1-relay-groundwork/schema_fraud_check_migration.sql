-- BayaCash — Fraud / velocity check migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / CREATE TABLE IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Before this, nothing in the codebase screened a tip attempt for abuse
-- patterns before money moved — the only limits were the generic per-IP
-- request-rate limiter in server.js (checkoutLimiter: 30 req/min), which
-- caps raw request volume but has no idea whether those 30 requests are one
-- fan retrying a flaky connection or a script card-testing stolen numbers
-- against 20 different creators.
--
-- This table is an append-only log of every POST /api/checkout/process-tip
-- attempt — allowed, flagged, or blocked — written by
-- services/fraudCheck.js. It exists as its own table (not a column on
-- `transactions`) because a BLOCKED attempt never reaches
-- db.addTransaction() at all — there is no transaction row for it to live
-- on. Logging blocked/flagged attempts here, not just successful ones, is
-- the entire point: it's what lets an admin later see "this IP tried 40
-- times and we stopped 37 of them" instead of just seeing the 3 that got
-- through.
--
-- Nothing here ever mutates a balance or a transaction — this is a
-- read/append log services/fraudCheck.js consults BEFORE routes/checkout.js
-- calls db.addTransaction(), same position in the flow as the request-rate
-- limiter, just with actual pattern awareness instead of a flat counter.

CREATE TABLE IF NOT EXISTS fraud_tip_attempts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Who/what made the attempt. All three are nullable independently —
    -- payer_email/payer_phone are optional fields on the tip request itself
    -- (see middleware/validate.js validateTipRequest), so a fully anonymous
    -- card tip with no email or phone still gets an ip-only row.
    ip              TEXT,
    payer_email     TEXT,
    payer_phone     TEXT,

    -- Which creator was being tipped, and how much — creator_id is
    -- nullable because a request for an unknown username never resolves to
    -- a creator row at all (routes/checkout.js 404s before the fraud check
    -- ever runs), but the attempt itself is still worth keeping.
    creator_id      UUID REFERENCES creators(id),
    amount          NUMERIC(18,2),
    currency        TEXT,
    payment_method  TEXT,

    -- 'allowed'  — passed every check, proceeded to db.addTransaction()
    -- 'flagged'  — passed but tripped a soft signal; proceeded anyway,
    --              surfaced to admins for manual review
    -- 'blocked'  — hard velocity limit tripped; routes/checkout.js returned
    --              429 and never called db.addTransaction() or any provider
    outcome         TEXT NOT NULL CHECK (outcome IN ('allowed', 'flagged', 'blocked')),
    reason          TEXT,   -- which rule fired, e.g. 'ip_short_window' — see services/fraudCheck.js

    created_at      TIMESTAMPTZ DEFAULT now()
);

-- Every rule in services/fraudCheck.js is a "how many rows for this
-- ip/contact/creator in the last N minutes" query — these are exactly the
-- indexes those queries need. Without them this table would force a
-- sequential scan on every single tip attempt once it has any real volume,
-- which is the opposite of what a pre-charge check should cost.
CREATE INDEX IF NOT EXISTS idx_fraud_attempts_ip_created
  ON fraud_tip_attempts(ip, created_at DESC) WHERE ip IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fraud_attempts_email_created
  ON fraud_tip_attempts(payer_email, created_at DESC) WHERE payer_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fraud_attempts_phone_created
  ON fraud_tip_attempts(payer_phone, created_at DESC) WHERE payer_phone IS NOT NULL;

-- Supports GET /api/admin/fraud/attempts (admin review list, filterable by
-- creator) without a full table scan.
CREATE INDEX IF NOT EXISTS idx_fraud_attempts_creator_created
  ON fraud_tip_attempts(creator_id, created_at DESC) WHERE creator_id IS NOT NULL;

-- Supports the admin "show me what we flagged/blocked recently" view —
-- the common case is filtering OUT 'allowed' rows, which are the vast
-- majority of this table once real traffic accumulates.
CREATE INDEX IF NOT EXISTS idx_fraud_attempts_outcome_created
  ON fraud_tip_attempts(outcome, created_at DESC) WHERE outcome != 'allowed';
