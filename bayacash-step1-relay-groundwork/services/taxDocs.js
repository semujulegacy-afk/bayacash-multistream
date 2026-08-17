// services/taxDocs.js
//
// Backs creator_tax_info (see schema_tax_docs_migration.sql). This is
// deliberately NOT a real e-filing integration (no 1099 generation/e-file —
// that needs a licensed third party like Track1099 or Tax1099). What this
// gives King today: (1) a place for a creator to self-report their tax
// identity so support/finance has a record, and (2) a downloadable annual
// earnings statement a creator can hand to their own accountant, and (3)
// an admin view of who's earned enough to plausibly need a 1099-NEC (US
// $600/yr threshold, configurable) but hasn't submitted anything yet.

const db = require('./db');

const US_REPORTING_THRESHOLD = Number(process.env.TAX_US_THRESHOLD || 600);

async function submitTaxInfo(username, { legalName, taxCountry, formType, taxId }) {
  const taxIdLast4 = taxId ? String(taxId).slice(-4) : null;
  return db.upsertTaxInfo(username, { legalName, taxCountry, formType, taxIdLast4 });
}

async function getAnnualStatement(username, year) {
  const earnings = await db.getAnnualEarningsForCreator(username, year);
  const taxInfo = await db.getTaxInfo(username);
  return {
    ...earnings,
    taxInfoOnFile: !!taxInfo,
    generatedAt: new Date().toISOString(),
  };
}

// Admin compliance sweep — creators who plausibly crossed the US 1099-NEC
// threshold in `year` but have no tax info on file. Flag-only: never blocks
// a payout, purely a list for finance/ops to follow up on.
async function listFlaggedCreators(year) {
  return db.listCreatorsOverThresholdMissingTaxInfo(year, US_REPORTING_THRESHOLD);
}

module.exports = {
  US_REPORTING_THRESHOLD,
  submitTaxInfo,
  getAnnualStatement,
  listFlaggedCreators,
};
