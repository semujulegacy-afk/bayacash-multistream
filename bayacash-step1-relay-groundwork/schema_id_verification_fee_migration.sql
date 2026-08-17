-- BayaCash — ID verification fee migration
-- Run ONCE against an existing (already-deployed) BayaCash database.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- KYC identity verification (schema_kyc_migration.sql / services/providers/
-- dojah.js) has always been a cost BayaCash absorbed on the platform's
-- own dime. King wants that cost passed to the creator instead, as a
-- one-time flat fee deducted from their FIRST fiat withdrawal only —
-- every withdrawal after that goes out at the normal provider-fee-only
-- rate. (Scoped to the fiat /withdraw rail only, not crypto — see
-- services/feeEngine.js applyIdVerificationFee() for why.)
--
-- id_verification_fee_charged is the source of truth for "has this
-- creator's first withdrawal already had the fee applied". It's checked
-- and flipped atomically inside the same locked UPDATE that debits the
-- withdrawal amount (services/db.js adjustCreatorBalance()), so two
-- concurrent withdrawal requests can never both apply the fee, and a
-- reversed/failed withdrawal correctly un-flips it back to false so the
-- fee is retried on the creator's next actual withdrawal.

ALTER TABLE creators
    ADD COLUMN IF NOT EXISTS id_verification_fee_charged BOOLEAN NOT NULL DEFAULT false;

-- Records the exact amount charged on the transaction row that carried it,
-- for statements/receipts/support — NULL on every transaction that didn't
-- include it (i.e. every transaction except a creator's flagged first
-- withdrawal).
ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS id_verification_fee NUMERIC(18,2);
