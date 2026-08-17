-- BayaCash — Webhook event replay migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- webhook_delivery_queue (schema_creator_webhooks_migration.sql) previously
-- only ever gained a row when the FIRST delivery attempt failed —
-- services/creatorWebhooks.js#dispatchEvent only called db.enqueueWebhookDelivery
-- inside its catch block. A successful immediate delivery left no record
-- at all, which meant GET /api/creator-webhooks/deliveries under-reported
-- history, and there was nothing for a creator to replay after fixing a bug
-- on their own endpoint. dispatchEvent now records every attempt — success
-- or failure — so the deliveries list is a complete history and any past
-- event can be replayed with POST /api/creator-webhooks/deliveries/:id/replay.
--
-- replayed_from traces a manually-replayed delivery back to the original
-- row it was replayed from, purely for display ("replay of delivery from
-- Jul 12") — it does not change retry/backoff behavior at all.

ALTER TABLE webhook_delivery_queue ADD COLUMN IF NOT EXISTS replayed_from UUID REFERENCES webhook_delivery_queue(id);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_replayed_from ON webhook_delivery_queue(replayed_from);
