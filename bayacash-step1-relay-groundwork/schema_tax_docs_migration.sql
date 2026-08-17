-- BayaCash — Tax documentation migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Self-reported creator tax info (W-9/W-8BEN-style) plus a way for admins
-- to see who's earned enough in a year to need it but hasn't submitted.
-- Annual earnings themselves are computed on the fly from the existing
-- transactions table (services/db.js getAnnualEarningsForCreator) — not
-- duplicated into a summary table, to avoid a second source of truth that
-- can drift from the ledger.
--
-- Only the last 4 digits of any submitted tax ID are stored — see
-- services/db.js upsertTaxInfo for why the full number is never persisted.

CREATE TABLE IF NOT EXISTS creator_tax_info (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id     UUID UNIQUE REFERENCES creators(id) NOT NULL,
    legal_name     TEXT NOT NULL,
    tax_country    TEXT NOT NULL,   -- 2-letter ISO
    form_type      TEXT NOT NULL CHECK (form_type IN ('W9', 'W8BEN', 'W8BENE', 'OTHER')),
    tax_id_last4   TEXT,
    status         TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'verified')),
    submitted_at   TIMESTAMPTZ DEFAULT now()
);
