-- BayaCash — Fan web push subscriptions migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Fan-side mirror of schema_push_subscriptions_migration.sql — a separate
-- table rather than a nullable/shared column on push_subscriptions, same
-- reasoning as fan_notifications vs. creator_notifications: fan and
-- creator identities are deliberately kept out of the same rows everywhere
-- else in this schema (fans/creators are even different tables entirely),
-- and a shared table would need an XOR constraint plus every existing
-- query rewritten to filter by owner type. A fan can have several
-- subscriptions (phone + laptop), so — like the creator table — this is
-- unique per endpoint, not per fan.
--
-- See services/pushNotifications.js (subscribeFan/unsubscribeFan/sendPushToFan)
-- and routes/push.js (the /fan/* sub-routes) for how this is used.

CREATE TABLE IF NOT EXISTS fan_push_subscriptions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fan_id        UUID REFERENCES fans(id) NOT NULL,
    endpoint      TEXT UNIQUE NOT NULL,
    p256dh        TEXT NOT NULL,
    auth          TEXT NOT NULL,
    created_at    TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fan_push_subscriptions_fan ON fan_push_subscriptions(fan_id);
