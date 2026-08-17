-- BayaCash — Fan platform credit (store credit from cancelled physical orders)
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- When a creator cancels a PHYSICAL order (see
-- schema_digital_product_physical_migration.sql), the fan already paid and
-- the money already cleared. Rather than reversing a real charge back to a
-- card/mobile-money account, that money is credited to the fan's own
-- BayaCash account as spendable balance — usable toward any future tip or
-- product purchase, on any creator.
--
-- THIS IS DELIBERATELY NOT A GENERAL FAN WALLET. A prior design discussion
-- ruled out letting fans top up a wallet directly with a card, because a
-- disputed top-up can fan out across many creators' gifts before the
-- dispute lands. This is narrower and safer: credit can ONLY ever originate
-- from money BayaCash already collected and already held (a cancelled
-- order refund) — never from a direct top-up — and it can never be
-- withdrawn to a bank/card/crypto address, only spent inside BayaCash. That
-- removes the cash-out and card-testing vectors a real wallet would have.
--
-- Because credit needs somewhere to live, PHYSICAL checkout now requires a
-- fan account (see routes/checkout.js) — a guest fan has nowhere for a
-- cancellation credit to go, so physical purchases are account-only.
--
-- CANONICAL CURRENCY: balances are stored in UGX, the same canonical
-- currency services/giftCatalog.js already prices gifts in, and converted
-- to/from a fan's charge currency via services/fx.js at credit- and
-- spend-time — no new conversion infrastructure needed.

ALTER TABLE fans ADD COLUMN IF NOT EXISTS credit_balance NUMERIC(18,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_fan_credit_balance_nonnegative'
  ) THEN
    ALTER TABLE fans ADD CONSTRAINT chk_fan_credit_balance_nonnegative CHECK (credit_balance >= 0);
  END IF;
END $$;

-- The ledger is the source of truth (same "insert a row, then update the
-- running balance under the same transaction" discipline as every other
-- balance mutation in this codebase — see db.completeRefund/addTransaction
-- for the pattern). credit_balance on fans is a derived cache kept in sync
-- with it, not an independent number.
CREATE TABLE IF NOT EXISTS fan_credit_ledger (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fan_id                 UUID NOT NULL REFERENCES fans(id),

    -- Positive = credit (money added), negative = debit (money spent).
    -- Never zero.
    delta_ugx              NUMERIC(18,2) NOT NULL CHECK (delta_ugx <> 0),

    reason                 TEXT,

    -- Set only on a credit row sourced from a cancelled physical order.
    -- The UNIQUE constraint below is the idempotency guard: if a
    -- cancellation handler is ever called twice for the same purchase
    -- (retried request, double-click), the second INSERT hits a unique
    -- violation instead of crediting the fan twice — same pattern as
    -- idx_refunds_active_per_tx.
    source_purchase_id     TEXT,

    -- Set only on a debit row spent at checkout — which transaction this
    -- credit paid for. Informational (a debit isn't idempotency-guarded
    -- the way a credit is, since routes/checkout.js's own
    -- Idempotency-Key header already prevents a duplicate checkout from
    -- reaching this point twice).
    source_transaction_id  TEXT,

    created_at             TIMESTAMPTZ DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fan_credit_ledger_source_purchase
  ON fan_credit_ledger(source_purchase_id)
  WHERE source_purchase_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fan_credit_ledger_fan_id
  ON fan_credit_ledger(fan_id, created_at DESC);
