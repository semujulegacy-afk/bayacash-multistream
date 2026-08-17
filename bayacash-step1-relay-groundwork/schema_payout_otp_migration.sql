-- BayaCash — Payout destination OTP migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Changing where a creator's earnings get paid out is one of the highest-
-- value targets on the platform — if an attacker who's compromised a
-- creator's login session (or stolen their JWT) can silently repoint
-- payouts to their own mobile money number or bank account, the creator's
-- entire balance walks out the door on the next scheduled payout.
--
-- A payout PIN alone doesn't fully close this, since it's a single static
-- secret that travels with the session. This adds a second, out-of-band
-- factor: any CHANGE to an already-configured payout destination requires
-- a one-time code emailed to the address on file, so a compromised
-- session/PIN alone isn't enough — the attacker also needs access to the
-- creator's inbox.
--
-- First-time setup (a creator who has never configured a destination) is
-- intentionally NOT gated — there's no existing destination to protect
-- yet, and requiring OTP there would just add friction with no security
-- benefit. Only changes to an existing destination go through this table.

CREATE TABLE IF NOT EXISTS payout_otp_codes (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id          UUID REFERENCES creators(id) NOT NULL,

    -- The pending destination change this code authorizes — NOT written to
    -- creators.payout_* until the code is verified. This is what makes the
    -- flow atomic: nothing about the payout config changes until the right
    -- person proves they got the email.
    pending_method      TEXT NOT NULL,
    pending_destination TEXT NOT NULL,
    pending_bank_code   TEXT,

    -- Only the hash is stored — same reasoning as payout_pin_hash. A code
    -- is only ever compared, never read back out.
    code_hash           TEXT NOT NULL,

    attempts            INT NOT NULL DEFAULT 0,
    consumed            BOOLEAN NOT NULL DEFAULT false,
    expires_at          TIMESTAMPTZ NOT NULL,
    created_at          TIMESTAMPTZ DEFAULT now()
);

-- Partial index scoped to only the rows that matter for the "does this
-- creator have a pending code right now" lookup on every /configure and
-- /configure/verify request — mirrors the pattern already used for
-- held-transaction sweeps in schema_hold_release_index_migration.sql.
CREATE INDEX IF NOT EXISTS idx_payout_otp_active
  ON payout_otp_codes(creator_id)
  WHERE consumed = false;
