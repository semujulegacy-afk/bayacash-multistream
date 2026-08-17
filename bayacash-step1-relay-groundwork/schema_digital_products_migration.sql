-- BayaCash — Digital products migration (merch downloads + music/beats sales)
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Creators want to sell one-off digital goods (beats/tracks with no
-- streaming and no royalty split — a straight paid download — and digital
-- merch) directly to fans, reusing the exact checkout/fee-split machinery
-- tips and gifts already go through. This mirrors the gift-catalog fix
-- (schema_gift_catalog_migration.sql): the price for a purchase is NEVER
-- trusted from the client, it is resolved server-side (services/
-- digitalProducts.js) from the digital_products row, exactly like
-- services/giftCatalog.js already does for gifts.
--
-- Purchases ride the existing `transactions` table as ordinary type='tip'
-- rows (same as gifts) so hold/release, refunds, payouts, disputes,
-- reconciliation, and the whole ledger keep working completely unchanged.
-- product_id/product_name/product_type are nullable sibling columns to
-- gift_id/gift_name, enforced NULL-unless-tip the same way.
--
-- digital_products is the creator's catalog (what's for sale).
-- digital_product_purchases is the fulfillment record created once a
-- purchase's transaction is credited (routes/webhooks.js
-- creditCreatorIfNeeded) — it's what actually unlocks the download link,
-- kept separate from `transactions` because a purchase can be
-- re-delivered/re-downloaded many times after the one-time charge.

CREATE TABLE IF NOT EXISTS digital_products (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id          TEXT UNIQUE NOT NULL,          -- prod_xxx — app-generated public ID
    creator_id          UUID REFERENCES creators(id) NOT NULL,

    type                TEXT NOT NULL CHECK (type IN ('MUSIC', 'MERCH')),
    title               TEXT NOT NULL,
    description         TEXT,
    price               NUMERIC(18,2) NOT NULL CHECK (price >= 0),
    currency            TEXT NOT NULL,

    cover_image_url     TEXT,

    -- Storage keys (S3) — see services/productFiles.js. The full file is
    -- never served publicly; only a short-lived presigned URL is issued
    -- after a verified purchase. preview_file_key is the ONLY thing ever
    -- served without auth, and only for type='MUSIC'.
    file_key            TEXT,
    file_name           TEXT,
    file_size_bytes     BIGINT,
    preview_file_key    TEXT,                          -- 15-20s clip, MUSIC only
    preview_duration_seconds SMALLINT CHECK (preview_duration_seconds IS NULL OR preview_duration_seconds BETWEEN 5 AND 30),

    status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),

    created_at          TIMESTAMPTZ DEFAULT now(),
    updated_at          TIMESTAMPTZ DEFAULT now(),

    -- MUSIC products carry a preview; MERCH never does (no "sample" concept
    -- for a downloadable file that isn't audio).
    CONSTRAINT chk_preview_only_on_music CHECK (
        type = 'MUSIC' OR (preview_file_key IS NULL AND preview_duration_seconds IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_digital_products_creator
  ON digital_products(creator_id, status);

CREATE INDEX IF NOT EXISTS idx_digital_products_product_id
  ON digital_products(product_id);

-- Product columns on transactions, mirroring gift_id/gift_name exactly.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS product_id   TEXT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS product_name TEXT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS product_type TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_only_on_tip'
  ) THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_product_only_on_tip CHECK (
      product_id IS NULL OR type = 'tip'
    );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_transactions_product
  ON transactions(creator_id, product_id)
  WHERE product_id IS NOT NULL;

-- Fulfillment record. One row per successfully credited purchase — created
-- by routes/webhooks.js creditCreatorIfNeeded() the moment the underlying
-- transaction is credited, same place gift alerts/goal progress are
-- triggered. download_token is a separate opaque value from transaction_id
-- so a leaked transaction_id (which appears in receipts, dashboards, and
-- refund UIs) can never be used to pull the file.
CREATE TABLE IF NOT EXISTS digital_product_purchases (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    purchase_id         TEXT UNIQUE NOT NULL,           -- purch_xxx
    product_id          UUID REFERENCES digital_products(id) NOT NULL,
    transaction_id      TEXT REFERENCES transactions(transaction_id) NOT NULL,
    fan_id              UUID,                           -- nullable, guest purchases allowed (same as tips)
    payer_email         TEXT,

    download_token      TEXT UNIQUE NOT NULL DEFAULT encode(gen_random_bytes(24), 'hex'),
    download_count      INT NOT NULL DEFAULT 0,
    last_downloaded_at  TIMESTAMPTZ,

    created_at          TIMESTAMPTZ DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_transaction
  ON digital_product_purchases(transaction_id);

CREATE INDEX IF NOT EXISTS idx_purchases_fan
  ON digital_product_purchases(fan_id)
  WHERE fan_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_purchases_download_token
  ON digital_product_purchases(download_token);
