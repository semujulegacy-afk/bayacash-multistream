-- BayaCash — recurring/subscription tips migration
--
-- Adds monthly recurring support on top of the existing one-off tip flow.
-- Stripe is the only rail that supports this in v1 (native recurring billing
-- via Stripe Subscriptions) — mobile money, Pix, and crypto rails have no
-- equivalent stored-auth mechanism to charge a fan again without them present,
-- so recurring tips are card-only for now. See services/subscriptions.js.
--
-- Design: a subscription's fee split (tip_amount / network_fee / total_charge /
-- platform_fee / creator_receives) is computed ONCE at creation time via the
-- same feeEngine.quoteInbound() used for one-off tips, then reused unchanged
-- on every recurring charge — the Stripe subscription price is fixed at
-- total_charge, so there's nothing to recompute each period. Each successful
-- invoice creates a normal row in `transactions` (type='tip') and flows
-- through the exact same credit/hold/receipt path as a one-off tip
-- (routes/webhooks.js creditCreatorIfNeeded) — subscription_charges below
-- exists only to (a) guarantee one transaction per Stripe invoice
-- (idempotency, in addition to the transactions.idempotency_key UNIQUE
-- constraint already covering this) and (b) let a creator's dashboard list
-- charge history per subscriber without scanning all of `transactions`.

CREATE TABLE subscriptions (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id          TEXT UNIQUE NOT NULL, -- sub_xxx — app-generated public ID (also the fan's cancel-link secret)
    creator_id               UUID REFERENCES creators(id) NOT NULL,

    fan_email                TEXT NOT NULL,
    fan_name                 TEXT,

    currency                 TEXT NOT NULL,
    -- Fee split, computed once at creation via feeEngine.quoteInbound() and
    -- held fixed for the life of the subscription (see header note above).
    tip_amount               NUMERIC(18,2) NOT NULL, -- what the creator is nominally being pledged, per period
    network_fee              NUMERIC(18,2) NOT NULL, -- estimated Stripe cut, gross-up basis (reconciled per-charge like one-off tips)
    total_charge             NUMERIC(18,2) NOT NULL, -- what the fan is actually billed each period — the fixed Stripe price
    platform_fee             NUMERIC(18,2) NOT NULL, -- BayaCash's cut per period
    creator_receives         NUMERIC(18,2) NOT NULL, -- creator's cut per period

    status                   TEXT NOT NULL DEFAULT 'incomplete'
                             CHECK (status IN ('incomplete', 'active', 'past_due', 'cancelled')),
    -- incomplete → Checkout Session created, fan hasn't finished paying yet
    -- active     → checkout.session.completed fired, billing normally
    -- past_due   → most recent invoice failed; Stripe is retrying (Smart Retries)
    -- cancelled  → fan or creator cancelled, or Stripe gave up retrying

    provider                 TEXT NOT NULL DEFAULT 'stripe',
    provider_customer_id     TEXT,       -- Stripe Customer ID, filled in on checkout.session.completed
    provider_subscription_id TEXT UNIQUE,-- Stripe Subscription ID, filled in on checkout.session.completed
    checkout_session_id      TEXT UNIQUE,-- Stripe Checkout Session ID — links the webhook back to this row before the subscription ID exists

    current_period_end       TIMESTAMPTZ,
    cancel_at_period_end     BOOLEAN DEFAULT false,
    cancelled_at              TIMESTAMPTZ,

    created_at               TIMESTAMPTZ DEFAULT now(),
    updated_at                TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX idx_subscriptions_creator            ON subscriptions(creator_id);
CREATE INDEX idx_subscriptions_status              ON subscriptions(status);
CREATE INDEX idx_subscriptions_fan_email            ON subscriptions(fan_email);
CREATE INDEX idx_subscriptions_provider_sub_id      ON subscriptions(provider_subscription_id);
CREATE INDEX idx_subscriptions_checkout_session_id  ON subscriptions(checkout_session_id);

COMMENT ON COLUMN subscriptions.subscription_id IS
  'Public ID (sub_xxx). Doubles as the unguessable secret in the fan-facing '
  'cancel link (POST /api/subscriptions/:subscriptionId/cancel) — same '
  'pattern as creators.widget_token, not a session/auth token.';

CREATE TABLE subscription_charges (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id    UUID REFERENCES subscriptions(id) NOT NULL,
    transaction_id     TEXT UNIQUE REFERENCES transactions(transaction_id),
    stripe_invoice_id  TEXT UNIQUE NOT NULL, -- idempotency guard: one row per Stripe invoice, survives webhook redelivery
    status             TEXT NOT NULL CHECK (status IN ('success', 'failed')),
    created_at         TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX idx_subscription_charges_subscription ON subscription_charges(subscription_id);
