-- BayaCash — Digital products: add VIDEO as a third sellable type
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_digital_products_migration.sql shipped with two sellable types —
-- MUSIC (paid download + public 15-20s audio preview) and MERCH (paid
-- download, no preview). Creators also want to sell one-off videos (a
-- tutorial, a vlog, exclusive footage) the same way: full file locked
-- behind a purchase, short public preview clip so a fan can see what
-- they're buying before paying.
--
-- VIDEO reuses every column MUSIC already has — file_key/file_name/
-- file_size_bytes for the full file, preview_file_key/
-- preview_duration_seconds for the public teaser — nothing new is added to
-- the table. Only the two CHECK constraints that previously special-cased
-- MUSIC need loosening to also allow VIDEO:
--   1. digital_products_type_check — the type column's own allow-list.
--   2. chk_preview_only_on_music — previously blocked any non-MUSIC row
--      from having a preview; renamed to chk_preview_only_on_music_or_video
--      since it's no longer MUSIC-exclusive.
--
-- See services/productFiles.js generateAndUploadVideoPreview() for how the
-- preview clip itself is produced (downscaled, short, re-encoded — same
-- "can't be reassembled into the full file" intent as the MUSIC preview).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'digital_products_type_check'
  ) THEN
    ALTER TABLE digital_products DROP CONSTRAINT digital_products_type_check;
  END IF;
  ALTER TABLE digital_products ADD CONSTRAINT digital_products_type_check
    CHECK (type IN ('MUSIC', 'MERCH', 'VIDEO'));
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_preview_only_on_music'
  ) THEN
    ALTER TABLE digital_products DROP CONSTRAINT chk_preview_only_on_music;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_preview_only_on_music_or_video'
  ) THEN
    ALTER TABLE digital_products ADD CONSTRAINT chk_preview_only_on_music_or_video CHECK (
      type IN ('MUSIC', 'VIDEO') OR (preview_file_key IS NULL AND preview_duration_seconds IS NULL)
    );
  END IF;
END $$;
