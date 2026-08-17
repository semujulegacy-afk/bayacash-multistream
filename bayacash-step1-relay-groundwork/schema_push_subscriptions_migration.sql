-- BayaCash — Web push subscriptions migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Standard Web Push (VAPID) subscription objects, one row per browser/device
-- a creator has opted in on — see services/pushNotifications.js. A creator
-- can have several (phone + laptop), so this is NOT unique-per-creator like
-- payout_schedules/creator_webhooks; it's unique per endpoint (a browser's
-- subscription URL is already a stable per-device identifier).

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id    UUID REFERENCES creators(id) NOT NULL,
    endpoint      TEXT UNIQUE NOT NULL,
    p256dh        TEXT NOT NULL,
    auth          TEXT NOT NULL,
    created_at    TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_creator ON push_subscriptions(creator_id);
