-- BayaCash — Scheduled / recurring payouts migration
-- Idempotent: safe to run on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Lets a creator set up automatic withdrawals instead of manually hitting
-- POST /api/payouts/withdraw every time. Two modes:
--   'cadence'   — pay out automatically every N days (weekly/biweekly/monthly),
--                 whatever the balance is at that moment.
--   'threshold' — pay out automatically the moment balance crosses a
--                 creator-chosen minimum amount.
-- A schedule reuses the creator's already-configured payout destination
-- (creators.payout_handle etc.) and does NOT require the withdrawal PIN at
-- run time — the PIN was already verified when the schedule itself was
-- created/updated (POST /api/payouts/schedule, behind verifyToken same as
-- every other payout route), same trust model as payout-destination OTP
-- changes not needing re-verification on every subsequent tip.
--
-- One schedule per creator (a creator either wants auto-payout or doesn't —
-- multiple concurrent schedules would just race each other for the same
-- balance). Enforced with a plain UNIQUE on creator_id.

CREATE TABLE IF NOT EXISTS payout_schedules (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    schedule_id          TEXT UNIQUE NOT NULL,   -- app-generated public ID, e.g. sched_xxx
    creator_id           UUID UNIQUE REFERENCES creators(id) NOT NULL,

    mode                 TEXT NOT NULL CHECK (mode IN ('cadence', 'threshold')),
    cadence              TEXT CHECK (cadence IN ('weekly', 'biweekly', 'monthly')),
    min_amount           NUMERIC(18,2) CHECK (min_amount IS NULL OR min_amount > 0),

    active               BOOLEAN NOT NULL DEFAULT true,
    paused_reason        TEXT,

    next_run_at          TIMESTAMPTZ,   -- cadence mode only; null for threshold mode
    last_run_at          TIMESTAMPTZ,
    last_status          TEXT,          -- 'success' | 'skipped_low_balance' | 'skipped_kyc' | 'failed'
    last_transaction_id  TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,

    created_at           TIMESTAMPTZ DEFAULT now(),
    updated_at           TIMESTAMPTZ DEFAULT now(),

    CONSTRAINT chk_cadence_mode_has_cadence
        CHECK (mode != 'cadence' OR cadence IS NOT NULL),
    CONSTRAINT chk_threshold_mode_has_amount
        CHECK (mode != 'threshold' OR min_amount IS NOT NULL)
);

-- Scheduler sweep query: find cadence schedules due right now.
CREATE INDEX IF NOT EXISTS idx_payout_schedules_due
  ON payout_schedules(next_run_at) WHERE active = true AND mode = 'cadence';

-- Scheduler sweep query: find active threshold schedules (balance checked
-- against the live creators.balance at sweep time, not stored here).
CREATE INDEX IF NOT EXISTS idx_payout_schedules_threshold_active
  ON payout_schedules(creator_id) WHERE active = true AND mode = 'threshold';

-- After 5 consecutive automatic failures (bad destination, KYC block that
-- never got resolved, etc.) the scheduler auto-pauses the schedule rather
-- than retrying forever — same "don't hammer a broken config" reasoning as
-- services/creatorWebhooks.js's auto-disable-after-10-dead-letters.
-- Enforced in application code (services/scheduledPayouts.js), not here.
