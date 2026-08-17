-- BayaCash — Dispute queue monitor index migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- idx_dispute_queue_open (schema_dispute_queue_migration.sql) already
-- covers "every active dispute, oldest first" for the admin queue view —
-- but it's keyed on opened_at, not respond_by. services/disputeQueueMonitor.js
-- runs an hourly sweep filtering and ordering by respond_by (the provider's
-- evidence-submission deadline) to find disputes at risk of an automatic
-- loss from a missed deadline — a different access pattern than "oldest
-- open dispute first". Same reasoning as
-- schema_withdrawal_sla_index_migration.sql: without an index shaped for
-- this specific query, Postgres has to scan every active dispute row on
-- every hourly sweep.
--
-- Partial + on respond_by only: rows with no known deadline (respond_by
-- IS NULL, which the schema comment notes is a real, unremarkable case)
-- are never queried by this monitor and so are correctly excluded from
-- the index. A dispute drops out once resolved (won/lost), keeping this
-- small permanently rather than growing with dispute_queue as a whole.

CREATE INDEX IF NOT EXISTS idx_dispute_queue_respond_by
  ON dispute_queue(respond_by)
  WHERE status IN ('open', 'needs_response', 'under_review') AND respond_by IS NOT NULL;
