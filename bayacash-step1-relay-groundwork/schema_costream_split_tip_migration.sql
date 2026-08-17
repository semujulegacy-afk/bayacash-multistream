-- BayaCash — Co-stream split tips migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Lets two creators co-stream together and split a single fan tip between
-- them, at a fan-adjustable percentage (default 50/50). See:
--   services/feeEngine.js   (splitInboundQuote)
--   services/db.js          (co_streams CRUD, getSplitSiblings)
--   routes/costream.js      (invite / accept / revoke a co-stream)
--   routes/checkout.js      (/co/:slug/... fan-facing split checkout)
--   routes/webhooks.js      (creditCreatorIfNeeded mirrors the credit onto
--                            the sibling row once the real charge confirms)
--
-- HOW A SPLIT TIP WORKS
-- ═══════════════════════════════════════════════════════════════════════════
-- The fan is charged ONCE, by ONE provider, against ONE of the two creators
-- (creator "A" — whoever created the co-stream invite). That single charge
-- creates TWO ordinary 'tip' rows in `transactions`, sharing a
-- `split_group_id`:
--   • Row A: carries the real provider_ref, gets the real webhook.
--   • Row B: pending, no provider_ref of its own — mirrored to 'success'
--            by creditCreatorIfNeeded() the moment row A's webhook confirms.
-- Each row's tip_amount / platform_fee / creator_receives already hold THAT
-- creator's own share (not the full tip) — so hold periods, balance
-- credits, leaderboard entries, payouts, and the OBS overlay all treat a
-- split row as a completely ordinary tip. No other table or route needed to
-- change.

-- ── Co-stream pairings ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS co_streams (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug                TEXT UNIQUE NOT NULL,     -- public URL slug, e.g. /co/abcd1234
    creator_a_id        UUID REFERENCES creators(id) NOT NULL, -- invited the co-stream
    creator_b_id        UUID REFERENCES creators(id) NOT NULL, -- invited partner
    status              TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'active', 'revoked')),

    created_at          TIMESTAMPTZ DEFAULT now(),
    accepted_at         TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ DEFAULT now(),

    CONSTRAINT chk_costream_distinct_creators CHECK (creator_a_id <> creator_b_id)
);

CREATE INDEX IF NOT EXISTS idx_costreams_creator_a ON co_streams(creator_a_id);
CREATE INDEX IF NOT EXISTS idx_costreams_creator_b ON co_streams(creator_b_id);

-- Only one PENDING-or-ACTIVE pairing between the same two creators at a
-- time — a creator can't spam a partner with duplicate invites, and can't
-- have two simultaneously-active co-streams with the same partner. Past
-- revoked pairings are unlimited (they just don't count toward this index).
-- LEAST/GREATEST make the pair order-independent so A-invites-B and
-- B-invites-A can't both slip through as "different" pairs.
CREATE UNIQUE INDEX IF NOT EXISTS idx_costreams_unique_active_pair
  ON co_streams (LEAST(creator_a_id, creator_b_id), GREATEST(creator_a_id, creator_b_id))
  WHERE status IN ('pending', 'active');

-- ── Split columns on transactions ─────────────────────────────────────────
-- All NULL for every ordinary (non-split) tip and every withdrawal — a
-- split tip is still just two rows of type='tip', so no change was needed
-- to the existing chk_tip_fields constraint.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS split_group_id UUID;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS split_role TEXT
  CHECK (split_role IN ('A', 'B'));
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS split_percent NUMERIC(5,2)
  CHECK (split_percent IS NULL OR (split_percent > 0 AND split_percent < 100));
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS split_partner_username TEXT;

-- Fast "find my sibling row(s)" lookup — creditCreatorIfNeeded() does this
-- exactly once per split tip credit event, but it's on the hot money path.
CREATE INDEX IF NOT EXISTS idx_transactions_split_group ON transactions(split_group_id)
  WHERE split_group_id IS NOT NULL;
