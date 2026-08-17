-- BayaCash — webhook_delivery_queue locking migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- services/webhookDeliveryQueue.js used to find due rows with a plain
-- SELECT (db.listDueWebhookDeliveries — WHERE status = 'pending'), then
-- deliver and mark each one afterward. That's the exact bug
-- schema_payout_retry_migration.sql's 'processing' status + FOR UPDATE
-- SKIP LOCKED claim already fixed for payouts: if BayaCash ever runs more
-- than one server process (which you want, for uptime), two instances'
-- schedulers can wake up in the same window, both SELECT the same due
-- row, and both fire the real outbound HTTP webhook to the creator's own
-- endpoint. Unlike most of this codebase's other in-process monitors,
-- that's an externally-visible duplicate side effect, not just an
-- internal double-write — a creator's integration sees the same
-- tip.received event twice.
--
-- This migration adds the same 'processing' claim state and an
-- updated_at column (so a crashed instance's claimed-but-never-resolved
-- rows can be swept back to 'pending', same as
-- reclaimStuckPayoutRetries()) — see services/db.js's
-- claimDueWebhookDeliveries() / reclaimStuckWebhookDeliveries() and
-- services/webhookDeliveryQueue.js for the scheduler-side change.

-- transactions_status_check-style rename: webhook_delivery_queue_status_check
-- is Postgres's default auto-generated name for an inline column CHECK
-- with no explicit name (same reasoning as schema_refunds_migration.sql).
ALTER TABLE webhook_delivery_queue DROP CONSTRAINT IF EXISTS webhook_delivery_queue_status_check;
ALTER TABLE webhook_delivery_queue ADD CONSTRAINT webhook_delivery_queue_status_check
  CHECK (status IN ('pending', 'processing', 'delivered', 'dead_letter'));

ALTER TABLE webhook_delivery_queue ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Backs reclaimStuckWebhookDeliveries()'s sweep for rows claimed by a
-- process that died mid-delivery (crash, OOM, forced deploy) before
-- resolving them — same shape as idx_payout_retry_due, scoped to the
-- status this query actually filters on so it stays small regardless of
-- how much resolved history accumulates.
CREATE INDEX IF NOT EXISTS idx_webhook_delivery_processing
  ON webhook_delivery_queue(updated_at) WHERE status = 'processing';
