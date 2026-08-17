-- BayaCash — Messaging: order-linked system updates for PHYSICAL purchases
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — idempotent throughout.
-- Purely additive per DEPLOY_SAFETY.md.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- schema_messaging_migration.sql gives a fan and creator a chat thread, but
-- only once one side deliberately opens it. For a PHYSICAL order, the fan
-- and creator need a place to sort out delivery details (a landmark, a
-- gate code, "which rider is coming") from the moment the order exists —
-- and both sides benefit from the platform itself dropping status changes
-- ("shipped", "rider assigned", "delivered") straight into that same
-- thread, instead of the creator having to type them out by hand or the
-- fan having to go check a separate order page.
--
-- This adds exactly two things to the existing messages table:
--   1. A 'system' sender_type, for platform-generated updates that aren't
--      authored by either party but belong in the conversation anyway.
--   2. An optional order_purchase_id, so a message (system or human) can
--      be tagged as being about a specific order — useful once a
--      creator/fan pair has bought more than one physical item from each
--      other and the thread would otherwise mix multiple orders together.
--
-- Deliberately NOT a new table / new "order thread" concept — a creator
-- and a fan still get exactly ONE conversation (schema_messaging_migration
-- .sql's UNIQUE(creator_id, fan_id) is untouched), matching how
-- routes/messages.js already renders a single inbox thread per fan. Order
-- messages just live inside that same thread, tagged for context.

-- ── messages: allow a 'system' sender ──────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'messages_sender_type_check'
  ) THEN
    ALTER TABLE messages DROP CONSTRAINT messages_sender_type_check;
  END IF;
  ALTER TABLE messages ADD CONSTRAINT messages_sender_type_check
    CHECK (sender_type IN ('creator', 'fan', 'system'));
END $$;

-- ── messages: tag a message to the order it's about (optional) ────────────
-- Free-text FK-style reference to digital_product_purchases.purchase_id
-- (TEXT, "purch_xxx" — see schema_digital_products_migration.sql), not a
-- hard foreign key: a purchase row is never deleted, but keeping this a
-- plain reference matches the loose-coupling convention transactions.
-- shipping_address and creator_webhooks.payload already use for
-- cross-table context in this codebase.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS order_purchase_id TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_order_purchase
  ON messages(order_purchase_id)
  WHERE order_purchase_id IS NOT NULL;
