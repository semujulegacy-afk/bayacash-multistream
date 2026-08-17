-- BayaCash — Gift catalog migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- The gift catalog (public/checkout.html's GIFT_CATALOG, mirrored by
-- public/gifts-app/src/lib/gifts.ts) existed only on the frontend. A gift
-- tip was sent to POST /api/checkout/process-tip as a plain `amount` number
-- computed client-side (gift.multiplier × baseUnit) — the backend had no
-- concept of "gifts" at all, just tips. Two consequences:
--
--   1. SECURITY: the price was never re-validated server-side, so a tampered
--      `amount` in the request body would pay less than the real gift price
--      while the UI still played the expensive gift's animation. Fixed by
--      services/giftCatalog.js becoming the single source of truth for
--      pricing, enforced in routes/checkout.js regardless of what the
--      client sends.
--
--   2. NO DATA: even at the correct price, nothing recorded which gift
--      (if any) a tip corresponded to — no way to build "top gift" stats,
--      a fan leaderboard broken down by gift, or show "sent a Phoenix!" on
--      the stream overlay instead of a generic tip amount. This migration
--      adds that.
--
-- gift_id/gift_name are nullable and ONLY ever set on 'tip' rows where the
-- fan actually selected a gift (as opposed to a free-form custom tip) —
-- see chk_gift_fields below, mirroring the existing chk_tip_fields pattern.

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS gift_id   TEXT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS gift_name TEXT;

-- A gift can only ever appear on a 'tip' row, never a 'withdrawal' row —
-- same enforcement style as the existing chk_tip_fields constraint, so a
-- bug that somehow tried to attach a gift to a withdrawal is rejected by
-- the database itself, not just application code.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_gift_only_on_tip'
  ) THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_gift_only_on_tip CHECK (
      gift_id IS NULL OR type = 'tip'
    );
  END IF;
END $$;

-- Supports "top gifts for creator X" / gift-breakdown analytics queries
-- without a full table scan, same reasoning as idx_transactions_hold_release:
-- cheap today, stays cheap as the table grows, because it only indexes rows
-- that actually have a gift (most tips will still be gift-less custom
-- amounts, at least until product decides otherwise).
CREATE INDEX IF NOT EXISTS idx_transactions_gift
  ON transactions(creator_id, gift_id)
  WHERE gift_id IS NOT NULL;
