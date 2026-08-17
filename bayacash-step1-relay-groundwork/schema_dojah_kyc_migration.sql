-- BayaCash — Smile ID → Dojah automated KYC check migration
-- Run ONCE against an existing (already-deployed) BayaCash database, AFTER
-- schema_smile_id_kyc_migration.sql.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_smile_id_kyc_migration.sql wired up automated Enhanced KYC via
-- Smile ID. This migration switches the vendor to Dojah
-- (services/providers/dojah.js) and renames the tracking columns to match.
-- It does NOT change the KYC decision workflow itself — still auto-verify /
-- auto-reject / leave-pending-for-a-human exactly as before, just backed by
-- a different vendor's response shape.
--
-- Two columns from the Smile ID migration have no Dojah equivalent and are
-- dropped rather than renamed:
--   kyc_smile_job_id    — Smile ID's per-attempt SmileJobID for correlating
--                         with its dashboard/logs. Dojah's per-country
--                         government-data-lookup endpoints used here don't
--                         return a comparable reference id (unlike Dojah's
--                         separate widget/EasyOnboard verification flow,
--                         which does — but that's not what's integrated).
--   kyc_smile_result_text — Smile ID's human-readable ResultText. Dojah has
--                         no equivalent result-code system; its errors are
--                         a plain {"error": "..."} message on a non-2xx
--                         status, tracked instead as kyc_dojah_error_message.
--
-- kyc_smile_result_code (Smile ID's numeric ResultCode, e.g. "1012") becomes
-- kyc_dojah_outcome, storing the same kind of thing in different terms:
-- Dojah has no result-code system, so services/providers/dojah.js classifies
-- each check into 'valid' | 'not_found' | 'invalid_format' | 'transient_error'
-- | 'unknown' from the HTTP response, and that string is what's stored here.

-- Preserve existing data before the CHECK constraint below gets stricter.
UPDATE creators SET kyc_check_method = 'dojah' WHERE kyc_check_method = 'smile_id';

ALTER TABLE creators
    DROP CONSTRAINT IF EXISTS creators_kyc_check_method_check;

ALTER TABLE creators
    ADD CONSTRAINT creators_kyc_check_method_check
        CHECK (kyc_check_method IN ('manual', 'dojah'));

ALTER TABLE creators
    RENAME COLUMN kyc_smile_official_name TO kyc_dojah_official_name;
ALTER TABLE creators
    RENAME COLUMN kyc_smile_name_match TO kyc_dojah_name_match;
ALTER TABLE creators
    RENAME COLUMN kyc_smile_raw_response TO kyc_dojah_raw_response;
ALTER TABLE creators
    RENAME COLUMN kyc_smile_checked_at TO kyc_dojah_checked_at;
ALTER TABLE creators
    RENAME COLUMN kyc_smile_result_code TO kyc_dojah_outcome;
ALTER TABLE creators
    RENAME COLUMN kyc_smile_result_text TO kyc_dojah_error_message;

ALTER TABLE creators
    DROP COLUMN IF EXISTS kyc_smile_job_id;

-- Postgres tracks indexed columns internally, so the RENAME COLUMN above
-- already updated this index's definition to point at kyc_dojah_checked_at
-- — this just renames the index itself to match.
ALTER INDEX IF EXISTS idx_creators_kyc_smile_checked
    RENAME TO idx_creators_kyc_dojah_checked;

-- UPDATE: the ENDPOINT_MAP lookup above only ever covered 7 countries.
-- schema_dojah_document_analysis_migration.sql adds a second automated
-- path (Dojah Document Analysis) for every other country, and splits this
-- migration's 'dojah' kyc_check_method value into 'dojah_lookup' /
-- 'dojah_document' so the two are distinguishable.
