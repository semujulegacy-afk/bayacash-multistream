-- BayaCash — Digital products: add PHYSICAL as a fourth sellable type
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- MUSIC/MERCH/VIDEO are all "pay, then unlock an S3 file" — BayaCash does
-- the entire fulfillment itself. Physical merch (a t-shirt, a signed print,
-- a vinyl) can't work that way: BayaCash has no warehouse, no courier
-- relationship, and no way to know a package actually arrived. The
-- creator is the only party who can pack and ship the item, so this
-- migration adds exactly what that hand-off needs and nothing more:
--   1. A shipping address captured from the fan AT CHECKOUT (before the
--      charge, same moment payerEmail/payerPhone are captured) and carried
--      on the transaction until the purchase is fulfilled.
--   2. A creator-owned fulfillment record — pending → shipped → delivered
--      (or cancelled) — with a tracking number the creator enters by hand,
--      because BayaCash has no carrier integration to pull it from.
--   3. An optional per-product shipping_fee, since a physical item has a
--      real postage cost a creator needs to recover that a digital
--      download never does.
--
-- PHYSICAL reuses the digital_products/digital_product_purchases tables
-- (same "resolve price server-side, ride the transactions ledger as an
-- ordinary tip row" design as every other product type) but explicitly
-- carries NO file — see chk_no_file_on_physical below. There is nothing
-- to download; the fan is being sold a physical object the creator mails
-- them, not a link.

-- ── digital_products: PHYSICAL as a type, plus shipping-only fields ────────

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'digital_products_type_check'
  ) THEN
    ALTER TABLE digital_products DROP CONSTRAINT digital_products_type_check;
  END IF;
  ALTER TABLE digital_products ADD CONSTRAINT digital_products_type_check
    CHECK (type IN ('MUSIC', 'MERCH', 'VIDEO', 'PHYSICAL'));
END $$;

-- Flat shipping fee, in the product's own currency, added on top of price
-- at checkout (see services/digitalProducts.js resolvePurchaseAmount()).
-- NULL is treated as "no separate shipping charge" (postage folded into
-- price). Only ever meaningful for PHYSICAL — enforced below.
ALTER TABLE digital_products ADD COLUMN IF NOT EXISTS shipping_fee NUMERIC(18,2)
  CHECK (shipping_fee IS NULL OR shipping_fee >= 0);

-- Informational only (shown on the storefront listing) — where the
-- creator ships from, and any processing-time note ("ships within 5-7
-- business days"). Neither gates checkout; both help a fan decide before
-- paying for something BayaCash itself has no visibility into shipping.
ALTER TABLE digital_products ADD COLUMN IF NOT EXISTS ships_from_country TEXT;
ALTER TABLE digital_products ADD COLUMN IF NOT EXISTS processing_note TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_shipping_fee_physical_only'
  ) THEN
    ALTER TABLE digital_products ADD CONSTRAINT chk_shipping_fee_physical_only CHECK (
      shipping_fee IS NULL OR type = 'PHYSICAL'
    );
  END IF;
END $$;

-- A PHYSICAL product is never a file purchase — no full file, no preview.
-- Mirrors chk_preview_only_on_music_or_video's "type-gates-columns"
-- pattern, but blocks file_key too since PHYSICAL is the first type with
-- nothing to store in S3 at all.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_no_file_on_physical'
  ) THEN
    ALTER TABLE digital_products ADD CONSTRAINT chk_no_file_on_physical CHECK (
      type <> 'PHYSICAL' OR (
        file_key IS NULL AND file_name IS NULL AND file_size_bytes IS NULL AND
        preview_file_key IS NULL AND preview_duration_seconds IS NULL
      )
    );
  END IF;
END $$;

-- ── transactions: carry the shipping address from checkout through to ─────
-- ── the webhook that creates the fulfillment record ────────────────────────
-- A JSONB blob (name/phone/line1/line2/city/state/postalCode/country),
-- not seven separate columns — same "structured payload, not a wide fixed
-- schema" convention as notifications.data / creator_webhooks.payload.
-- Captured once at POST /api/checkout/process-tip (before the charge) and
-- read back by routes/webhooks.js creditCreatorIfNeeded() → 
-- services/digitalProducts.js fulfillPurchase() once payment is confirmed.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS shipping_address JSONB;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_shipping_only_on_physical_product'
  ) THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_shipping_only_on_physical_product CHECK (
      shipping_address IS NULL OR product_type = 'PHYSICAL'
    );
  END IF;
END $$;

-- ── digital_product_purchases: the creator-owned fulfillment record ───────
-- Every existing purchase (MUSIC/MERCH/VIDEO) defaults to fulfillment_status
-- = 'pending' too, but is functionally irrelevant for them — a download
-- purchase is fulfilled the instant the row exists. This column only does
-- real work for PHYSICAL rows, where it's the creator's shipping queue.

ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS shipping_address JSONB;

ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS fulfillment_status TEXT
  NOT NULL DEFAULT 'pending';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_fulfillment_status'
  ) THEN
    ALTER TABLE digital_product_purchases ADD CONSTRAINT chk_fulfillment_status CHECK (
      fulfillment_status IN ('pending', 'shipped', 'delivered', 'cancelled')
    );
  END IF;
END $$;

-- Entered by hand by the creator — BayaCash has no carrier API to pull
-- these from. tracking_carrier is free text ("DHL", "national post",
-- "hand delivery") rather than an enum, since supported carriers vary
-- wildly across the creator's country.
ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS tracking_carrier TEXT;
ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS tracking_number  TEXT;
ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS shipped_at       TIMESTAMPTZ;
ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS delivered_at     TIMESTAMPTZ;

-- Short free-text note a creator can attach to an order (e.g. "out of
-- stock, refunding" / "delayed by customs") — shown to the fan alongside
-- the status on "My purchases", so a stalled order isn't a silent one.
ALTER TABLE digital_product_purchases ADD COLUMN IF NOT EXISTS creator_note TEXT;

-- The creator's fulfillment queue (routes/products.js GET /manage/orders)
-- filters/sorts on this constantly — only rows that actually carry a
-- shipping address (i.e. PHYSICAL purchases) ever need to show up there.
CREATE INDEX IF NOT EXISTS idx_purchases_fulfillment_status
  ON digital_product_purchases(fulfillment_status)
  WHERE shipping_address IS NOT NULL;
