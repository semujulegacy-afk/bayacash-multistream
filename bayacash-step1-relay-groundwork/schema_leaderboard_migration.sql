-- BayaCash — Top tippers leaderboard migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Adds an optional display name a fan can type at checkout
-- (routes/checkout.js, middleware/validate.js's payerName sanitization),
-- stored per-transaction so services/db.js's getLeaderboard() can aggregate
-- "top tippers this month/all-time" without touching any other table.
--
-- This is DELIBERATELY separate from payer_email — email is collected for
-- receipts and is never shown publicly; payer_name is the opposite: it only
-- exists to be shown publicly (leaderboard, and potentially future on-stream
-- "X just tipped!" alerts), so it's never validated as a real identity and
-- has no format requirements beyond a length cap.
--
-- No new table needed — the leaderboard is a GROUP BY query straight over
-- the existing `transactions` table (see getLeaderboard() in services/db.js
-- for the full query and its documented scope/limitations).

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payer_name TEXT;

-- Supports the leaderboard's GROUP BY / SUM aggregation: "this creator's
-- credited tips, optionally within a date range" is exactly what
-- getLeaderboard() filters and sums over. credited is included in the index
-- (rather than a separate partial index) since every leaderboard query
-- filters on it and it has low cardinality, so it costs little as a
-- leading/trailing index column but saves a heap lookup per matching row.
CREATE INDEX IF NOT EXISTS idx_transactions_leaderboard
  ON transactions(creator_id, type, credited, created_at)
  WHERE type = 'tip';
