-- BayaCash production schema — PostgreSQL
--
-- Run this once against a fresh database to create all tables.
-- See services/db.js for how the app reads/writes these tables.

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- needed for gen_random_uuid()

CREATE TABLE creators (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username            TEXT UNIQUE NOT NULL,
    email               TEXT UNIQUE,
    password_hash       TEXT,
    region              TEXT,
    country             TEXT,
    currency            TEXT,
    balance             NUMERIC(18,2) DEFAULT 0.00,
    held_balance        NUMERIC(18,2) DEFAULT 0.00,

    -- Payout configuration — where and how withdrawals get sent
    payout_method       TEXT,           -- e.g. 'MOBILE_MONEY', 'BANK', 'PIX'
    payout_handle       TEXT,           -- phone number, Pix key, or JSON bank details
    payout_bank_code    TEXT,           -- bank/wallet code for providers that need it (Paystack, Xendit)
    payout_pin_hash     TEXT,           -- bcrypt hash — NEVER store plain PIN

    supported_methods   TEXT[],
    widget_token        TEXT UNIQUE DEFAULT gen_random_uuid(),
    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now()
);

-- Indexing for lookups
CREATE INDEX idx_creators_username     ON creators(username);
CREATE INDEX idx_creators_email        ON creators(email);
CREATE INDEX idx_creators_widget_token ON creators(widget_token);

CREATE TABLE transactions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id      TEXT UNIQUE NOT NULL, -- tx_xxx / wd_xxx — app-generated public ID
    creator_id          UUID REFERENCES creators(id) NOT NULL,
    type                TEXT CHECK (type IN ('tip', 'withdrawal')),
    status              TEXT CHECK (status IN ('pending', 'success', 'failed', 'cancelled', 'disputed')),
    idempotency_key     TEXT UNIQUE,

    -- Currency — stored on the transaction so webhook handlers and ledger
    -- logs can reference it without a JOIN back to creators every time.
    currency            TEXT,

    -- Tip-specific fields (must be NULL if type is withdrawal)
    tip_amount          NUMERIC(18,2),
    network_fee         NUMERIC(18,2),
    total_charged       NUMERIC(18,2),
    platform_fee        NUMERIC(18,2),
    creator_receives    NUMERIC(18,2),
    payer_email         TEXT,
    payment_method      TEXT,
    provider            TEXT,
    provider_ref        TEXT,
    credited            BOOLEAN DEFAULT false,
    held                BOOLEAN DEFAULT false,
    hold_type           TEXT CHECK (hold_type IN ('CARD', 'LOCAL')),
                                    -- CARD=15days card rail, LOCAL=7days mobile/Pix/wallet
    hold_release_at     TIMESTAMPTZ,
    hold_released       BOOLEAN DEFAULT false,
    hold_released_at    TIMESTAMPTZ,
    hold_release_skipped BOOLEAN DEFAULT false,

    -- Withdrawal-specific fields (must be NULL if type is tip)
    withdraw_amount     NUMERIC(18,2),
    provider_fee        NUMERIC(18,2),
    provider_name       TEXT,
    fee_description     TEXT,

    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now(),

    -- Strict constraint: tip rows carry ONLY tip fields, withdrawal rows
    -- carry ONLY withdrawal fields — the database physically rejects a
    -- row that mixes both, even if application code has a bug.
    CONSTRAINT chk_tip_fields CHECK (
        (type = 'tip'        AND tip_amount IS NOT NULL      AND withdraw_amount IS NULL) OR
        (type = 'withdrawal' AND withdraw_amount IS NOT NULL AND tip_amount IS NULL)
    )
);

-- Compound index for fast dashboard histories: "this creator's withdrawals,
-- most recent first" — satisfied entirely from one index.
CREATE INDEX idx_transactions_creator_type ON transactions(creator_id, type, created_at);

-- Partial index — most rows have no idempotency_key (withdrawals never set
-- one), so only indexing rows that DO have one keeps it small and fast.
CREATE INDEX idx_transactions_idempotency ON transactions(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Partial index backing the holdRelease scheduler (services/holdRelease.js),
-- which queries "held, not-yet-released tips whose hold has matured" every
-- 15 minutes for the life of the process. Only held-and-unreleased rows are
-- indexed (most transactions are never held, and released rows drop out of
-- the index once marked), so this stays small and fast no matter how large
-- the transactions table grows over weeks of production traffic.
CREATE INDEX idx_transactions_hold_release ON transactions(hold_release_at)
  WHERE held = true AND hold_released = false;
