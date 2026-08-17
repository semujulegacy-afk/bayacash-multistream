-- BayaCash — Fan currency migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
-- Safe to run on a fresh DB too — every statement is idempotent
-- (ADD COLUMN IF NOT EXISTS).
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Every fan used to be charged in the CREATOR's currency, regardless of
-- where the fan actually was — a Ghanaian fan tipping a Ugandan creator
-- was charged and shown prices in UGX, not GHS. routes/checkout.js now
-- lets the fan select their own country and charges them in their own
-- currency (via services/countryCurrency.js + services/fx.js), while the
-- ledger — currency, tip_amount, network_fee, total_charged, platform_fee,
-- creator_receives — stays in the CREATOR's currency exactly as before, so
-- every existing consumer (routes/webhooks.js crediting/hold logic,
-- notifier.js emails, routes/admin.js reporting) keeps working completely
-- unmodified.
--
-- fan_currency / fan_total_charged record what the fan ACTUALLY paid, in
-- their own currency, purely for their receipt and for audit/reconciliation
-- if a currency-conversion dispute ever comes up. Both are nullable: NULL
-- means the fan was charged in the creator's currency (either no country
-- was sent, or FX conversion wasn't available and checkout fell back to
-- the creator's currency — see resolveFanCharge() in routes/checkout.js).

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS fan_currency       TEXT;
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS fan_total_charged  NUMERIC(18,2);

-- Same reasoning as chk_gift_only_on_tip in schema_gift_catalog_migration.sql:
-- a fan-currency charge only ever applies to a 'tip' row, never a withdrawal.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_fan_currency_only_on_tip'
  ) THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_fan_currency_only_on_tip CHECK (
      fan_currency IS NULL OR type = 'tip'
    );
  END IF;
END $$;
