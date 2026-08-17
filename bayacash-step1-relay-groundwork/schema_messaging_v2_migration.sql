-- BayaCash — Messaging upgrades: fan-side blocking, image attachments, reports
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md. Builds on schema_messaging_migration.sql.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_messaging_migration.sql shipped one asymmetry on purpose: a creator
-- could block a conversation, a fan couldn't. That was fine for a
-- creator-facing "stop this fan" tool, but it left a fan with no way to stop
-- an unwanted creator message short of never opening the app again. This
-- migration closes that gap (blocked_by_fan, mirroring blocked_by_creator
-- exactly), adds a lightweight image attachment on a message (see
-- services/messaging.js for the size/mime validation — this table just
-- stores whatever already passed it), and adds an abuse-report queue so
-- either side can flag a conversation for admin review instead of the only
-- recourse being silent blocking.

-- ── Fan-side blocking (mirrors blocked_by_creator) ─────────────────────────
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS blocked_by_fan BOOLEAN NOT NULL DEFAULT false;

-- ── Image attachments ───────────────────────────────────────────────────
-- Stored as bytea, not a filesystem/object-store path — this codebase has
-- no upload/object-storage dependency anywhere else (KYC document photos
-- go the same route: base64 in the request body, see routes/payouts.js
-- idImageBase64), and chat images are small and rare enough (size-capped
-- in services/messaging.js) that adding S3/multer for this alone isn't
-- worth the new operational dependency. If message attachment volume ever
-- gets heavy, swap this column for an object-store URL — nothing else
-- about the schema needs to change, since callers already go through
-- db.getMessageAttachment() rather than reading the column directly.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS attachment_data BYTEA,
  ADD COLUMN IF NOT EXISTS attachment_mime TEXT,
  ADD COLUMN IF NOT EXISTS attachment_size INTEGER;

-- A message must have text, an attachment, or both — enforced at the
-- application layer (routes/messages.js) before insert, same "app decides,
-- DB just stores" convention as the rest of this file; no CHECK constraint
-- here since `body` already has a NOT NULL/app-level-required contract from
-- the original migration and loosening that at the DB layer isn't worth it
-- for a rule the route already enforces.

-- ── Abuse reports ───────────────────────────────────────────────────────
-- Either side of a conversation can report it (optionally pointing at one
-- specific message) for admin review — see routes/admin.js's
-- /message-reports queue, which follows the exact same shape as the
-- dispute queue (schema_dispute_queue_migration.sql): open items list for
-- review, a single resolve action records who closed it and why.
CREATE TABLE IF NOT EXISTS message_reports (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id   UUID NOT NULL REFERENCES conversations(id),

    -- Nullable: a report can flag the whole thread (e.g. persistent
    -- harassment across several messages) or one specific message.
    message_id        UUID REFERENCES messages(id),

    reported_by       TEXT NOT NULL CHECK (reported_by IN ('creator', 'fan')),
    reason            TEXT NOT NULL,

    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolved_by       TEXT,
    resolution_note   TEXT,

    created_at        TIMESTAMPTZ DEFAULT now(),
    resolved_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_message_reports_status
  ON message_reports(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_message_reports_conversation
  ON message_reports(conversation_id);
