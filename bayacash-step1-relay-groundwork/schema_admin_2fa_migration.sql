-- BayaCash — Admin two-factor authentication (TOTP) migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Creators already get TOTP 2FA (schema_creator_2fa_migration.sql) for an
-- account that can, at most, request its own payout. Admins — who review
-- KYC, resolve disputes, and (superadmins) withdraw from the crypto
-- platform treasury — had only a single factor (password, or the shared
-- ADMIN_SECRET_TOKEN) protecting a strictly higher blast radius. This
-- closes that gap with the exact same TOTP shape creators already use:
-- RFC 6238, via otplib, bcrypt-hashed single-use backup codes.
--
-- Column shape and semantics are a direct mirror of
-- schema_creator_2fa_migration.sql — see that file's comment for the
-- setup (secret stored, not yet enabled) -> verify (proves the code
-- works, flips totp_enabled) -> login (gated once enabled) flow. Applied
-- to admin_users here instead of creators.

ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_backup_codes TEXT[] DEFAULT ARRAY[]::TEXT[];
