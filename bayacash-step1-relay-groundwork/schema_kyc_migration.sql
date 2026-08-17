-- BayaCash — Creator KYC / identity verification migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Today a creator can register, configure a payout destination, and cash
-- out real money without BayaCash ever confirming who they are. Given the
-- provider mix here (PawaPay mobile money across 20 African countries,
-- Paystack, Stripe, crypto via NOWPayments) that's a regulatory exposure
-- that gets more expensive to retrofit the more volume flows through it.
--
-- This migration adds a lightweight identity-verification gate: a creator
-- must submit basic ID info and have it approved by an admin before their
-- FIRST payout goes out. It intentionally does NOT integrate a third-party
-- ID-verification vendor (Persona, Onfido, Smile Identity, etc) — that's a
-- follow-up. This is the minimum schema/workflow needed to (a) stop
-- anonymous payouts today and (b) not paint the eventual vendor
-- integration into a corner (kyc_status / kyc_reviewed_at are exactly what
-- a webhook-driven vendor integration would also need to set).
--
-- gen_random_uuid() already enabled by schema.sql's pgcrypto extension.

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_status         TEXT NOT NULL DEFAULT 'unverified'
        CHECK (kyc_status IN ('unverified', 'pending', 'verified', 'rejected')),

    -- What the creator submitted. Deliberately minimal — no document
    -- upload support in this environment; this is a name+ID-number
    -- attestation an admin manually checks, not automated document OCR.
    ADD COLUMN IF NOT EXISTS kyc_full_name       TEXT,
    ADD COLUMN IF NOT EXISTS kyc_id_type         TEXT, -- e.g. 'national_id', 'passport', 'drivers_license'
    ADD COLUMN IF NOT EXISTS kyc_id_number       TEXT,
    ADD COLUMN IF NOT EXISTS kyc_country         TEXT, -- country that issued the ID (may differ from creators.country)

    ADD COLUMN IF NOT EXISTS kyc_submitted_at    TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS kyc_reviewed_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS kyc_reviewer        TEXT, -- self-reported admin actor, same convention as admin_audit_log.actor
    ADD COLUMN IF NOT EXISTS kyc_reviewer_note   TEXT;

-- Admin's "who's waiting on me" queue is exactly "status = pending, oldest
-- first" — index that directly rather than scanning every creator row.
CREATE INDEX IF NOT EXISTS idx_creators_kyc_pending
    ON creators(kyc_submitted_at)
    WHERE kyc_status = 'pending';

-- UPDATE: the "follow-up" mentioned above has landed — see
-- schema_dojah_kyc_migration.sql and services/providers/dojah.js (originally
-- built against Smile ID, per schema_smile_id_kyc_migration.sql, then
-- switched to Dojah). Submissions for the countries/ID types the vendor
-- documents lookup coverage for are now auto-verified or auto-rejected in
-- real time; every other submission still lands in the exact manual queue
-- described below.
--
-- NOTE ON ENFORCEMENT: the gate itself lives in application code
-- (routes/payouts.js — both the fiat /withdraw and /crypto-withdraw
-- routes reject with 403 unless kyc_status = 'verified'), not a DB
-- constraint, because "before a creator's FIRST payout" is a business
-- rule about transaction history, not something a CHECK constraint on
-- the creators row alone can express.
