-- BayaCash — Creator/fan direct messaging migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Lets a fan and a creator exchange text messages. Either side can OPEN a
-- conversation, but only with someone they have a real prior relationship
-- with — both directions gated by hasFanTippedCreator() in services/db.js
-- (a fan can message a creator they've tipped; a creator can message a fan
-- who has tipped them). A fan account with zero tips to a creator can't
-- reach that creator, and a creator can't reach an arbitrary fan who has
-- never supported them — this keeps the feature a channel between people
-- who've already interacted, not an open inbox or a cold-outreach/
-- marketing-blast tool. See services/messaging.js for both entry points
-- (startConversation for the fan side, startConversationWithFan for the
-- creator side) and schema_fan_accounts_migration.sql for how a tip gets
-- linked to a fan_id in the first place.
--
-- A creator can additionally block a conversation (blocked_by_creator) to
-- stop further messages from that fan without losing the message history —
-- the one asymmetry left once both sides can open a thread.

CREATE TABLE IF NOT EXISTS conversations (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id            UUID NOT NULL REFERENCES creators(id),
    fan_id                UUID NOT NULL REFERENCES fans(id),

    -- Set by the creator (routes/messages.js block/unblock). Blocks further
    -- fan-sent messages on this conversation only — never a platform-wide
    -- fan ban, and never retroactively hides messages already sent.
    blocked_by_creator    BOOLEAN NOT NULL DEFAULT false,

    -- Denormalized unread counters, maintained alongside each insert in the
    -- same statement/transaction as the message row (see
    -- services/db.js insertMessage()) — avoids a COUNT(*) scan over
    -- messages every time a conversation list is rendered, same tradeoff
    -- services/db.js already makes elsewhere (e.g. creators.balance).
    creator_unread_count  INTEGER NOT NULL DEFAULT 0,
    fan_unread_count      INTEGER NOT NULL DEFAULT 0,

    last_message_at       TIMESTAMPTZ,
    created_at             TIMESTAMPTZ DEFAULT now(),
    updated_at             TIMESTAMPTZ DEFAULT now(),

    -- One conversation per creator/fan pair — a second "start" just returns
    -- the existing thread (see getOrCreateConversation()), same
    -- get-or-create idiom as schema_costream_split_tip_migration.sql uses
    -- for paired creators.
    UNIQUE (creator_id, fan_id)
);

CREATE INDEX IF NOT EXISTS idx_conversations_creator
  ON conversations(creator_id, last_message_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_conversations_fan
  ON conversations(fan_id, last_message_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS messages (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id  UUID NOT NULL REFERENCES conversations(id),
    sender_type      TEXT NOT NULL CHECK (sender_type IN ('creator', 'fan')),

    -- Plain text only, length-capped at the application layer (see
    -- MAX_MESSAGE_LEN in routes/messages.js) — no HTML/markdown rendering
    -- anywhere this is displayed, so there's no XSS surface here the way
    -- routes/overlay.js's escapeHtml had to guard against for creator-set
    -- profile fields (those render into an unauthenticated public page;
    -- these render only inside each participant's own authenticated inbox).
    body             TEXT NOT NULL,

    read_at          TIMESTAMPTZ,
    created_at       TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON messages(conversation_id, created_at ASC);
