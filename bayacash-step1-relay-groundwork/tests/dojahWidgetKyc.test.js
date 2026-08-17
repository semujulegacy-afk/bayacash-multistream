// tests/dojahWidgetKyc.test.js
//
// Covers services/providers/dojah.js getWidgetVerificationDetails(),
// parseWidgetNotification(), and verifyWidgetWebhookSignature() — the
// eKYC WIDGET section added for any-country KYC (see
// schema_dojah_widget_kyc_migration.sql). Same require.cache httpClient-stub
// pattern as tests/dojahBiometrics.test.js and tests/dojahKyc.test.js.
//
// Run with: node --test tests/dojahWidgetKyc.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.DOJAH_APP_ID     = process.env.DOJAH_APP_ID     || 'test-app-id-123';
process.env.DOJAH_SECRET_KEY = process.env.DOJAH_SECRET_KEY || 'test-secret-key-abc';

const httpClientPath = require.resolve('../services/httpClient');
const dojahPath = require.resolve('../services/providers/dojah');

function withStubbedHttpClient(stub, fn) {
  const savedHttp  = require.cache[httpClientPath];
  const savedDojah = require.cache[dojahPath];
  require.cache[httpClientPath] = { id: httpClientPath, filename: httpClientPath, loaded: true, exports: stub };
  delete require.cache[dojahPath];

  return Promise.resolve()
    .then(() => fn(require(dojahPath)))
    .finally(() => {
      if (savedHttp) require.cache[httpClientPath] = savedHttp; else delete require.cache[httpClientPath];
      if (savedDojah) require.cache[dojahPath] = savedDojah; else delete require.cache[dojahPath];
    });
}

// A representative payload matching the shape confirmed against Dojah's
// current docs for both the webhook and GET /api/v1/kyc/verification —
// no `entity` wrapper, unlike lookupId()/analyzeDocument().
function sampleNotification(overrides = {}) {
  return {
    reference_id: 'DJ-abc123',
    verification_status: 'Completed',
    status: true,
    data: {
      id: {
        status: true,
        data: {
          id_data: {
            first_name: 'Jane',
            last_name: 'Doe',
            middle_name: null,
            date_of_birth: '1990-01-01',
            document_type: 'passport',
          },
        },
      },
      selfie: { status: true },
      countries: { data: { country: 'UG' } },
    },
    ...overrides,
  };
}

describe('getWidgetVerificationDetails() — GET /api/v1/kyc/verification', () => {
  test('sends reference_id as a query param, not a body', async () => {
    let capturedUrl = null;
    let capturedParams = null;
    const stub = {
      get: async (url, opts) => {
        capturedUrl = url;
        capturedParams = opts.params;
        return { data: sampleNotification() };
      },
    };
    await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.getWidgetVerificationDetails({ referenceId: 'DJ-abc123' })
    );
    assert.ok(capturedUrl.endsWith('/api/v1/kyc/verification'));
    assert.deepEqual(capturedParams, { reference_id: 'DJ-abc123' });
  });

  test('throws if referenceId is missing', async () => {
    const stub = { get: async () => ({ data: {} }) };
    await assert.rejects(
      () => withStubbedHttpClient(stub, (dojahStubbed) => dojahStubbed.getWidgetVerificationDetails({})),
      /referenceId is required/
    );
  });

  test('an HTTP error response is classified, not thrown', async () => {
    const stub = {
      get: async () => {
        const e = new Error('Request failed with status code 500');
        e.response = { status: 500, data: { message: 'Internal error' } };
        throw e;
      },
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.getWidgetVerificationDetails({ referenceId: 'DJ-abc123' })
    );
    assert.equal(result.outcome, 'transient_error');
    assert.equal(result.httpStatus, 500);
  });

  test('a network error with no HTTP response is rethrown for the caller to handle', async () => {
    const stub = {
      get: async () => { const e = new Error('timeout'); e.code = 'ECONNABORTED'; throw e; },
    };
    await assert.rejects(
      () => withStubbedHttpClient(stub, (dojahStubbed) => dojahStubbed.getWidgetVerificationDetails({ referenceId: 'DJ-abc123' })),
      /timeout/
    );
  });
});

describe('parseWidgetNotification()', () => {
  test('extracts name/DOB/document type/country and both check statuses', () => {
    const dojahMod = require(dojahPath);
    const result = dojahMod.parseWidgetNotification(sampleNotification());
    assert.equal(result.referenceId, 'DJ-abc123');
    assert.equal(result.verificationStatus, 'Completed');
    assert.equal(result.overallStatus, true);
    assert.equal(result.idCheckPassed, true);
    assert.equal(result.selfieCheckPassed, true);
    assert.equal(result.officialFullName, 'Jane Doe');
    assert.equal(result.officialDob, '1990-01-01');
    assert.equal(result.documentType, 'passport');
    assert.equal(result.documentCountry, 'UG');
  });

  test('a Failed document check is reflected as idCheckPassed: false, not thrown', () => {
    const dojahMod = require(dojahPath);
    const payload = sampleNotification({ verification_status: 'Failed', status: false });
    payload.data.id.status = false;
    const result = dojahMod.parseWidgetNotification(payload);
    assert.equal(result.verificationStatus, 'Failed');
    assert.equal(result.idCheckPassed, false);
  });

  test('missing id_data yields null name/dob rather than throwing', () => {
    const dojahMod = require(dojahPath);
    const payload = sampleNotification();
    payload.data.id.data = {};
    const result = dojahMod.parseWidgetNotification(payload);
    assert.equal(result.officialFullName, null);
    assert.equal(result.officialDob, null);
  });

  test('an empty/malformed payload never throws', () => {
    const dojahMod = require(dojahPath);
    const result = dojahMod.parseWidgetNotification({});
    assert.equal(result.referenceId, null);
    assert.equal(result.idCheckPassed, false);
    assert.equal(result.selfieCheckPassed, false);
  });
});

describe('verifyWidgetWebhookSignature()', () => {
  function sign(body, secret) {
    return crypto.createHmac('sha256', secret).update(body).digest('hex');
  }

  test('accepts a correctly-signed body', () => {
    const dojahMod = require(dojahPath);
    const body = JSON.stringify(sampleNotification());
    const sig = sign(body, process.env.DOJAH_SECRET_KEY);
    assert.equal(dojahMod.verifyWidgetWebhookSignature(body, sig), true);
  });

  test('rejects a body signed with the wrong secret', () => {
    const dojahMod = require(dojahPath);
    const body = JSON.stringify(sampleNotification());
    const sig = sign(body, 'not-the-real-secret');
    assert.equal(dojahMod.verifyWidgetWebhookSignature(body, sig), false);
  });

  test('rejects a tampered body (valid signature, different payload)', () => {
    const dojahMod = require(dojahPath);
    const body = JSON.stringify(sampleNotification());
    const sig = sign(body, process.env.DOJAH_SECRET_KEY);
    const tamperedBody = JSON.stringify(sampleNotification({ verification_status: 'Failed' }));
    assert.equal(dojahMod.verifyWidgetWebhookSignature(tamperedBody, sig), false);
  });

  test('fails closed on a missing signature header', () => {
    const dojahMod = require(dojahPath);
    const body = JSON.stringify(sampleNotification());
    assert.equal(dojahMod.verifyWidgetWebhookSignature(body, undefined), false);
  });

  test('fails closed on a missing raw body', () => {
    const dojahMod = require(dojahPath);
    const sig = sign('{}', process.env.DOJAH_SECRET_KEY);
    assert.equal(dojahMod.verifyWidgetWebhookSignature(undefined, sig), false);
  });

  test('fails closed on a malformed (non-hex) signature rather than throwing', () => {
    const dojahMod = require(dojahPath);
    const body = JSON.stringify(sampleNotification());
    assert.equal(dojahMod.verifyWidgetWebhookSignature(body, 'not-valid-hex!!'), false);
  });

  test('fails closed when DOJAH_SECRET_KEY is unset', async () => {
    const savedSecret = process.env.DOJAH_SECRET_KEY;
    delete process.env.DOJAH_SECRET_KEY;
    try {
      delete require.cache[dojahPath];
      const dojahMod = require(dojahPath);
      const body = JSON.stringify(sampleNotification());
      const sig = sign(body, savedSecret);
      assert.equal(dojahMod.verifyWidgetWebhookSignature(body, sig), false);
    } finally {
      process.env.DOJAH_SECRET_KEY = savedSecret;
      delete require.cache[dojahPath];
    }
  });
});
