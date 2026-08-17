-- BayaCash — Crypto conversion tracking migration
-- Run ONCE against a database that already has schema_crypto_migration.sql applied.
-- Safe to run repeatedly (all statements are idempotent / additive).
--
-- ═══════════════════════════════════════════════════════════════════════════════
-- WHY A SEPARATE TABLE INSTEAD OF REUSING `transactions`
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- `transactions.type` has a CHECK constraint limited to ('tip', 'withdrawal'),
-- and a second CHECK constraint ties tip_amount/withdraw_amount to that type.
-- A coin-to-coin conversion (POST /api/payouts/crypto-convert) is neither — it
-- debits one coin balance and credits another for the SAME creator, executed
-- as a real trade at NOWPayments (POST /v1/conversion), not a transfer in or
-- out of BayaCash. Rather than loosen the existing constraints (which protect
-- the tip/withdrawal ledger), conversions get their own table.
--
-- This table is also what makes POST /api/payouts/crypto-convert safe to
-- retry: NOWPayments conversions are not always instant, so the row starts
-- 'pending' right after the real conversion is created at NOWPayments, and is
-- only flipped to 'success' (crediting the creator's ledger) the moment a
-- status check confirms NOWPayments actually finished it. A repeated status
-- check on an already-'success' row is a no-op — the ledger credit can never
-- double-apply.

CREATE TABLE IF NOT EXISTS crypto_conversions (
    id                  SERIAL PRIMARY KEY,
    conversion_id       TEXT UNIQUE NOT NULL,  -- BayaCash-generated public ID (conv_xxx)
    creator_id          UUID NOT NULL REFERENCES creators(id),
    provider_id         TEXT,                  -- NOWPayments' own conversion id (from POST /v1/conversion)
    from_coin           TEXT NOT NULL,
    to_coin             TEXT NOT NULL,
    from_amount         TEXT NOT NULL,         -- debited from from_coin (8dp TEXT)
    gross_estimate      TEXT,                  -- pre-fee market estimate at execution time
    fee_amount          TEXT,                  -- NOWPayments' conversion fee, in to_coin, paid by the creator
    to_amount           TEXT,                  -- actually credited to to_coin once finished (8dp TEXT)
    status              TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'success', 'failed')),
    ledger_applied       BOOLEAN NOT NULL DEFAULT false, -- true once db.convertCreatorCrypto() has run for this row
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crypto_conversions_creator
  ON crypto_conversions(creator_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_crypto_conversions_provider_id
  ON crypto_conversions(provider_id) WHERE provider_id IS NOT NULL;

COMMENT ON TABLE crypto_conversions IS
  'Coin-to-coin conversions of a creator''s own crypto balance, executed for '
  'real via NOWPayments'' Custody Conversion API (POST /v1/conversion), not '
  'just bookkeeping. ledger_applied guards against ever crediting the '
  'creator''s to_coin balance more than once for the same conversion.';
