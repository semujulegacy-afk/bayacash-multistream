-- BayaCash — Dispute / chargeback queue migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- routes/webhooks.js already claws back a creator's balance the moment
-- Stripe or Paystack reports a dispute (charge.dispute.created /
-- charge.dispute.create) — see claimTransactionForDispute() in
-- services/db.js. That clawback is correct and already idempotent. What's
-- missing is visibility: the transaction just silently flips to
-- status='disputed' with no record of the provider's case ID, the reason
-- code, the amount actually at risk, or the deadline to respond with
-- evidence. Refunds and payout retries both got a dedicated admin queue
-- (schema_payout_retry_migration.sql); disputes never did — an admin can
-- currently only find out a dispute happened by noticing a 'disputed'
-- transaction while browsing /api/admin/transactions.
--
-- One row per dispute, created at the same moment the clawback fires
-- (routes/webhooks.js, right after claimTransactionForDispute() succeeds).
-- Kept as its own table rather than more columns on `transactions` because
-- a dispute has its own lifecycle (open → needs_response → under_review →
-- won/lost) that's independent of — and outlives — the transaction's own
-- status field, and because a single transaction could theoretically be
-- disputed more than once at different providers over its life (rare, but
-- the schema shouldn't assume it can't happen).

CREATE TABLE IF NOT EXISTS dispute_queue (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id      TEXT NOT NULL REFERENCES transactions(transaction_id),
    creator_id          UUID NOT NULL REFERENCES creators(id),

    provider            TEXT NOT NULL,        -- 'stripe' | 'paystack' | ...
    provider_dispute_id TEXT,                  -- Stripe Dispute ID / Paystack dispute reference, if given
    reason              TEXT,                  -- provider's dispute reason code, e.g. 'fraudulent', 'product_not_received'

    amount_at_risk      NUMERIC(18,2) NOT NULL, -- what was clawed back (creator's share, not the fan's full charge)
    currency            TEXT,

    -- Mirrors where the clawback was taken from — informs an admin whether
    -- the creator's withdrawable balance may have gone negative.
    clawed_back_from    TEXT CHECK (clawed_back_from IN ('held_balance', 'withdrawable_balance')),

    status              TEXT NOT NULL DEFAULT 'open'
                          CHECK (status IN ('open', 'needs_response', 'under_review', 'won', 'lost')),
    respond_by          TIMESTAMPTZ,           -- provider's evidence-submission deadline, if known

    opened_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at         TIMESTAMPTZ,
    reviewer             TEXT,                 -- self-reported admin actor, same convention as admin_audit_log.actor
    reviewer_note        TEXT,

    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now()
);

-- The admin queue's core query is "everything still open, oldest first" —
-- same partial-index pattern as idx_payout_retry_due.
CREATE INDEX IF NOT EXISTS idx_dispute_queue_open
    ON dispute_queue(opened_at)
    WHERE status IN ('open', 'needs_response', 'under_review');

CREATE INDEX IF NOT EXISTS idx_dispute_queue_creator
    ON dispute_queue(creator_id, opened_at DESC);

CREATE INDEX IF NOT EXISTS idx_dispute_queue_transaction
    ON dispute_queue(transaction_id);
