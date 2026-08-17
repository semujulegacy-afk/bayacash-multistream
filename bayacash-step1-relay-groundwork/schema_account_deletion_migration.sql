-- BayaCash — Account deletion / data export migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- GDPR (and equivalent regimes — Nigeria's NDPA, Brazil's LGPD, Kenya's DPA,
-- etc., all of which cover markets BayaCash actually operates in) gives
-- people a right to get a copy of their data (Article 15/20) and a right to
-- have it erased (Article 17). Neither existed anywhere in this app before
-- this migration — there was no account-deletion or data-export endpoint of
-- any kind, for creators or fans.
--
-- ERASURE HERE MEANS ANONYMIZATION, NOT ROW DELETION
-- ─────────────────────────────────────────────────────────────────────────
-- `transactions.creator_id` is a NOT NULL foreign key into `creators` —
-- hard-deleting a creator row would either cascade-delete their entire
-- financial history or fail outright with a FK violation, and financial
-- transaction records can't simply disappear anyway: they're needed for
-- tax records, dispute defense, and fraud/AML audit trails for years after
-- an account closes. GDPR Article 17(3)(b) explicitly carves out exactly
-- this case — erasure doesn't apply where retention is required for
-- compliance with a legal obligation.
--
-- So "deleting" an account here means: the row stays (so every past
-- transaction still resolves to a real, referentially-intact record), but
-- every directly-identifying field on it — email, password, payout
-- destination, KYC name/ID number, profile bio/avatar — is wiped, login is
-- permanently disabled, and the account stops resolving on any public or
-- authenticated lookup from this point forward. See
-- anonymizeCreatorAccount() / anonymizeFanAccount() in services/db.js for
-- the actual field-by-field erasure, and routes/auth.js + routes/fans.js
-- for the self-service endpoints and the financial safeguards gating them
-- (a creator can't erase their identity while real money is still owed to
-- or through them).
--
-- `deleted_at` is the single flag every other lookup now checks:
--   - getCreator / findCreatorByEmail / findCreatorByWidgetToken
--   - searchCreators (public discover), getLeaderboard (public leaderboard)
--   - findFanByEmail / getFanById
-- all now filter `WHERE deleted_at IS NULL`, so a deleted account behaves
-- identically to a nonexistent one everywhere a real person or the public
-- can reach it — including a still-valid JWT issued before deletion, since
-- every authenticated route re-fetches the row via one of the functions
-- above rather than trusting the token payload alone.

ALTER TABLE creators ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE fans     ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- Partial indexes — the overwhelming majority of rows will always have
-- deleted_at IS NULL (never deleted), so only the (rare) deleted rows are
-- indexed here, keeping this small regardless of how many accounts close
-- over the platform's life. Backs any future admin "list deleted accounts"
-- tooling without a full table scan.
CREATE INDEX IF NOT EXISTS idx_creators_deleted_at ON creators(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fans_deleted_at      ON fans(deleted_at)     WHERE deleted_at IS NOT NULL;
