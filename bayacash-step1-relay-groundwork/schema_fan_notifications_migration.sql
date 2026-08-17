-- BayaCash — Fan notification center migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_notifications_migration.sql gave creators an in-app notification
-- history; fans had nothing symmetric, even though fans are the ones who
-- opt in to a relationship with a creator via schema_fan_follows_migration.sql
-- and would reasonably expect to hear "a creator you follow just went
-- live." This table is that fan-side counterpart — same shape as
-- creator_notifications, one durable row per notification-worthy event,
-- written alongside (not instead of) push (services/pushNotifications.js).
-- See services/fanFollows.js for the writer and routes/notifications.js
-- (the /fan/* sub-routes) for the fan-facing API.

CREATE TABLE IF NOT EXISTS fan_notifications (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fan_id      UUID REFERENCES fans(id) NOT NULL,
    type        TEXT NOT NULL,   -- e.g. 'creator.live', 'creator.goal_reached'
    title       TEXT NOT NULL,
    body        TEXT,
    data        JSONB,           -- structured payload (creatorUsername, goalId, ...) for deep-linking in the app
    read_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ DEFAULT now()
);

-- Same index shape as idx_creator_notifications_feed/idx_creator_notifications_unread
-- in schema_notifications_migration.sql — "recent history, newest first" and
-- "unread count" are the two queries the fan app's notification bell runs.
CREATE INDEX IF NOT EXISTS idx_fan_notifications_feed
    ON fan_notifications(fan_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_fan_notifications_unread
    ON fan_notifications(fan_id)
    WHERE read_at IS NULL;
