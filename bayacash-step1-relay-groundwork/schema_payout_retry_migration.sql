-- BayaCash — Payout retry queue migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Every withdrawal route today treats ANY disbursement failure the same
-- way: reverse the ledger debit immediately, mark the transaction 'failed',
-- tell the creator to try again. That's correct for a genuinely permanent
-- failure (bad account number, missing provider config) — but every payment
-- rail here also fails transiently sometimes: a timeout, a 502, a rate
-- limit, a provider having a bad five minutes. For those, the honest fix is
-- "try again shortly," not "make the creator resubmit and hope it works
-- next time." This table backs a background retry loop
-- (services/payoutRetryQueue.js) that does exactly that automatically, with
-- exponential backoff, and only falls back to the immediate-reversal
-- behavior once retries are genuinely exhausted or the failure is
-- classified as permanent (see services/payoutErrors.js).
--
-- One row per in-flight retry. A transaction only ever has one *active*
-- retry row at a time — enforced by the partial unique index below rather
-- than a hard UNIQUE constraint, so a resolved (succeeded/exhausted) row
-- never blocks a transaction from being queued again in some future feature.
--
-- MULTI-INSTANCE SAFETY: this is designed to be safe if BayaCash ever runs
-- more than one server process at once (multiple Railway instances, a
-- horizontal scale-out, etc). The scheduler doesn't SELECT due rows and
-- then separately update them — it claims them with a single atomic
-- `UPDATE ... WHERE status = 'pending' ... FOR UPDATE SKIP LOCKED`
-- (see db.claimDuePayoutRetries()), the same pattern services/db.js already
-- uses for transaction claiming (claimTransactionForDispute). Without this,
-- two instances' schedulers polling at the same moment could both grab the
-- same due row and send the same payout twice — a direct double-payout bug
-- that would only ever show up once this ran on more than one instance.

CREATE TABLE IF NOT EXISTS payout_retry_queue (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id      TEXT NOT NULL REFERENCES transactions(transaction_id),

    -- Everything disburseFunds() (or nowpayments.disburse() for crypto)
    -- needs to be called again, captured at enqueue time so the retry loop
    -- never has to re-derive it from creator state that may have changed
    -- since the original request (e.g. creator changes payout destination
    -- mid-retry — this replays the ORIGINAL attempt, not a new one).
    rail                TEXT NOT NULL CHECK (rail IN ('fiat', 'crypto')),
    payload             JSONB NOT NULL,

    attempt_count       INT NOT NULL DEFAULT 0,
    max_attempts        INT NOT NULL DEFAULT 8,
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error          TEXT,

    status              TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'processing', 'succeeded', 'exhausted')),

    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now()
);

-- The scheduler's core query is "give me every due, still-pending row" —
-- this is the index that query actually needs. Scoping it to status =
-- 'pending' keeps it small forever regardless of how much resolved history
-- accumulates (same pattern as idx_payout_otp_active).
CREATE INDEX IF NOT EXISTS idx_payout_retry_due
  ON payout_retry_queue(next_attempt_at)
  WHERE status = 'pending';

-- Lets the withdraw routes look up "does this transaction already have an
-- active retry row" without a table scan (used to avoid double-enqueueing
-- if a request handler is ever retried at the HTTP layer too). Covers
-- 'processing' too, since a row being actively retried right now is just
-- as "active" as one waiting for its next attempt.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_retry_active_per_tx
  ON payout_retry_queue(transaction_id)
  WHERE status IN ('pending', 'processing');

-- ── transactions.status needs a new value ────────────────────────────────
-- 'retrying' means: money has NOT been reversed, a background job WILL
-- attempt this disbursement again shortly. Distinct from 'pending' (the
-- provider itself reported an async pending state, e.g. a bank transfer
-- that's genuinely in flight) and from 'failed' (fully resolved, balance
-- reversed, nothing more will happen automatically).
--
-- The name below (transactions_status_check) is Postgres's default name
-- for an unnamed inline CHECK on the status column. If a prior migration
-- in this deployment already renamed it, adjust the constraint name here
-- to match before running (check with: \d transactions in psql).
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_status_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_status_check
  CHECK (status IN ('pending', 'success', 'failed', 'cancelled', 'disputed', 'retrying'));
