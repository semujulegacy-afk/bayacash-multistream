// tests/apiKeyAuth.test.js
//
// Covers middleware/apiKeyAuth.js — the X-API-Key verifier that gates
// /api/v1 (routes/publicApi.js). Previously untested: tests/apiKeys.test.js
// and tests/apiKeyRateLimit.test.js both mention it only in comments, and
// no file exercised the middleware itself.
//
// This project has no DB-mocking harness, so services/db.js and
// services/apiKeys.js are substituted via require.cache before
// middleware/apiKeyAuth.js is loaded, same convention as
// tests/auditLog.test.js and tests/adminRefundRoutes.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath        = require.resolve('../services/db');
const apiKeysPath   = require.resolve('../services/apiKeys');
const authPath      = require.resolve('../middleware/apiKeyAuth');

function withStubbedApiKeyAuth(overrides, fn) {
  const savedTarget = require.cache[authPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[authPath];

  return Promise.resolve()
    .then(() => fn(require(authPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[authPath] = savedTarget; else delete require.cache[authPath];
    });
}

function fakeReq(apiKey) {
  return {
    header(name) {
      return name.toLowerCase() === 'x-api-key' ? apiKey : undefined;
    },
  };
}

function fakeRes() {
  const res = { statusCode: 200, jsonBody: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.jsonBody = body; return res; };
  return res;
}

const KEY_PREFIX_LEN = 12; // matches services/apiKeys.js's real constant

describe('apiKeyAuth middleware', () => {
  test('401s with no next() call when X-API-Key header is missing', async () => {
    await withStubbedApiKeyAuth({
      [dbPath]: { getApiKeyByPrefix: async () => { throw new Error('should not be called'); } },
      [apiKeysPath]: { verifyApiKey: async () => { throw new Error('should not be called'); }, KEY_PREFIX_LEN },
    }, async (apiKeyAuth) => {
      const req = fakeReq(undefined);
      const res = fakeRes();
      let nextCalled = false;
      await apiKeyAuth(req, res, () => { nextCalled = true; });

      assert.equal(res.statusCode, 401);
      assert.equal(res.jsonBody.success, false);
      assert.match(res.jsonBody.message, /Missing X-API-Key/i);
      assert.equal(nextCalled, false);
    });
  });

  test('401s when the key prefix matches no row in creator_api_keys', async () => {
    await withStubbedApiKeyAuth({
      [dbPath]: { getApiKeyByPrefix: async () => null },
      [apiKeysPath]: { verifyApiKey: async () => { throw new Error('should not be called'); }, KEY_PREFIX_LEN },
    }, async (apiKeyAuth) => {
      const req = fakeReq('bk_live_unknownkey0000000000000000000000000000');
      const res = fakeRes();
      let nextCalled = false;
      await apiKeyAuth(req, res, () => { nextCalled = true; });

      assert.equal(res.statusCode, 401);
      assert.match(res.jsonBody.message, /Invalid or revoked/i);
      assert.equal(nextCalled, false);
    });
  });

  test('401s when the prefix matches a row but the full key fails bcrypt verification', async () => {
    await withStubbedApiKeyAuth({
      [dbPath]: {
        getApiKeyByPrefix: async () => ({ id: 'key_1', username: 'alice', balance: '10.00', currency: 'USD', scopes: ['read'], tier: 'free', key_hash: 'hashed' }),
        touchApiKeyLastUsed: async () => {},
      },
      [apiKeysPath]: { verifyApiKey: async () => false, KEY_PREFIX_LEN },
    }, async (apiKeyAuth) => {
      const req = fakeReq('bk_live_wrongsecretpart000000000000000000000');
      const res = fakeRes();
      let nextCalled = false;
      await apiKeyAuth(req, res, () => { nextCalled = true; });

      assert.equal(res.statusCode, 401);
      assert.match(res.jsonBody.message, /Invalid or revoked/i);
      assert.equal(nextCalled, false);
    });
  });

  test('on success, calls next() and sets req.apiKeyCreator from the matched row', async () => {
    let touched = null;
    await withStubbedApiKeyAuth({
      [dbPath]: {
        getApiKeyByPrefix: async (prefix) => {
          assert.equal(prefix.length, KEY_PREFIX_LEN);
          return { id: 'key_42', username: 'bob', balance: '250.75', currency: 'USD', scopes: ['read'], tier: 'standard', key_hash: 'hashed' };
        },
        touchApiKeyLastUsed: async (id) => { touched = id; },
      },
      [apiKeysPath]: { verifyApiKey: async () => true, KEY_PREFIX_LEN },
    }, async (apiKeyAuth) => {
      const req = fakeReq('bk_live_correctsecret00000000000000000000000');
      const res = fakeRes();
      let nextCalled = false;
      await apiKeyAuth(req, res, () => { nextCalled = true; });

      assert.equal(nextCalled, true);
      assert.equal(res.statusCode, 200); // untouched — no 401 was set
      assert.deepEqual(req.apiKeyCreator, {
        id: 'key_42', username: 'bob', balance: '250.75', currency: 'USD', scopes: ['read'], tier: 'standard',
      });
    });

    // touchApiKeyLastUsed is fire-and-forget — give its microtask a tick
    // to resolve before asserting on it, same as the middleware's own
    // comment describes ("should never block the request").
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(touched, 'key_42');
  });

  test('defaults tier to "free" when the DB row has no tier set', async () => {
    await withStubbedApiKeyAuth({
      [dbPath]: {
        getApiKeyByPrefix: async () => ({ id: 'key_7', username: 'carol', balance: '0.00', currency: 'USD', scopes: ['read'], tier: null, key_hash: 'hashed' }),
        touchApiKeyLastUsed: async () => {},
      },
      [apiKeysPath]: { verifyApiKey: async () => true, KEY_PREFIX_LEN },
    }, async (apiKeyAuth) => {
      const req = fakeReq('bk_live_somekeyvalue000000000000000000000000');
      const res = fakeRes();
      await apiKeyAuth(req, res, () => {});

      assert.equal(req.apiKeyCreator.tier, 'free');
    });
  });
});
