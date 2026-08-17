-- BayaCash — Tip goals migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / CREATE TABLE IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Lets a creator set a fundraising-style goal ("$500 for a new mic") that
-- fills up live on their OBS overlay as fiat tips land — see services/db.js
-- (createGoal/getActiveGoal/incrementGoalProgress), routes/goals.js, and
-- the progress bar in routes/overlay.js's buildOverlayWidget().
--
-- SCOPE: fiat tips only, at credit time (routes/webhooks.js
-- creditCreatorIfNeeded). Crypto tips do not currently increment a goal —
-- they credit via a separate path (creditCryptoSplitAndMarkTx) in a
-- different currency, and converting that into the goal's fiat currency
-- would need a live FX call on every crypto tip. Left out of this first
-- pass; revisit if creators actually want crypto tips to count.
--
-- ONE ACTIVE GOAL PER CREATOR, enforced by the database, not just app code:
-- the partial unique index below makes it impossible for two 'active' rows
-- to exist for the same creator even under concurrent requests — a second
-- POST /api/goals while one is already active fails the INSERT with a
-- 23505 (unique_violation), same pattern services/db.js already relies on
-- for idempotency_key.

CREATE TABLE IF NOT EXISTS tip_goals (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    goal_id         TEXT UNIQUE NOT NULL,   -- app-generated public ID, e.g. goal_xxx
    creator_id      UUID REFERENCES creators(id) NOT NULL,

    label           TEXT NOT NULL,
    target_amount   NUMERIC(18,2) NOT NULL CHECK (target_amount > 0),
    current_amount  NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (current_amount >= 0),
    currency        TEXT NOT NULL,

    status          TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'completed', 'cancelled')),

    created_at      TIMESTAMPTZ DEFAULT now(),
    completed_at    TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ DEFAULT now()
);

-- The actual "one active goal per creator" enforcement — a plain UNIQUE on
-- creator_id would forbid a creator from ever having a second goal in their
-- history at all. Scoping the index to WHERE status = 'active' means past
-- completed/cancelled goals are unlimited, but only one row can be 'active'
-- for a given creator at any moment.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_goal_per_creator
  ON tip_goals(creator_id) WHERE status = 'active';

-- Supports "this creator's goal history" queries (GET /api/goals/:username/history,
-- if that's ever added) without a full table scan.
CREATE INDEX IF NOT EXISTS idx_tip_goals_creator ON tip_goals(creator_id, created_at DESC);
