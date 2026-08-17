-- BayaCash — Creator two-factor authentication (TOTP) migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Standard TOTP (RFC 6238) — same algorithm Google Authenticator/Authy use.
-- totp_secret is set (but totp_enabled stays false) the moment a creator
-- starts setup (POST /api/auth/2fa/setup), and only flips to enabled once
-- they've proven they can generate a valid code with it (POST
-- /api/auth/2fa/verify) — this stops a half-finished setup (secret shown
-- once, creator navigates away) from ever locking anyone out.
--
-- Backup codes are stored bcrypt-hashed, exactly like passwords — a single
-- backup code lets a creator log in once if they lose their authenticator
-- device, then gets consumed (removed from the array).

ALTER TABLE creators ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE creators ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE creators ADD COLUMN IF NOT EXISTS totp_backup_codes TEXT[] DEFAULT ARRAY[]::TEXT[];
