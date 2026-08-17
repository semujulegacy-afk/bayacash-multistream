-- BayaCash — Hold-release scheduler index migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — schema.sql already includes this index,
-- so this file is a no-op there (IF NOT EXISTS guards it).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- services/holdRelease.js runs an automatic sweep every 15 minutes for the
-- entire life of the server process, querying for held tips whose hold has
-- matured. Without an index scoped to that query, Postgres has to scan the
-- whole transactions table to answer it — cheap today with a handful of
-- rows, but it gets slower and heavier every single sweep as real tips
-- accumulate over weeks of production traffic. This is exactly the kind of
-- thing that looks fine in testing and only shows up as degraded
-- performance / timeouts / higher DB load after the app has been live for
-- a while.
--
-- This index keeps that query cheap regardless of table size: it's a
-- PARTIAL index, so it only ever contains held-and-not-yet-released rows
-- (most transactions are never held, and rows drop out of the index the
-- moment they're marked released) — it stays small permanently, not just
-- at launch.

CREATE INDEX IF NOT EXISTS idx_transactions_hold_release
  ON transactions(hold_release_at)
  WHERE held = true AND hold_released = false;
