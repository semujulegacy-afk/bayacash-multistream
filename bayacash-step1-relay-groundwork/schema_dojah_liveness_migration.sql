-- BayaCash — Dojah Liveness + Selfie/ID Face Match migration
-- Run ONCE against an existing (already-deployed) BayaCash database, AFTER
-- schema_dojah_document_analysis_migration.sql.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_dojah_document_analysis_migration.sql's analyzeDocument() confirms
-- an ID DOCUMENT looks authentic, but says nothing about whether the person
-- submitting it is who they claim to be, or even a real person physically
-- present at submission time — a photo of a photo, or someone else's ID
-- entirely, still "passes" a document-authenticity check. This migration
-- adds storage for two more Dojah products that close that gap, both
-- confirmed against Dojah's current published API reference — see
-- services/providers/dojah.js checkLiveness() and verifySelfieWithId() for
-- the integration and the full doc citations:
--   Liveness Check              — https://docs.dojah.io/docs/biometrics/liveness-check
--   Selfie Photo ID Verification — https://docs.dojah.io/docs/globalverification/selfie-photo-id
--
-- These run ALONGSIDE whichever primary check already ran (government-ID
-- lookup or document analysis) whenever a creator submits BOTH an ID photo
-- and a selfie — they're an additive biometric layer, not a replacement for
-- kyc_check_method's existing 'dojah_lookup' / 'dojah_document' values, so
-- no change to that column or its CHECK constraint is needed here.
--
-- WHAT'S DELIBERATELY NOT HERE: a column to store the submitted selfie
-- itself, for the exact same reason schema_dojah_document_analysis_migration.sql
-- doesn't store the ID photo — sent to Dojah, the extracted result is
-- recorded below, the raw image is discarded once the request completes.
--
-- WHAT'S DELIBERATELY NOT HERE (2): neither of these checks auto-verifies
-- or auto-rejects KYC on its own, same posture as document analysis and for
-- the same reason (see the header comment above checkLiveness() /
-- verifySelfieWithId() in dojah.js) — so there's no new kyc_status
-- transition logic riding on this migration, only richer data for whoever
-- reviews the submission.

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_liveness_outcome TEXT;

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_liveness_probability NUMERIC;

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_face_detected BOOLEAN;

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_selfie_match_outcome TEXT;

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_selfie_match_confidence NUMERIC;

-- NULL means "no name was sent to compare" (submittedFullName didn't split
-- into at least first+last, or the biometric check didn't run at all) —
-- distinct from false ("compared, and it didn't match"). Same three-state
-- convention as kyc_dojah_official_name being null vs. present.
ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_selfie_name_match BOOLEAN;

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS kyc_dojah_biometric_checked_at TIMESTAMPTZ;
