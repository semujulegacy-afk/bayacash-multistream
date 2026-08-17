-- BayaCash — Fan-tip refund migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too (all statements are idempotent).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Every "refund" that existed in this codebase before this migration was
-- internal — a failed payout or failed crypto conversion refunding money
-- back into a creator's own balance (see db.refundCreatorCrypto(),
-- db.failConversionAndRefund()). There was no path anywhere for an admin
-- to issue an actual refund to a FAN for a completed tip — reversing the
-- charge at the provider (Stripe/Paystack/Mercado Pago/Xendit/PawaPay) and
-- debiting the creator's ledger for their share. This adds that.
--
-- Crypto tips (NOWPayments) are deliberately NOT refundable through this
-- path — on-chain transfers are irreversible, there is no provider refund
-- API to call. See services/refunds.js, which rejects 'nowpayments'
-- up front with an explicit error rather than silently no-op'ing.
--
-- DESIGN: refunds get their own table rather than just flipping
-- transactions.status, for the same reason dispute_queue is its own table
-- (see schema_dispute_queue_migration.sql) — a refund has its own
-- pending → succeeded/failed lifecycle that's independent of the
-- transaction's status, and a provider call can fail (network, provider
-- rejects it) without ever touching the transaction. transactions.status
-- only flips to 'refunded' once the provider confirms success — see
-- db.completeRefund() in services/db.js.

CREATE TABLE IF NOT EXISTS refunds (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id      TEXT NOT NULL REFERENCES transactions(transaction_id),
    creator_id          UUID NOT NULL REFERENCES creators(id),

    provider            TEXT NOT NULL,          -- 'stripe' | 'paystack' | 'mercadopago' | 'xendit' | 'pawapay'
    provider_refund_id  TEXT,                    -- set once the provider confirms the refund

    amount              NUMERIC(18,2) NOT NULL,  -- fan-facing amount refunded (transactions.total_charged)
    creator_debit       NUMERIC(18,2),            -- creator's share debited back (transactions.creator_receives) — filled on success
    currency            TEXT,

    reason              TEXT,                    -- free-text admin-supplied reason
    initiated_by        TEXT,                    -- self-reported admin actor, same convention as dispute_queue.reviewer

    -- Mirrors dispute_queue.clawed_back_from — which bucket the creator's
    -- share was actually debited from, so an admin can tell whether a
    -- creator's withdrawable balance may have gone negative.
    debited_from        TEXT CHECK (debited_from IN ('held_balance', 'withdrawable_balance')),

    status              TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'succeeded', 'failed')),
    failure_reason       TEXT,

    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- At most ONE active (pending or succeeded) refund per transaction — this
-- is the idempotency guard db.claimRefund() relies on: a second refund
-- attempt on the same transaction hits a unique-violation and is treated
-- as "already has an active refund," not a new refund. A 'failed' refund
-- is excluded, so a failed attempt can be retried with a fresh row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_active_per_tx
    ON refunds(transaction_id)
    WHERE status IN ('pending', 'succeeded');

CREATE INDEX IF NOT EXISTS idx_refunds_creator ON refunds(creator_id, created_at DESC);

-- Admin queue's core query is "everything still pending" — same
-- partial-index pattern as idx_payout_retry_due / idx_dispute_queue_open.
CREATE INDEX IF NOT EXISTS idx_refunds_pending ON refunds(created_at) WHERE status = 'pending';

-- Widen transactions.status to allow 'refunded' — same widen-only pattern
-- schema_payout_retry_migration.sql already used to add 'retrying'.
-- transactions_status_check is Postgres's default auto-generated name for
-- an inline column CHECK with no explicit name.
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_status_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_status_check
  CHECK (status IN ('pending', 'success', 'failed', 'cancelled', 'disputed', 'retrying', 'refunded'));
