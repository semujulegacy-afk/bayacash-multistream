-- BayaCash — Livestream platform integration migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Lets a creator connect a Twitch channel so BayaCash can react to
-- stream.online / stream.offline events (Twitch EventSub webhooks) —
-- e.g. resetting a tip goal or publishing an alertBus event when a
-- creator's stream starts. See services/livestream.js and
-- routes/livestream.js.

CREATE TABLE IF NOT EXISTS creator_livestream_links (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id        UUID UNIQUE REFERENCES creators(id) NOT NULL,
    platform          TEXT NOT NULL DEFAULT 'twitch' CHECK (platform IN ('twitch')),
    platform_channel_id TEXT NOT NULL,
    platform_login    TEXT NOT NULL,
    subscription_id   TEXT,          -- Twitch EventSub subscription ID, for cleanup on unlink
    is_live           BOOLEAN NOT NULL DEFAULT false,
    last_event_at     TIMESTAMPTZ,
    created_at        TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_livestream_links_channel ON creator_livestream_links(platform_channel_id);
