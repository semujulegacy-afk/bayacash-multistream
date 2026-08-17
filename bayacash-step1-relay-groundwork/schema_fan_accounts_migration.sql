-- BayaCash — Fan accounts migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Direct tipping has always been guest/account-free by design — a fan never
-- had to sign up to tip a creator, and that stays true here: this migration
-- adds nothing to the checkout path that's required to complete a tip.
--
-- What was missing was a way for a fan who WANTS one to get an identity:
-- tip history in one place, a leaderboard nickname that persists instead of
-- being retyped every tip, and (later) one place to manage subscriptions.
-- See routes/fans.js for the account itself, and routes/checkout.js for how
-- an already-logged-in fan gets `fan_id` attached automatically at tip time.
--
-- RETROACTIVE LINKING: signing up (or logging in) sweeps every past guest
-- tip/subscription whose payer_email/fan_email matches the account's email
-- and attaches it — see linkFanGuestActivity() in services/db.js. This
-- migration only adds the column the sweep writes into; the sweep itself
-- is application code, not a trigger, so it only runs when a fan actually
-- signs in — it will never silently reassign a transaction on its own.

CREATE TABLE IF NOT EXISTS fans (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,

    -- Optional, fan-chosen. Auto-fills payer_name at checkout when a fan is
    -- logged in (still overridable per tip) and is the identity that will
    -- back the future per-creator leaderboard nickname feature — this
    -- migration does not itself change how the leaderboard renders.
    display_name  TEXT,

    created_at    TIMESTAMPTZ DEFAULT now(),
    updated_at    TIMESTAMPTZ DEFAULT now(),
    last_login_at TIMESTAMPTZ
);

-- Nullable on both tables — the overwhelming majority of rows will stay
-- guest (fan_id IS NULL) forever, exactly as they do today. Never written
-- to at checkout time unless a fan is actually logged in; never backfilled
-- except by the explicit linking sweep in services/db.js.
ALTER TABLE transactions  ADD COLUMN IF NOT EXISTS fan_id UUID REFERENCES fans(id);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS fan_id UUID REFERENCES fans(id);

-- Partial indexes — scoped to only the (comparatively rare) linked rows,
-- since "give me this fan's tip history" is the query these exist for.
CREATE INDEX IF NOT EXISTS idx_transactions_fan_id
  ON transactions(fan_id, created_at DESC)
  WHERE fan_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_subscriptions_fan_id
  ON subscriptions(fan_id)
  WHERE fan_id IS NOT NULL;
