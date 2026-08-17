-- BayaCash — Smile ID automated KYC check tracking migration
-- Run ONCE against an existing (already-deployed) BayaCash database, AFTER
-- schema_kyc_migration.sql.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_kyc_migration.sql shipped the manual KYC workflow and explicitly
-- called out that it did NOT integrate a third-party ID-verification vendor
-- yet. This migration is that follow-up: POST /api/payouts/kyc/submit now
-- also attempts a real-time Enhanced KYC lookup against Smile ID
-- (services/providers/smileid.js) for the countries/ID types Smile ID
-- documents support for. These columns record the outcome of that automated
-- check so admins reviewing the /api/admin/kyc/pending queue can see what
-- Smile ID already told us, instead of re-deriving it, and so every
-- automated decision leaves the same kind of durable trail a human
-- reviewer's decision does (kyc_reviewer / kyc_reviewer_note already cover
-- the human case — these columns are the automated-check equivalent).
--
-- This does NOT replace the manual review workflow. It only:
--   (a) auto-approves (kyc_status -> 'verified') when Smile ID confirms the
--       ID number is valid AND the creator's submitted name reasonably
--       matches the name on file, and
--   (b) auto-rejects (kyc_status -> 'rejected') when Smile ID confirms the
--       ID number does not exist / is malformed.
-- Anything else (unsupported country/ID type, name mismatch, Smile ID
-- outage, account not yet activated for a product) leaves kyc_status at
-- 'pending' exactly as it was before this migration — a human still makes
-- the call, just with more context attached.

ALTER TABLE creators
    -- 'manual' (default — no automated check was attempted/applicable) or
    -- 'smile_id' (an automated Enhanced KYC lookup ran for this submission).
    ADD COLUMN IF NOT EXISTS kyc_check_method        TEXT NOT NULL DEFAULT 'manual'
        CHECK (kyc_check_method IN ('manual', 'smile_id')),

    -- Smile ID's own job reference (SmileJobID) — lets support correlate a
    -- specific check with Smile ID's dashboard/logs if there's a dispute.
    ADD COLUMN IF NOT EXISTS kyc_smile_job_id         TEXT,
    ADD COLUMN IF NOT EXISTS kyc_smile_result_code    TEXT,
    ADD COLUMN IF NOT EXISTS kyc_smile_result_text    TEXT,

    -- The FullName Smile ID's Enhanced KYC response returned from the ID
    -- authority's own records — kept separate from kyc_full_name (what the
    -- creator typed) so a reviewer can see both side by side.
    ADD COLUMN IF NOT EXISTS kyc_smile_official_name  TEXT,

    -- Enhanced KYC only confirms the ID NUMBER is valid — it does not
    -- itself compare the returned name to what the creator typed (see
    -- services/providers/smileid.js namesLooselyMatch()). This column
    -- records OUR OWN name cross-check so a reviewer doesn't have to
    -- eyeball kyc_full_name vs kyc_smile_official_name by hand.
    ADD COLUMN IF NOT EXISTS kyc_smile_name_match      BOOLEAN,

    -- Full raw response, for support/debugging — never rendered to the
    -- creator, admin-only (same convention as transactions.provider_raw
    -- elsewhere in this schema).
    ADD COLUMN IF NOT EXISTS kyc_smile_raw_response    JSONB,

    ADD COLUMN IF NOT EXISTS kyc_smile_checked_at       TIMESTAMPTZ;

-- Admin queue benefits from seeing at a glance which pending submissions
-- already have a Smile ID result attached (name-mismatch or unsupported
-- cases) vs. ones nothing has looked at yet.
CREATE INDEX IF NOT EXISTS idx_creators_kyc_smile_checked
    ON creators(kyc_smile_checked_at)
    WHERE kyc_status = 'pending';
