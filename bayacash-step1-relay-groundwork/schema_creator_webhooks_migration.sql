-- BayaCash — Outbound creator webhooks migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Lets a creator receive server-to-server HTTP callbacks on their own
-- infrastructure for events happening on their account (tip.received,
-- goal.completed) — see services/creatorWebhooks.js for dispatch/signing
-- and services/webhookDeliveryQueue.js for the retry scheduler. One config
-- row per creator (one URL+secret), a queue table for retries.

CREATE TABLE IF NOT EXISTS creator_webhooks (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id            UUID UNIQUE REFERENCES creators(id) NOT NULL,
    url                   TEXT NOT NULL,
    secret                TEXT NOT NULL,        -- HMAC signing secret, whk_...
    events                TEXT[] NOT NULL DEFAULT ARRAY['tip.received', 'goal.completed'],
    enabled               BOOLEAN NOT NULL DEFAULT true,
    disabled_reason       TEXT,
    consecutive_failures  INTEGER NOT NULL DEFAULT 0,
    created_at            TIMESTAMPTZ DEFAULT now(),
    updated_at            TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_delivery_queue (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    webhook_id        UUID REFERENCES creator_webhooks(id) ON DELETE CASCADE NOT NULL,
    event_type        TEXT NOT NULL,
    payload           JSONB NOT NULL,
    attempt_count     INTEGER NOT NULL DEFAULT 0,
    next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    status            TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'delivered', 'dead_letter')),
    last_error        TEXT,
    created_at        TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_due
  ON webhook_delivery_queue(next_attempt_at) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_webhook
  ON webhook_delivery_queue(webhook_id, created_at DESC);
