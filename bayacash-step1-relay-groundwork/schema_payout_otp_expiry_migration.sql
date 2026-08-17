-- schema_payout_otp_expiry_migration.sql
--
-- Supports services/payoutOtpExpiryMonitor.js — see that file's header for
-- the gap this closes: schema_payout_otp_migration.sql's payout_otp_codes
-- rows only ever get `consumed = true` written in three places (all in
-- services/db.js / routes/payouts.js): a fresh code request invalidating
-- the previous one (createPayoutOtp), a successful confirmation
-- (consumePayoutOtp after the code check passes), or the creator actually
-- attempting to confirm an already-expired code (POST
-- /api/payouts/configure/verify's `if (expiresAt <= now())` branch). A
-- creator who requests a code and simply never comes back to enter it
-- triggers none of those — the row just sits at consumed = false forever,
-- long after expires_at has passed, functionally dead but indistinguishable
-- at a glance from a code someone is actively about to enter.
--
-- routes/admin.js GET /payout-otp-activity?pendingOnly=true already
-- surfaces this ambiguity in its own doc comment ("only rows still
-- awaiting confirmation (OR expired but never confirmed)") — this
-- migration is what lets services/payoutOtpExpiryMonitor.js clean that up
-- by proactively doing, on a timer, exactly what the verify route already
-- does reactively when it happens to be hit after expiry.
--
-- No column changes needed — expires_at and consumed already exist.
-- idx_payout_otp_active (creator_id, WHERE consumed = false) already
-- speeds up the per-creator "does this creator have a pending code"
-- lookup GET/POST /configure and /configure/verify need, but the sweep
-- here scans ACROSS all creators filtering on expires_at, which that index
-- doesn't help with. This adds the matching partial index for that access
-- pattern.
--
-- Purely additive — safe to run against a live database with no downtime,
-- per DEPLOY_SAFETY.md's existing convention.

CREATE INDEX IF NOT EXISTS idx_payout_otp_active_expires_at
  ON payout_otp_codes (expires_at)
  WHERE consumed = false;
