-- schema_widget_kyc_expiry_migration.sql
--
-- Supports services/widgetKycExpiryMonitor.js — see that file's header for
-- the problem this solves: schema_dojah_widget_kyc_migration.sql's
-- kyc_widget_status starts life as 'Ongoing' (db.js createWidgetKycReference)
-- and, if the creator opens the widget and never finishes AND Dojah never
-- sends a webhook AND the creator never reopens GET /kyc/widget/status,
-- simply stays 'Ongoing' forever. No column changes are needed for this —
-- kyc_widget_status is already free text (no CHECK constraint) and already
-- uses Dojah's own vocabulary, which includes 'Abandoned' as one of the
-- five verification_status values (see that migration's comment on the
-- kyc_widget_status column). The monitor reuses that exact term rather
-- than inventing a new one, so a widget session Dojah itself calls
-- "Abandoned" and one we time out locally read the same way everywhere
-- they're displayed (admin.html, GET /kyc/widget/status, etc).
--
-- This migration only adds the index the monitor's sweep needs. Without
-- it, "find every creator stuck at kyc_widget_status = 'Ongoing' past the
-- timeout" would be a sequential scan of the whole creators table on every
-- run. Partial (WHERE kyc_widget_status = 'Ongoing') so it stays small —
-- most creators either never started a widget session or have long since
-- resolved to Completed/Failed/Abandoned/Rejected-and-resubmitted, none of
-- which this index needs to cover.
--
-- Purely additive — safe to run against a live database with no downtime,
-- per DEPLOY_SAFETY.md's existing convention.

CREATE INDEX IF NOT EXISTS idx_creators_kyc_widget_ongoing_created_at
  ON creators (kyc_widget_created_at)
  WHERE kyc_widget_status = 'Ongoing';
