-- BayaCash — Crypto extension migration
-- Run ONCE against an existing BayaCash database to add crypto support.
-- Safe to run on a fresh DB too (all statements are idempotent / additive).
--
-- ═══════════════════════════════════════════════════════════════════════════════
-- MONEY ISOLATION GUARANTEE
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- Every crypto tip that arrives is immediately split into THREE isolated buckets.
-- None of these ever share rows or columns with each other:
--
--   1. creators.crypto_balances[coin]        — creator's 88% share
--      Each creator has their own JSONB key per coin. Creator A's BTC is
--      physically separate from Creator B's BTC — they cannot be mixed.
--      Example: {"btc":"0.00088000","usdttrc20":"42.50000000"}
--
--   2. platform_crypto_treasury              — BayaCash's 12% share
--      One dedicated table, one row per coin. Only admin can read/withdraw this.
--      Example row: coin='btc', balance='0.00012000'
--      This is YOUR money — completely separate from every creator's balance.
--
--   3. transactions.crypto_* columns         — immutable audit trail
--      Every split is recorded on the transaction row at the moment the
--      webhook fires. crypto_platform_fee and crypto_creator_amount show
--      exactly what went where for every single tip. Cannot be edited.
--
-- ═══════════════════════════════════════════════════════════════════════════════
-- CREATOR WITHOUT A CRYPTO ADDRESS
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- creators.crypto_addresses stores wallet addresses per coin as JSONB.
-- A NULL or missing key means the creator has not yet set an address for
-- that coin. This does NOT block fans from tipping — crypto tips go
-- through NOWPayments regardless, and the creator's share accumulates
-- in crypto_balances normally. The creator simply cannot WITHDRAW until
-- they register a wallet address for that coin.
--
-- ═══════════════════════════════════════════════════════════════════════════════
-- WHY TEXT NOT NUMERIC FOR CRYPTO AMOUNTS
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- PostgreSQL NUMERIC(18,2) silently rounds to 2 decimal places.
-- Bitcoin amounts have 8 decimal places (1 BTC = 100,000,000 satoshis).
-- 0.00000001 BTC stored as NUMERIC(18,2) → 0.00 — losing the entire value.
-- All crypto amounts are stored as TEXT and all arithmetic is done in
-- Node.js using Decimal.js (arbitrary precision) before writing to the DB.

-- ── 1. Creators table additions ───────────────────────────────────────────────

ALTER TABLE creators
  ADD COLUMN IF NOT EXISTS crypto_balances  JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS crypto_addresses JSONB NOT NULL DEFAULT '{}';

-- GIN index: fast lookup of all creators holding a specific coin
CREATE INDEX IF NOT EXISTS idx_creators_crypto_balances
  ON creators USING GIN (crypto_balances);

COMMENT ON COLUMN creators.crypto_balances IS
  'Per-coin crypto earnings. Key = NOWPayments coin slug (e.g. "btc"), '
  'value = TEXT balance string with 8dp precision. '
  'Each creator is fully isolated — Creator A''s btc key is their balance only. '
  'Updated atomically inside a DB transaction on webhook confirmation. '
  'Platform 12% share is NEVER stored here — it goes to platform_crypto_treasury.';

COMMENT ON COLUMN creators.crypto_addresses IS
  'Per-coin withdrawal wallet addresses set by creator via /api/payouts/crypto-address. '
  'Key = coin slug, value = wallet address string. '
  'Missing key = creator has not configured that coin''s withdrawal address. '
  'Tips still accumulate without an address; withdrawal is blocked until set. '
  'Example: {"btc":"bc1q...","usdttrc20":"TRX..."}';

-- ── 2. Platform crypto treasury — BayaCash's 12% share ───────────────────────
--
-- This table is ONLY for BayaCash platform earnings from crypto tips.
-- It has zero relationship to creator balances. When the webhook handler
-- splits a crypto tip, the 12% platform fee goes here and the 88% creator
-- share goes to creators.crypto_balances. They never overlap.

CREATE TABLE IF NOT EXISTS platform_crypto_treasury (
    id           SERIAL PRIMARY KEY,
    coin         TEXT NOT NULL UNIQUE,  -- NOWPayments coin slug e.g. 'btc', 'usdttrc20'
    balance      TEXT NOT NULL DEFAULT '0.00000000', -- 8dp TEXT, never NUMERIC
    total_earned TEXT NOT NULL DEFAULT '0.00000000', -- cumulative all-time (never decremented)
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Unique index ensures one row per coin — the upsert in the webhook handler
-- increments the existing row rather than inserting duplicates
CREATE UNIQUE INDEX IF NOT EXISTS idx_treasury_coin
  ON platform_crypto_treasury(coin);

COMMENT ON TABLE platform_crypto_treasury IS
  'BayaCash platform earnings from crypto tips (12% of each crypto tip). '
  'Completely isolated from creator balances — different table, different rows. '
  'balance = current available balance (decremented when admin withdraws). '
  'total_earned = cumulative lifetime earnings for this coin (never decremented, '
  'audit trail only). Only /api/admin/crypto/* routes can read or withdraw this.';

-- ── 3. Transactions table additions — immutable crypto audit trail ─────────────

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS crypto_coin             TEXT,
  ADD COLUMN IF NOT EXISTS crypto_amount           TEXT,   -- actually_paid from NOWPayments
  ADD COLUMN IF NOT EXISTS crypto_platform_fee     TEXT,   -- 12% of crypto_amount
  ADD COLUMN IF NOT EXISTS crypto_creator_amount   TEXT,   -- 88% of crypto_amount
  ADD COLUMN IF NOT EXISTS crypto_pay_address      TEXT,   -- one-time deposit address shown to fan
  ADD COLUMN IF NOT EXISTS crypto_nowpayments_id   TEXT;   -- NOWPayments payment_id

-- Partial index: fast lookup of all crypto transactions by coin
CREATE INDEX IF NOT EXISTS idx_transactions_crypto_coin
  ON transactions(crypto_coin) WHERE crypto_coin IS NOT NULL;

-- Partial index: reconcile by NOWPayments payment_id (webhook handler uses this)
CREATE INDEX IF NOT EXISTS idx_transactions_np_id
  ON transactions(crypto_nowpayments_id) WHERE crypto_nowpayments_id IS NOT NULL;

COMMENT ON COLUMN transactions.crypto_coin IS
  'NOWPayments coin slug (e.g. "btc", "eth", "usdttrc20"). NULL for fiat tips.';

COMMENT ON COLUMN transactions.crypto_amount IS
  'Exact crypto amount received by NOWPayments (actually_paid field from IPN webhook). '
  'This is after NOWPayments network/miner fee deduction. TEXT with 8dp.';

COMMENT ON COLUMN transactions.crypto_platform_fee IS
  'BayaCash 12% share in crypto units (same coin). '
  'Equals crypto_amount × 0.12. Credited to platform_crypto_treasury on confirmation. '
  'TEXT with 8dp. Immutable after webhook processing.';

COMMENT ON COLUMN transactions.crypto_creator_amount IS
  'Creator 88% share in crypto units. '
  'Equals crypto_amount × 0.88. Credited to creators.crypto_balances[coin]. '
  'TEXT with 8dp. Immutable after webhook processing.';

COMMENT ON COLUMN transactions.crypto_pay_address IS
  'One-time crypto deposit address generated by NOWPayments for this specific tip. '
  'Shown to the fan on the checkout page so they know where to send.';

COMMENT ON COLUMN transactions.crypto_nowpayments_id IS
  'NOWPayments internal payment_id. Used by webhook handler to match incoming '
  'IPN callbacks to the correct BayaCash transaction without relying solely on '
  'order_id (which could theoretically collide with a retried txId).';

