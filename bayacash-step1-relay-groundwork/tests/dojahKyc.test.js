// tests/dojahKyc.test.js
//
// Covers services/providers/dojah.js — the pure, no-network parts: endpoint
// coverage resolution, client-side ID-number format sanity checks, HTTP
// error classification, and the loose name-match fraud check. lookupId()
// itself (the actual HTTP call) is intentionally not tested here — same
// convention as tests/checkoutValidation.test.js and tests/kycGate.test.js,
// which test pure logic rather than mocking axios.
//
// Run with: node --test tests/dojahKyc.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.DOJAH_APP_ID     = process.env.DOJAH_APP_ID     || 'test-app-id-123';
process.env.DOJAH_SECRET_KEY = process.env.DOJAH_SECRET_KEY || 'test-secret-key-abc';

const dojah = require('../services/providers/dojah');

describe('isSupported() — documented Dojah government-ID lookup coverage only', () => {
  test('supports the documented combinations', () => {
    assert.equal(dojah.isSupported('UG', 'national_id'), true);
    assert.equal(dojah.isSupported('KE', 'national_id'), true);
    assert.equal(dojah.isSupported('KE', 'passport'), true);
    assert.equal(dojah.isSupported('NG', 'national_id'), true);
    assert.equal(dojah.isSupported('NG', 'drivers_license'), true);
    assert.equal(dojah.isSupported('NG', 'voter_id'), true);
    assert.equal(dojah.isSupported('ZA', 'national_id'), true);
    assert.equal(dojah.isSupported('GH', 'national_id'), true);
    assert.equal(dojah.isSupported('ZW', 'national_id'), true);
    assert.equal(dojah.isSupported('AO', 'national_id'), true);
  });

  test('is case-insensitive on country code', () => {
    assert.equal(dojah.isSupported('ke', 'national_id'), true);
  });

  test('does not guess coverage for countries/ID types Dojah does not document as a personal-identity lookup', () => {
    // Zambia's only Dojah personal-ID endpoint (NRC lookup) returns a
    // taxpayer registry record, not a discrete name + date-of-birth
    // identity record — see the comment in dojah.js for why this is
    // deliberately left out, same reasoning the old Smile ID integration
    // used to exclude Zambia.
    assert.equal(dojah.isSupported('ZM', 'national_id'), false);
    // Canada/UK/US: Dojah's eKYC for these is a name+DOB+address "2+2
    // matching" POST returning a pass/fail verdict, not an ID-number
    // lookup returning a name — a different shape than this file
    // normalizes, and one this schema has no address fields for. See the
    // comment above ENDPOINT_MAP in dojah.js.
    assert.equal(dojah.isSupported('CA', 'national_id'), false);
    assert.equal(dojah.isSupported('GB', 'national_id'), false);
    assert.equal(dojah.isSupported('US', 'national_id'), false);
    // PawaPay countries with no documented Dojah lookup coverage at all.
    assert.equal(dojah.isSupported('TZ', 'national_id'), false);
    assert.equal(dojah.isSupported('RW', 'national_id'), false);
    // A combination that isn't documented even for a supported country.
    assert.equal(dojah.isSupported('UG', 'passport'), false);
    assert.equal(dojah.isSupported('NG', 'passport'), false);
  });

  test('unknown country returns false rather than throwing', () => {
    assert.equal(dojah.isSupported('XX', 'national_id'), false);
    assert.equal(dojah.isSupported(undefined, 'national_id'), false);
  });
});

describe('resolveEndpoint() — per-country endpoint descriptors', () => {
  test('returns the documented path + query param for a supported combination', () => {
    assert.equal(dojah.resolveEndpoint('UG', 'national_id').path, '/api/v1/ug/kyc/nin');
    assert.equal(dojah.resolveEndpoint('UG', 'national_id').param, 'nin');
    assert.equal(dojah.resolveEndpoint('NG', 'drivers_license').path, '/api/v1/kyc/dl');
    assert.equal(dojah.resolveEndpoint('NG', 'drivers_license').param, 'license_number');
    assert.equal(dojah.resolveEndpoint('AO', 'national_id').path, '/api/v1/ao/kyc/nin');
    assert.equal(dojah.resolveEndpoint('AO', 'national_id').param, 'id');
  });

  test('Angola parseEntity() normalizes first_name/last_name into officialFullName, and has no DOB field to report', () => {
    const entry = dojah.resolveEndpoint('AO', 'national_id');
    const parsed = entry.parseEntity({ first_name: 'JOHN', last_name: 'MUSA', id_number: '001234567898665', active: 'Ativo' });
    assert.equal(parsed.officialFullName, 'JOHN MUSA');
    assert.equal(parsed.officialDob, null);
  });

  test('returns null for an unsupported combination', () => {
    assert.equal(dojah.resolveEndpoint('ZM', 'national_id'), null);
  });
});

describe('isPlausibleIdNumber() — client-side format sanity check', () => {
  test('validates against known national-ID formats', () => {
    assert.equal(dojah.isPlausibleIdNumber('ZA', 'national_id', '1234567890123'), true);  // 13 digits
    assert.equal(dojah.isPlausibleIdNumber('ZA', 'national_id', '123'), false);            // too short
    assert.equal(dojah.isPlausibleIdNumber('UG', 'national_id', 'CM123456789012'), true);  // 14 alnum
    assert.equal(dojah.isPlausibleIdNumber('NG', 'national_id', '12345678901'), true);      // NIN, 11 digits
    assert.equal(dojah.isPlausibleIdNumber('NG', 'national_id', '123'), false);
  });

  test('does not block when there is no known regex or no coverage at all — "don\'t know, don\'t block"', () => {
    assert.equal(dojah.isPlausibleIdNumber('TZ', 'national_id', 'anything'), true);
    assert.equal(dojah.isPlausibleIdNumber('NG', 'drivers_license', 'anything'), true);
  });
});

describe('classifyHttpError() — Dojah HTTP status + error-message classification', () => {
  test('400 with a "not found" message is not_found', () => {
    assert.equal(dojah.classifyHttpError(400, 'BVN not found'), 'not_found');
    assert.equal(dojah.classifyHttpError(400, 'NIN Not Found'), 'not_found');
  });
  test('400 without a "not found" message is a malformed/invalid request', () => {
    assert.equal(dojah.classifyHttpError(400, 'nin is required'), 'invalid_format');
  });
  test('404 is not_found', () => {
    assert.equal(dojah.classifyHttpError(404, 'Not Found'), 'not_found');
  });
  test('401/403 (credentials/plan problem), 402 (low balance), 424 (dependent service failure), 429/500/504 are all transient_error', () => {
    assert.equal(dojah.classifyHttpError(401), 'transient_error');
    assert.equal(dojah.classifyHttpError(403), 'transient_error');
    assert.equal(dojah.classifyHttpError(402), 'transient_error');
    assert.equal(dojah.classifyHttpError(424), 'transient_error');
    assert.equal(dojah.classifyHttpError(429), 'transient_error');
    assert.equal(dojah.classifyHttpError(500), 'transient_error');
    assert.equal(dojah.classifyHttpError(504), 'transient_error');
  });
  test('anything undocumented classifies as unknown rather than being guessed at', () => {
    assert.equal(dojah.classifyHttpError(999), 'unknown');
    assert.equal(dojah.classifyHttpError(undefined), 'unknown');
  });
});

describe('namesLooselyMatch() — cross-checking the creator\'s claimed name against the ID authority record', () => {
  test('exact match', () => {
    assert.equal(dojah.namesLooselyMatch('John Doe', 'John Doe'), true);
  });
  test('matches regardless of case, extra whitespace, or name order', () => {
    assert.equal(dojah.namesLooselyMatch('  doe   john ', 'JOHN DOE'), true);
  });
  test('tolerates a middle name being present on only one side', () => {
    assert.equal(dojah.namesLooselyMatch('John Doe', 'John Michael Doe'), true);
  });
  test('a single shared token is not enough for a multi-word name', () => {
    assert.equal(dojah.namesLooselyMatch('John Smith', 'John Anderson'), false);
  });
  test('completely different names do not match', () => {
    assert.equal(dojah.namesLooselyMatch('John Doe', 'Mary Jane'), false);
  });
  test('empty/missing names never match (and never throw)', () => {
    assert.equal(dojah.namesLooselyMatch('', 'John Doe'), false);
    assert.equal(dojah.namesLooselyMatch('John Doe', null), false);
    assert.equal(dojah.namesLooselyMatch(undefined, undefined), false);
  });
});

describe('isConfigured()', () => {
  test('true once app id + secret key are both set (as stubbed at the top of this file)', () => {
    assert.equal(dojah.isConfigured(), true);
  });
});

// analyzeDocument() — see schema_dojah_document_analysis_migration.sql and
// the header comment above analyzeDocument() in services/providers/dojah.js.
// Request/response shape here is confirmed against Dojah's published API
// reference (not the old guessed shape) — these tests lock in that
// confirmed contract: the request sends input_type/imagefrontside, and the
// response is a pass/fail authenticity signal with NO identity data. Follows
// the same require.cache httpClient-stub pattern as
// tests/cryptoPayoutVerify.test.js's coverage of nowpayments.verifyPayout().
describe('analyzeDocument() — confirmed request/response contract', () => {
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

  test('sends input_type=base64 and imagefrontside (not the old guessed document_image field)', async () => {
    let capturedBody = null;
    const stub = {
      post: async (url, body) => {
        capturedBody = body;
        return { data: { entity: { status: { overall_status: 1 }, document_type: {} } } };
      },
    };
    await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.analyzeDocument({ imageBase64: 'BASE64DATA' })
    );
    assert.deepEqual(capturedBody, { input_type: 'base64', imagefrontside: 'BASE64DATA' });
  });

  test('overall_status 1 maps to document_passed_dojah_checks, and document type name is surfaced', async () => {
    const stub = {
      post: async () => ({
        data: {
          entity: {
            status: { overall_status: 1, reason: 'VALID' },
            document_type: { document_name: 'Brazil - National ID (RG)' },
          },
        },
      }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.analyzeDocument({ imageBase64: 'BASE64DATA' })
    );
    assert.equal(result.outcome, 'document_passed_dojah_checks');
    assert.equal(result.documentName, 'Brazil - National ID (RG)');
  });

  test('overall_status 0 maps to document_failed_dojah_checks', async () => {
    const stub = {
      post: async () => ({
        data: { entity: { status: { overall_status: 0, reason: 'NOT_VALID' }, document_type: {} } },
      }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.analyzeDocument({ imageBase64: 'BASE64DATA' })
    );
    assert.equal(result.outcome, 'document_failed_dojah_checks');
  });

  test('never returns identity data — this endpoint does not provide it', async () => {
    const stub = {
      post: async () => ({ data: { entity: { status: { overall_status: 1 }, document_type: {} } } }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.analyzeDocument({ imageBase64: 'BASE64DATA' })
    );
    assert.equal(result.officialFullName, null);
    assert.equal(result.officialDob, null);
    assert.equal(result.nameMatch, null);
  });
});
