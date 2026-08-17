-- BayaCash — Dispute-won balance restoration migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too (all statements are idempotent).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- routes/admin.js's POST /api/admin/disputes/:id/resolve has always said,
-- in its own comment, that marking a dispute 'won' does NOT reverse the
-- original clawback: "that money movement should be a deliberate, reviewed
-- action, not implicit in a status change." That deliberate action never
-- got built — a creator who wins a chargeback dispute currently has no way
-- to actually get the clawed-back amount back. The money just sits wherever
-- the clawback took it from, permanently.
--
-- This adds the tracking columns needed to make restoration its own
-- explicit, idempotent, audited action (see POST
-- /api/admin/disputes/:id/restore in routes/admin.js and
-- db.restoreDisputeWin() in services/db.js) — separate from resolve() so
-- that marking a dispute 'won' and actually moving the money stay two
-- distinct admin actions, exactly as the original comment intended.

ALTER TABLE dispute_queue ADD COLUMN IF NOT EXISTS restored BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE dispute_queue ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ;
ALTER TABLE dispute_queue ADD COLUMN IF NOT EXISTS restored_by TEXT; -- self-reported admin actor, same convention as `reviewer`

-- Restoration can only ever happen once per dispute — this partial unique
-- index is a second line of defense behind the atomic UPDATE...WHERE claim
-- in db.restoreDisputeWin(), the same belt-and-suspenders pattern used
-- elsewhere (e.g. idx_transactions_idempotency).
CREATE INDEX IF NOT EXISTS idx_dispute_queue_restorable
    ON dispute_queue(id)
    WHERE status = 'won' AND restored = false;
