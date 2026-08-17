-- schema_dojah_widget_kyc_migration.sql
--
-- Adds support for Dojah's hosted eKYC Widget (services/providers/dojah.js
-- getWidgetVerificationDetails/parseWidgetNotification/
-- verifyWidgetWebhookSignature, routes/payouts.js GET /kyc/widget/config +
-- GET /kyc/widget/status, routes/webhooks.js POST /api/webhooks/dojah).
--
-- Unlike the government-ID lookup (schema_dojah_kyc_migration.sql, 7
-- countries only) and the document-analysis fallback (never auto-decides —
-- schema_dojah_document_analysis_migration.sql), the widget works the same
-- way for every country: it OCR-extracts the ID's name/DOB directly from
-- the photo instead of depending on a per-country government database, so
-- there is no ENDPOINT_MAP-style country list here at all.
--
-- Purely additive (new nullable columns) — safe to run against a live
-- database with no downtime, per DEPLOY_SAFETY.md's existing convention.
--
-- kyc_check_method already exists as free text (schema_dojah_kyc_migration.sql
-- / schema_dojah_document_analysis_migration.sql) and gains a third value
-- here: 'dojah_widget'. No CHECK constraint added, matching how the
-- 'manual' / 'dojah_lookup' / 'dojah_document' values were introduced.

ALTER TABLE creators
  -- Set when a creator requests a widget session (GET /kyc/widget/config)
  -- and used to correlate an incoming webhook / verification-details
  -- lookup back to this creator. Dojah requires reference_id to be >10
  -- characters; UNIQUE so a stale/replayed reference can't be reattached
  -- to a different creator later.
  ADD COLUMN IF NOT EXISTS kyc_widget_reference_id       TEXT UNIQUE,

  -- Dojah's own top-level verification_status for the whole widget flow:
  -- Ongoing / Completed / Pending / Failed / Abandoned. Distinct from
  -- kyc_status (Bayacash's own unverified/pending/verified/rejected) —
  -- this column is purely a record of what Dojah reported, same
  -- non-decisional contract as kyc_dojah_outcome above.
  ADD COLUMN IF NOT EXISTS kyc_widget_status             TEXT,

  -- OCR-extracted from the submitted ID document image (data.id.data.id_data
  -- in Dojah's response) — this is what makes the widget path work for
  -- every country: no government database required to get a name back.
  ADD COLUMN IF NOT EXISTS kyc_widget_extracted_name     TEXT,
  ADD COLUMN IF NOT EXISTS kyc_widget_extracted_dob      TEXT,
  ADD COLUMN IF NOT EXISTS kyc_widget_document_type      TEXT,
  ADD COLUMN IF NOT EXISTS kyc_widget_document_country   TEXT,

  -- Result of comparing kyc_widget_extracted_name against the creator's
  -- submitted kyc_full_name (dojah.namesLooselyMatch — same helper the
  -- government-ID lookup path already uses).
  ADD COLUMN IF NOT EXISTS kyc_widget_name_match          BOOLEAN,

  -- data.id.status / data.selfie.status from Dojah's response: whether the
  -- document passed Dojah's own authenticity/extraction check, and whether
  -- the liveness + selfie/ID face-match step passed.
  ADD COLUMN IF NOT EXISTS kyc_widget_id_check_passed      BOOLEAN,
  ADD COLUMN IF NOT EXISTS kyc_widget_selfie_check_passed  BOOLEAN,

  -- Full raw webhook/API payload, for support/audit — same pattern as
  -- kyc_dojah_raw_response.
  ADD COLUMN IF NOT EXISTS kyc_widget_raw_notification     JSONB,

  ADD COLUMN IF NOT EXISTS kyc_widget_created_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS kyc_widget_updated_at           TIMESTAMPTZ;

-- Fast lookup from an inbound webhook's reference_id back to the creator —
-- the join every POST /api/webhooks/dojah call needs to make.
CREATE INDEX IF NOT EXISTS idx_creators_kyc_widget_reference_id
  ON creators (kyc_widget_reference_id)
  WHERE kyc_widget_reference_id IS NOT NULL;

-- Widen creators_kyc_check_method_check to allow 'dojah_widget' — same
-- widen-only pattern schema_payout_retry_migration.sql and
-- schema_refunds_migration.sql already used for transactions_status_check.
--
-- This header comment previously (incorrectly) claimed no constraint change
-- was needed here, on the assumption that kyc_check_method was still plain
-- free text. It isn't: schema_dojah_document_analysis_migration.sql added
-- creators_kyc_check_method_check CHECK (kyc_check_method IN ('manual',
-- 'dojah_lookup', 'dojah_document')), and nothing since has widened it.
-- services/db.js's createWidgetKycReference() sets kyc_check_method =
-- 'dojah_widget', which violates that constraint — meaning the very first
-- real GET /api/payouts/kyc/widget/config call would fail with a Postgres
-- check-constraint violation, even though every other part of the widget
-- flow (routes, provider helpers, tests) is otherwise fully wired.
ALTER TABLE creators DROP CONSTRAINT IF EXISTS creators_kyc_check_method_check;
ALTER TABLE creators ADD CONSTRAINT creators_kyc_check_method_check
  CHECK (kyc_check_method IN ('manual', 'dojah_lookup', 'dojah_document', 'dojah_widget'));
