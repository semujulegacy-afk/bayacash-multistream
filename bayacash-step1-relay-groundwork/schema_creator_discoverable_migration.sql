-- BayaCash — Creator discoverability migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — the ADD COLUMN is idempotent
-- (IF NOT EXISTS) and the DEFAULT backfills every existing row in the
-- same statement, so there's no separate backfill step to remember.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Powers GET /api/discover/creators (routes/discover.js) — public,
-- unauthenticated search over creators by username/display_name/bio.
-- Decision: creators are discoverable BY DEFAULT (discoverable = true),
-- not opt-in. A creator who'd rather not show up in search sets
-- discoverable=false via PATCH /api/auth/me/profile.
--
-- Defaulting to true means every existing creator becomes publicly
-- searchable the moment this migration runs, with no action on their
-- part — worth being deliberate about deploy timing (e.g. announcing it)
-- rather than treating this as an invisible, zero-behavior-change
-- migration the way most additive columns in this app are.

ALTER TABLE creators ADD COLUMN IF NOT EXISTS discoverable BOOLEAN NOT NULL DEFAULT true;

-- Search route filters WHERE discoverable = true before doing anything
-- else — this index lets Postgres narrow to that subset first instead of
-- scanning every creator row before applying the ILIKE text match.
CREATE INDEX IF NOT EXISTS idx_creators_discoverable ON creators(discoverable) WHERE discoverable = true;
