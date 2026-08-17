-- BayaCash — YouTube livestream support migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_livestream_migration.sql originally hard-coded platform to 'twitch'
-- and gave each creator exactly one link total (UNIQUE(creator_id)). Adding
-- YouTube Live means a creator may reasonably want BOTH a Twitch and a
-- YouTube link at once, so the uniqueness constraint moves from
-- "one link per creator" to "one link per creator per platform," and the
-- CHECK constraint widens to allow 'youtube'.
--
-- Unlike Twitch (EventSub webhooks push us stream.online/offline), YouTube
-- Live has no equivalent lightweight webhook for live status — the YouTube
-- Data API is polled instead (see services/livestream.js's
-- checkYoutubeLiveStatus + the poll scheduler in server.js). last_polled_at
-- tracks when a YouTube link was last checked, independent of
-- last_event_at (which continues to mean "the live status last changed").

ALTER TABLE creator_livestream_links DROP CONSTRAINT IF EXISTS creator_livestream_links_platform_check;
ALTER TABLE creator_livestream_links ADD CONSTRAINT creator_livestream_links_platform_check
    CHECK (platform IN ('twitch', 'youtube'));

-- Drop the old one-link-per-creator uniqueness (and its backing index) in
-- favor of one-link-per-creator-per-platform.
ALTER TABLE creator_livestream_links DROP CONSTRAINT IF EXISTS creator_livestream_links_creator_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_livestream_links_creator_platform
    ON creator_livestream_links(creator_id, platform);

ALTER TABLE creator_livestream_links ADD COLUMN IF NOT EXISTS last_polled_at TIMESTAMPTZ;
