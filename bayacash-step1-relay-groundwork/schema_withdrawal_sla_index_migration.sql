-- BayaCash — Withdrawal SLA monitor index migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- services/withdrawalSlaMonitor.js runs an automatic sweep (every 30
-- minutes, for the life of the server process) querying for pending
-- withdrawals approaching or past their 48h processing SLA
-- (getAtRiskWithdrawals() in services/db.js). Without an index scoped to
-- that query, Postgres has to scan every withdrawal-type row in the
-- transactions table to answer it every single sweep — same failure mode
-- idx_transactions_hold_release (schema_hold_release_index_migration.sql)
-- was added to avoid for the hold-release scheduler: fine today with a
-- handful of rows, progressively slower and heavier every 30 minutes as
-- real withdrawal volume accumulates over weeks of production traffic.
--
-- This is a PARTIAL index — it only ever contains pending withdrawals, so
-- it stays small permanently rather than growing with the whole
-- transactions table. A withdrawal drops out of the index the moment it
-- resolves (succeeded, failed, or picked up by the retry queue), which is
-- exactly the population this query cares about.

CREATE INDEX IF NOT EXISTS idx_transactions_withdrawal_sla
  ON transactions(created_at)
  WHERE type = 'withdrawal' AND status = 'pending';
