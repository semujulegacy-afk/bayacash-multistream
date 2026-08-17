// tests/dojahBiometrics.test.js
//
// Covers services/providers/dojah.js checkLiveness(), verifySelfieWithId(),
// and runBiometricCheck() — see schema_dojah_liveness_migration.sql and the
// header comment above checkLiveness() in services/providers/dojah.js for
// the doc citations these request/response shapes are confirmed against.
// Same require.cache httpClient-stub pattern as tests/dojahKyc.test.js's
// coverage of analyzeDocument() and tests/cryptoPayoutVerify.test.js's
// coverage of nowpayments.verifyPayout().
//
// Run with: node --test tests/dojahBiometrics.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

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

describe('checkLiveness() — POST /api/v1/ml/liveness/', () => {
  test('sends { image } with the bare base64 payload', async () => {
    let capturedBody = null;
    const stub = {
      post: async (url, body) => {
        capturedBody = body;
        return { data: { entity: { liveness: { liveness_check: true, liveness_probability: 99.1 }, face: { face_detected: true } } } };
      },
    };
    await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.checkLiveness({ imageBase64: 'SELFIEDATA' })
    );
    assert.deepEqual(capturedBody, { image: 'SELFIEDATA' });
  });

  test('liveness_check=true maps to liveness_passed and surfaces the probability', async () => {
    const stub = {
      post: async () => ({
        data: { entity: { liveness: { liveness_check: true, liveness_probability: 87.5 }, face: { face_detected: true, multiface_detected: false } } },
      }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.checkLiveness({ imageBase64: 'SELFIEDATA' })
    );
    assert.equal(result.outcome, 'liveness_passed');
    assert.equal(result.livenessProbability, 87.5);
    assert.equal(result.faceDetected, true);
    assert.equal(result.multifaceDetected, false);
  });

  test('liveness_check=false maps to liveness_failed', async () => {
    const stub = {
      post: async () => ({
        data: { entity: { liveness: { liveness_check: false, liveness_probability: 1.4 }, face: { face_detected: true } } },
      }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.checkLiveness({ imageBase64: 'SELFIEDATA' })
    );
    assert.equal(result.outcome, 'liveness_failed');
  });

  test('rejects when imageBase64 is missing', async () => {
    const dojah = require(dojahPath);
    await assert.rejects(() => dojah.checkLiveness({}), /imageBase64 is required/);
  });
});

describe('verifySelfieWithId() — POST /api/v1/kyc/photoid/verify', () => {
  test('sends selfie_image and photoid_image (never swapped)', async () => {
    let capturedBody = null;
    const stub = {
      post: async (url, body) => {
        capturedBody = body;
        return { data: { entity: { selfie: { match: true, confidence_value: 95 } } } };
      },
    };
    await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.verifySelfieWithId({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO' })
    );
    assert.deepEqual(capturedBody, { selfie_image: 'SELFIE', photoid_image: 'IDPHOTO' });
  });

  test('splits a two-token full name into first_name/last_name', async () => {
    let capturedBody = null;
    const stub = {
      post: async (url, body) => {
        capturedBody = body;
        return { data: { entity: { selfie: { match: true, confidence_value: 95 } } } };
      },
    };
    await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.verifySelfieWithId({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO', submittedFullName: 'Jane Doe' })
    );
    assert.equal(capturedBody.first_name, 'Jane');
    assert.equal(capturedBody.last_name, 'Doe');
  });

  test('a single-token name is not sent as first_name/last_name at all', async () => {
    let capturedBody = null;
    const stub = {
      post: async (url, body) => {
        capturedBody = body;
        return { data: { entity: { selfie: { match: true, confidence_value: 95 } } } };
      },
    };
    await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.verifySelfieWithId({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO', submittedFullName: 'Cher' })
    );
    assert.equal('first_name' in capturedBody, false);
    assert.equal('last_name' in capturedBody, false);
  });

  test('entity.selfie.match is used as-is, never recomputed from confidence_value', async () => {
    // Deliberately a confidence_value that would pass a naive ">= 60"
    // reading (the doc page's inconsistent prose note) but match: false
    // (the doc page's own Response Fields table, effectively >= 90) — the
    // function must trust the returned boolean, not re-derive one.
    const stub = {
      post: async () => ({ data: { entity: { selfie: { match: false, confidence_value: 75 } } } }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.verifySelfieWithId({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO' })
    );
    assert.equal(result.outcome, 'selfie_did_not_match_id');
    assert.equal(result.matchConfidence, 75);
  });

  test('nameMatch is null when no name was sent to compare', async () => {
    const stub = {
      post: async () => ({ data: { entity: { selfie: { match: true, confidence_value: 96 } } } }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.verifySelfieWithId({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO' })
    );
    assert.equal(result.nameMatch, null);
  });

  test('nameMatch is true only when both first_name.match and last_name.match are true', async () => {
    const stub = {
      post: async () => ({
        data: {
          entity: {
            selfie: {
              match: true, confidence_value: 96,
              first_name: { match: true, first_name: 'Jane', confidence_value: 100 },
              last_name:  { match: false, last_name: 'Smith', confidence_value: 40 },
            },
          },
        },
      }),
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.verifySelfieWithId({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO', submittedFullName: 'Jane Doe' })
    );
    assert.equal(result.nameMatch, false);
  });

  test('rejects when either image is missing', async () => {
    const dojah = require(dojahPath);
    await assert.rejects(() => dojah.verifySelfieWithId({ selfieImageBase64: 'SELFIE' }), /both required/);
  });
});

describe('runBiometricCheck() — runs both checks and returns both results', () => {
  test('returns { liveness, selfieMatch } from a single call', async () => {
    const stub = {
      post: async (url) => {
        if (url.endsWith('/ml/liveness/')) {
          return { data: { entity: { liveness: { liveness_check: true, liveness_probability: 90 }, face: { face_detected: true } } } };
        }
        return { data: { entity: { selfie: { match: true, confidence_value: 92 } } } };
      },
    };
    const result = await withStubbedHttpClient(stub, (dojahStubbed) =>
      dojahStubbed.runBiometricCheck({ selfieImageBase64: 'SELFIE', idImageBase64: 'IDPHOTO', submittedFullName: 'Jane Doe' })
    );
    assert.equal(result.liveness.outcome, 'liveness_passed');
    assert.equal(result.selfieMatch.outcome, 'selfie_matched_id');
  });
});
