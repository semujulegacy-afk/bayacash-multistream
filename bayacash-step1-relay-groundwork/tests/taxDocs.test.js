// tests/taxDocs.test.js
//
// Tests the pure-logic pieces of services/taxDocs.js: the TIN-truncation
// behavior in submitTaxInfo (only the last 4 digits of a submitted tax ID
// ever get passed down toward persistence) and the reporting threshold
// default. getAnnualStatement/listFlaggedCreators need a real Postgres
// connection and aren't exercised here.

const { test, describe, mock } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../services/db');

describe('submitTaxInfo — TIN truncation', () => {
  test('only passes the last 4 digits of taxId down to db.upsertTaxInfo', async (t) => {
    const upsertMock = t.mock.method(db, 'upsertTaxInfo', async (username, fields) => fields);
    const taxDocs = require('../services/taxDocs');

    const result = await taxDocs.submitTaxInfo('testcreator', {
      legalName:  'Jane Doe',
      taxCountry: 'US',
      formType:   'W9',
      taxId:      '123-45-6789',
    });

    assert.equal(result.taxIdLast4, '6789');
    assert.equal(upsertMock.mock.calls.length, 1);
    assert.equal(upsertMock.mock.calls[0].arguments[1].taxIdLast4, '6789');
    // The full taxId is never forwarded anywhere past this function.
    assert.equal(upsertMock.mock.calls[0].arguments[1].taxId, undefined);
  });

  test('handles a missing taxId gracefully (null, not a crash)', async (t) => {
    t.mock.method(db, 'upsertTaxInfo', async (username, fields) => fields);
    const taxDocs = require('../services/taxDocs');

    const result = await taxDocs.submitTaxInfo('testcreator', {
      legalName: 'Jane Doe', taxCountry: 'US', formType: 'W9', taxId: null,
    });
    assert.equal(result.taxIdLast4, null);
  });
});

describe('US_REPORTING_THRESHOLD', () => {
  test('defaults to 600 (US 1099-NEC threshold) when env var is unset', () => {
    delete process.env.TAX_US_THRESHOLD;
    // Re-require fresh so the module-level constant re-evaluates the env var.
    delete require.cache[require.resolve('../services/taxDocs')];
    const taxDocs = require('../services/taxDocs');
    assert.equal(taxDocs.US_REPORTING_THRESHOLD, 600);
  });
});
