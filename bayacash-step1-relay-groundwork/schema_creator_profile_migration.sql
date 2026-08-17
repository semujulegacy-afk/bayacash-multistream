-- BayaCash — Creator public profile migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (ADD COLUMN IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Every creator's public checkout/costream/tip page used to show nothing
-- but @username, country, and currency — no bio, no photo, just a
-- letter-avatar generated from the username's first character
-- (public/checkout.html). This adds three optional fields a creator can
-- set about themselves:
--
--   display_name — a friendlier name than the raw username (e.g.
--                   "Amara" instead of "@amara_ug"). Falls back to
--                   @username everywhere it's shown if unset.
--   bio           — a short one-line description shown under the name on
--                   checkout.html. Capped at 160 chars — long enough for
--                   a real sentence, short enough it can't be used to
--                   dump arbitrary content into a payment page.
--   avatar_url    — a link to an image the creator already hosts
--                   elsewhere (Twitter/Instagram profile photo, etc.).
--                   Deliberately NOT a file upload — this app has no
--                   object storage today, and hosting arbitrary
--                   creator-uploaded images brings a moderation surface
--                   this migration doesn't take on. A bad/broken URL just
--                   means the frontend falls back to the letter-avatar,
--                   same as having none set.
--
-- All three are nullable with no default — fully backward compatible.
-- Existing creators, and any code that hasn't been updated to read these
-- yet, keep working exactly as before (see DEPLOY_SAFETY.md's "adding a
-- column" pattern).

ALTER TABLE creators ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE creators ADD COLUMN IF NOT EXISTS bio           TEXT;
ALTER TABLE creators ADD COLUMN IF NOT EXISTS avatar_url    TEXT;

-- Defense in depth alongside the app-layer length checks in
-- routes/auth.js (PATCH /api/auth/me/profile) — mirrors
-- MAX_PAYER_NAME_LEN's reasoning in middleware/validate.js: the DB should
-- never end up holding a value the app itself would have rejected, even
-- if some other write path is added later that forgets to check.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_creator_display_name_len'
  ) THEN
    ALTER TABLE creators ADD CONSTRAINT chk_creator_display_name_len
      CHECK (display_name IS NULL OR char_length(display_name) <= 40);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_creator_bio_len'
  ) THEN
    ALTER TABLE creators ADD CONSTRAINT chk_creator_bio_len
      CHECK (bio IS NULL OR char_length(bio) <= 160);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_creator_avatar_url_len'
  ) THEN
    ALTER TABLE creators ADD CONSTRAINT chk_creator_avatar_url_len
      CHECK (avatar_url IS NULL OR char_length(avatar_url) <= 500);
  END IF;
END $$;
