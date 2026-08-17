// tests/cryptoConversionsHistory.test.js
//
// Route-level test for GET /api/payouts/crypto-conversions — the
// creator-facing history list for coin-to-coin conversions. Wires up
// db.listConversionsForCreator(), which existed and worked but was never
// exposed via any route until now.
//
// Same require.cache stubbing convention as tests/payoutsRoutes.test.js:
// services/db.js is substituted so this runs with no real Postgres or
// provider network calls, and a real JWT is minted with jsonwebtoken so
// middleware/auth.js's real verification logic runs unmodified.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath           = require.resolve('../services/db');
const payoutsRoutePath = require.resolve('../routes/payouts');

function token(username, overrides = {}) {
  return jwt.sign({ username, email: `${username}@example.com`, role: 'creator', ...overrides }, process.env.JWT_SECRET);
}

function withStubbedPayoutsRoutes(overrides, fn) {
  const targets = [payoutsRoutePath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(payoutsRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

// Same harness as tests/payoutsRoutes.test.js — completion is signaled by
// res.json()/sendStatus() actually being invoked, not by awaiting the
// handler chain (real middleware here calls next() fire-and-forget).
async function invokeRoute(router, method, path, { headers = {}, params = {}, query = {}, body = {} } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = {
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    header(name) { return this.headers[name.toLowerCase()]; },
    params, query, body,
    ip: '127.0.0.1',
  };

  const handlers = layer.route.stack.map(l => l.handle);

  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const res = {
      status(code) { statusCode = code; return this; },
      json(b) { resolve({ statusCode, jsonBody: b }); return this; },
      sendStatus(code) { statusCode = code; resolve({ statusCode, jsonBody: null }); return this; },
    };

    let i = 0;
    function next(err) {
      if (err) return reject(err);
      if (i >= handlers.length) return resolve({ statusCode, jsonBody: null });
      const handler = handlers[i++];
      try {
        const result = handler(req, res, next);
        if (result && typeof result.catch === 'function') result.catch(reject);
      } catch (e) {
        reject(e);
      }
    }
    next();
  });
}

function sampleRow(overrides = {}) {
  return {
    conversion_id:  'conv_abc123',
    from_coin:      'btc',
    to_coin:        'usdttrc20',
    from_amount:    '0.00050000',
    gross_estimate: '42.10000000',
    fee_amount:     '0.21000000',
    to_amount:      '41.89000000',
    status:         'success',
    created_at:     '2026-07-01T00:00:00.000Z',
    updated_at:     '2026-07-01T00:05:00.000Z',
    ...overrides,
  };
}

describe('GET /api/payouts/crypto-conversions', () => {
  test('returns the creator\'s conversions, newest first, scoped to their own username only', async () => {
    let queriedUsername = null;
    const stubDb = {
      listConversionsForCreator: async (username) => {
        queriedUsername = username;
        return [
          sampleRow({ conversion_id: 'conv_2', created_at: '2026-07-02T00:00:00.000Z' }),
          sampleRow({ conversion_id: 'conv_1', created_at: '2026-07-01T00:00:00.000Z' }),
        ];
      },
    };

    await withStubbedPayoutsRoutes({ [dbPath]: stubDb }, async (routes) => {
      const { statusCode, jsonBody } = await invokeRoute(routes, 'GET', '/crypto-conversions', {
        headers: { authorization: `Bearer ${token('alice')}` },
      });

      assert.equal(statusCode, 200, JSON.stringify(jsonBody));
      assert.equal(queriedUsername, 'alice'); // scoped to the token's own subject, never client input
      assert.equal(jsonBody.success, true);
      assert.equal(jsonBody.count, 2);
      assert.equal(jsonBody.conversions.length, 2);
      assert.equal(jsonBody.conversions[0].conversionId, 'conv_2');
      assert.equal(jsonBody.conversions[1].conversionId, 'conv_1');
    });
  });

  test('maps every field from the raw db row into a clean camelCase shape', async () => {
    const stubDb = {
      listConversionsForCreator: async () => [sampleRow()],
    };

    await withStubbedPayoutsRoutes({ [dbPath]: stubDb }, async (routes) => {
      const { statusCode, jsonBody } = await invokeRoute(routes, 'GET', '/crypto-conversions', {
        headers: { authorization: `Bearer ${token('alice')}` },
      });

      assert.equal(statusCode, 200);
      const c = jsonBody.conversions[0];
      assert.deepEqual(c, {
        conversionId:  'conv_abc123',
        fromCoin:      'btc',
        toCoin:        'usdttrc20',
        fromAmount:    '0.00050000',
        grossEstimate: '42.10000000',
        feeAmount:     '0.21000000',
        toAmount:      '41.89000000',
        status:        'success',
        createdAt:     '2026-07-01T00:00:00.000Z',
        updatedAt:     '2026-07-01T00:05:00.000Z',
      });
    });
  });

  test('a creator with no conversions gets an empty list, not an error', async () => {
    const stubDb = { listConversionsForCreator: async () => [] };

    await withStubbedPayoutsRoutes({ [dbPath]: stubDb }, async (routes) => {
      const { statusCode, jsonBody } = await invokeRoute(routes, 'GET', '/crypto-conversions', {
        headers: { authorization: `Bearer ${token('alice')}` },
      });

      assert.equal(statusCode, 200);
      assert.equal(jsonBody.count, 0);
      assert.deepEqual(jsonBody.conversions, []);
    });
  });

  test('rejects a request with no auth token', async () => {
    const stubDb = { listConversionsForCreator: async () => [] };

    await withStubbedPayoutsRoutes({ [dbPath]: stubDb }, async (routes) => {
      const { statusCode } = await invokeRoute(routes, 'GET', '/crypto-conversions', {});
      assert.equal(statusCode, 401);
    });
  });
});
