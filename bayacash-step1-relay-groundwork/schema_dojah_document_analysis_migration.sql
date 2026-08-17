-- BayaCash — Dojah Document Analysis KYC migration
-- Run ONCE against an existing (already-deployed) BayaCash database, AFTER
-- schema_dojah_kyc_migration.sql.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- services/providers/dojah.js's government-ID lookup (schema_dojah_kyc_migration.sql)
-- only has documented coverage for seven countries: UG, KE, NG, ZA, GH, ZW, AO.
-- Every creator outside that list — which includes EVERY country the
-- MercadoPago (BR/MX/CO/AR/CL/PE) and Xendit (ID/PH/MY/TH/VN/SG) payment
-- rails support — has always fallen straight to manual review, with zero
-- automated check. schema_kyc_migration.sql's original header comment
-- flagged this as deliberate ("no document upload support in this
-- environment ... not automated document OCR") and named it as the
-- follow-up. This migration is that follow-up.
--
-- Dojah's Document Analysis product (/api/v1/document/analysis) OCRs a
-- photo of the ID document itself rather than looking up an ID number in a
-- government database, and documents support across 200 countries — so,
-- unlike the per-country ENDPOINT_MAP lookup, it's usable for any creator
-- regardless of country. See services/providers/dojah.js analyzeDocument()
-- for the integration and — importantly — the note on which parts of that
-- integration are confirmed against Dojah's docs vs. still need confirming
-- against a live sandbox response before this path is enabled in production.
--
-- WHAT'S DELIBERATELY NOT HERE: a column to store the submitted ID photo
-- itself. The image is sent to Dojah, the extracted result is recorded
-- below, and the raw image bytes are discarded once the request completes
-- — same reasoning this codebase already applies to never persisting raw
-- payment-provider secrets or raw webhook bodies longer than needed. This
-- keeps a sensitive PII image out of our database and out of every
-- pg_dump/backup, at the cost of admins not being able to re-view the
-- photo later (they can ask the creator to resubmit if a re-check is ever
-- needed).

-- 'dojah' (renamed from schema_dojah_kyc_migration.sql) covered ONLY the
-- government-ID lookup path. Split it into 'dojah_lookup' (same thing,
-- clearer name) and 'dojah_document' (this migration's new path) so
-- support/admin tooling can tell which automated method actually ran.
UPDATE creators SET kyc_check_method = 'dojah_lookup' WHERE kyc_check_method = 'dojah';

ALTER TABLE creators
    DROP CONSTRAINT IF EXISTS creators_kyc_check_method_check;

ALTER TABLE creators
    ADD CONSTRAINT creators_kyc_check_method_check
        CHECK (kyc_check_method IN ('manual', 'dojah_lookup', 'dojah_document'));

-- The document type Dojah's OCR detected (e.g. "Brazil - National ID (RG)"),
-- distinct from kyc_id_type (what the creator SELECTED when submitting) —
-- a mismatch between the two is itself a useful signal for manual review,
-- surfaced via kyc_dojah_document_name below rather than silently ignored.
ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_document_name TEXT;

-- Every other Dojah result column (kyc_dojah_official_name,
-- kyc_dojah_name_match, kyc_dojah_raw_response, kyc_dojah_checked_at,
-- kyc_dojah_outcome, kyc_dojah_error_message — see
-- schema_dojah_kyc_migration.sql) is reused as-is: generic enough to hold
-- either a lookup result or a document-analysis result, and kyc_check_method
-- already records which one produced it.
