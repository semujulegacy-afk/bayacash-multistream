-- BayaCash — In-app notification center migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Email (services/notifier.js), push (services/pushNotifications.js), and
-- outbound webhooks (services/creatorWebhooks.js) all fire independently
-- for the same underlying events (tip received, payout failed, dispute
-- opened, KYC decision, ...). None of them are tied together into a
-- history a creator can scroll through in the dashboard — if a push
-- notification is missed and the email lands in spam, there is currently
-- no fallback view at all. This table is that fallback: one durable,
-- in-app row per notification-worthy event, written alongside (not instead
-- of) the existing email/push dispatch. See services/notifications.js for
-- the writer/reader and routes/notifications.js for the creator-facing API.

CREATE TABLE IF NOT EXISTS creator_notifications (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id  UUID REFERENCES creators(id) NOT NULL,
    type        TEXT NOT NULL,   -- e.g. 'tip.received', 'payout.failed', 'dispute.opened', 'kyc.decision'
    title       TEXT NOT NULL,
    body        TEXT,
    data        JSONB,           -- structured payload (amount, txId, disputeId, ...) for deep-linking in the dashboard
    read_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ DEFAULT now()
);

-- The dashboard's core queries: "unread count" and "recent history, newest
-- first" — same partial/composite index shape used elsewhere in this
-- codebase (e.g. idx_webhook_delivery_due, idx_dispute_queue_creator).
CREATE INDEX IF NOT EXISTS idx_creator_notifications_feed
    ON creator_notifications(creator_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_creator_notifications_unread
    ON creator_notifications(creator_id)
    WHERE read_at IS NULL;
