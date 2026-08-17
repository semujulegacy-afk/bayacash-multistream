-- BayaCash — Fan follows migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- A fan account (schema_fan_accounts_migration.sql) previously had no way to
-- express "I care about this creator's activity" — the only relationship
-- between a fan and a creator was a one-off tip. That meant there was no
-- list of creators to notify a fan about (stream went live, goal hit, new
-- content) and no way for a creator to see who's actually invested beyond
-- "who has tipped me." This table is that relationship — see
-- services/fanFollows.js for the follow/unfollow logic and the notification
-- fan-out it drives, and routes/fans.js for the fan-facing endpoints
-- (POST/DELETE /api/fans/me/follow/:username, GET /api/fans/me/following).
--
-- Deliberately NOT required for anything else in the product — tipping and
-- fan accounts both continue to work exactly as before whether or not a fan
-- ever follows a creator, same "purely additive" spirit as every other
-- migration in this codebase.

CREATE TABLE IF NOT EXISTS fan_follows (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fan_id      UUID REFERENCES fans(id) NOT NULL,
    creator_id  UUID REFERENCES creators(id) NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT now(),

    -- A fan can only follow a given creator once — the API treats a repeat
    -- POST /follow as a no-op success rather than a 409, same convention as
    -- most other idempotent "set membership" actions in this codebase.
    UNIQUE (fan_id, creator_id)
);

-- "This fan's following list" — GET /api/fans/me/following.
CREATE INDEX IF NOT EXISTS idx_fan_follows_fan
    ON fan_follows(fan_id, created_at DESC);

-- "Everyone following this creator" — the fan-out query
-- services/fanFollows.js runs whenever a creator goes live or hits a goal.
CREATE INDEX IF NOT EXISTS idx_fan_follows_creator
    ON fan_follows(creator_id);
