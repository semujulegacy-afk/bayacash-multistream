// tests/cryptoPayoutVerify.test.js
//
// Covers the NOWPayments crypto-payout 2FA verification flow — the piece
// that closes the gap flagged in .env.example and services/providers/
// nowpayments.js's disburse(): NOWPayments requires a 2FA code (emailed to
// the account) to confirm every crypto payout, or it auto-rejects within
// ~1 hour. This flow was already implemented (verifyPayout() in
// nowpayments.js, GET /api/admin/crypto/payouts/pending, POST
// /api/admin/crypto/payouts/verify in routes/admin.js) but had no test
// coverage at all before this file.
//
//   1. services/providers/nowpayments.js verifyPayout() — unit-tested
//      directly against a stubbed httpClient, no real network.
//   2. The two admin routes — exercised directly against the router the
//      same way tests/adminRoleAndReset.test.js drives routes/admin.js:
//      services/db.js, services/auditLog.js, services/notifier.js, and
//      services/providers/nowpayments.js are substituted via require.cache.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_SECRET_TOKEN = process.env.ADMIN_SECRET_TOKEN || 'test-master-token';

// ─────────────────────────────────────────────────────────────────────────
// Part 1 — services/providers/nowpayments.js verifyPayout()
// ─────────────────────────────────────────────────────────────────────────

const httpClientPath = require.resolve('../services/httpClient');
const nowpaymentsPath = require.resolve('../services/providers/nowpayments');

function withStubbedHttpClient(stub, fn) {
  const savedHttp = require.cache[httpClientPath];
  const savedNp   = require.cache[nowpaymentsPath];
  require.cache[httpClientPath] = { id: httpClientPath, filename: httpClientPath, loaded: true, exports: stub };
  delete require.cache[nowpaymentsPath];

  return Promise.resolve()
    .then(() => fn(require(nowpaymentsPath)))
    .finally(() => {
      if (savedHttp) require.cache[httpClientPath] = savedHttp; else delete require.cache[httpClientPath];
      if (savedNp) require.cache[nowpaymentsPath] = savedNp; else delete require.cache[nowpaymentsPath];
    });
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

describe('nowpayments.verifyPayout()', () => {
  test('throws if NOWPAYMENTS_PAYOUT_API_KEY is not configured', async () => {
    await withEnv({ NOWPAYMENTS_PAYOUT_API_KEY: '' }, async () => {
      await withStubbedHttpClient({ post: async () => { throw new Error('should not be called'); } }, async np => {
        await assert.rejects(() => np.verifyPayout('payout_1', '123456'), /NOWPAYMENTS_PAYOUT_API_KEY/);
      });
    });
  });

  test('sends the code + both required auth headers, and maps FINISHED → success', async () => {
    let authCall = null;
    let verifyCall = null;
    await withEnv({
      NOWPAYMENTS_PAYOUT_API_KEY: 'payout-key',
      NOWPAYMENTS_EMAIL: 'ops@bayacash.app',
      NOWPAYMENTS_PASSWORD: 'hunter2',
    }, async () => {
      await withStubbedHttpClient({
        post: async (url, body, config) => {
          if (url.endsWith('/v1/auth')) {
            authCall = { url, body };
            return { data: { token: 'jwt-abc' } };
          }
          if (url.endsWith('/verify')) {
            verifyCall = { url, body, config };
            return { data: { withdrawals: [{ status: 'FINISHED' }] } };
          }
          throw new Error(`unexpected URL ${url}`);
        },
      }, async np => {
        const result = await np.verifyPayout('payout_1', '123456');
        assert.equal(result.status, 'success');
        assert.ok(authCall, 'should have authenticated via /v1/auth first');
        assert.equal(authCall.body.email, 'ops@bayacash.app');
        assert.ok(verifyCall, 'should have called the /verify endpoint');
        assert.equal(verifyCall.url, 'https://api.nowpayments.io/v1/payout/payout_1/verify');
        assert.equal(verifyCall.body.verification_code, '123456');
        assert.equal(verifyCall.config.headers.Authorization, 'Bearer jwt-abc');
        assert.equal(verifyCall.config.headers['x-api-key'], 'payout-key');
      });
    });
  });

  test('maps FAILED → failed', async () => {
    await withEnv({
      NOWPAYMENTS_PAYOUT_API_KEY: 'payout-key',
      NOWPAYMENTS_EMAIL: 'ops@bayacash.app',
      NOWPAYMENTS_PASSWORD: 'hunter2',
    }, async () => {
      await withStubbedHttpClient({
        post: async url => url.endsWith('/v1/auth')
          ? { data: { token: 'jwt-abc' } }
          : { data: { withdrawals: [{ status: 'FAILED' }] } },
      }, async np => {
        const result = await np.verifyPayout('payout_1', '000000');
        assert.equal(result.status, 'failed');
      });
    });
  });

  test('maps REJECTED → failed', async () => {
    await withEnv({
      NOWPAYMENTS_PAYOUT_API_KEY: 'payout-key',
      NOWPAYMENTS_EMAIL: 'ops@bayacash.app',
      NOWPAYMENTS_PASSWORD: 'hunter2',
    }, async () => {
      await withStubbedHttpClient({
        post: async url => url.endsWith('/v1/auth')
          ? { data: { token: 'jwt-abc' } }
          : { data: { withdrawals: [{ status: 'REJECTED' }] } },
      }, async np => {
        const result = await np.verifyPayout('payout_1', '000000');
        assert.equal(result.status, 'failed');
      });
    });
  });

  test('any other status (e.g. still CREATING) → pending, never silently success', async () => {
    await withEnv({
      NOWPAYMENTS_PAYOUT_API_KEY: 'payout-key',
      NOWPAYMENTS_EMAIL: 'ops@bayacash.app',
      NOWPAYMENTS_PASSWORD: 'hunter2',
    }, async () => {
      await withStubbedHttpClient({
        post: async url => url.endsWith('/v1/auth')
          ? { data: { token: 'jwt-abc' } }
          : { data: { withdrawals: [{ status: 'CREATING' }] } },
      }, async np => {
        const result = await np.verifyPayout('payout_1', '000000');
        assert.equal(result.status, 'pending');
      });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Part 2 — routes/admin.js GET /crypto/payouts/pending and
//          POST /crypto/payouts/verify
// ─────────────────────────────────────────────────────────────────────────

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const auditLogPath  = require.resolve('../services/auditLog');
const adminAuthPath = require.resolve('../middleware/adminAuth');
const adminRoutePath = require.resolve('../routes/admin');

function withStubbedAdminRoutes(overrides, fn) {
  const targets = [adminRoutePath, adminAuthPath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(adminRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

async function invokeRoute(router, method, path, { headers = {}, params = {}, body = {}, adminActor = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, params, body, ip: '127.0.0.1', adminActor };
  let statusCode = 200;
  let jsonBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(b) { jsonBody = b; return this; },
  };

  const handlers = layer.route.stack.map(l => l.handle);
  let i = 0;
  const runNext = async () => {
    if (i >= handlers.length) return;
    const handler = handlers[i++];
    let calledNext = false;
    await handler(req, res, async () => { calledNext = true; await runNext(); });
    if (!calledNext) return;
  };
  await runNext();

  return { statusCode, jsonBody };
}

function noopAudit() {
  return { recordAdminAction: async () => {} };
}

const asAdmin = { username: 'alice', method: 'jwt', role: 'admin' };

describe('GET /api/admin/crypto/payouts/pending', () => {
  test('maps pending crypto withdrawals to the response shape, including the providerRef needed for /verify', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        listPendingCryptoPayouts: async () => [
          { transactionId: 'tx_1', creator: 'bob', cryptoCoin: 'btc', withdrawAmount: '0.01', providerRef: 'np_payout_1', timestamp: '2026-07-26T00:00:00Z' },
        ],
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/crypto/payouts/pending', { adminActor: asAdmin });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.count, 1);
      assert.deepEqual(result.jsonBody.payouts[0], {
        transactionId: 'tx_1', creator: 'bob', coin: 'btc', amount: '0.01',
        providerRef: 'np_payout_1', createdAt: '2026-07-26T00:00:00Z',
      });
    });
  });

  test('empty list → count 0', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { listPendingCryptoPayouts: async () => [] },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/crypto/payouts/pending', { adminActor: asAdmin });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.count, 0);
    });
  });
});

describe('POST /api/admin/crypto/payouts/verify', () => {
  test('400 when transactionId or code is missing', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {},
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1' }, // no code
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('404 when no matching withdrawal transaction exists', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => null },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_missing', code: '123456' },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('404 when the transaction is not a crypto withdrawal', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => ({ transactionId: 'tx_1', type: 'tip', cryptoCoin: null }) },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '123456' },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('400 when the transaction has no providerRef yet', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getTransaction: async () => ({ transactionId: 'tx_1', type: 'withdrawal', cryptoCoin: 'btc', providerRef: null, status: 'pending' }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test("409 when the transaction isn't in 'pending' status (already resolved)", async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getTransaction: async () => ({ transactionId: 'tx_1', type: 'withdrawal', cryptoCoin: 'btc', providerRef: 'np_1', status: 'success' }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '123456' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('success result: marks the transaction success and does NOT touch the crypto balance', async () => {
    let updatedTo = null;
    let refunded = false;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getTransaction: async () => ({ transactionId: 'tx_1', creator: 'bob', type: 'withdrawal', cryptoCoin: 'btc', withdrawAmount: '0.01', providerRef: 'np_1', status: 'pending' }),
        updateTransaction: async (id, patch) => { updatedTo = patch.status; },
        refundCreatorCrypto: async () => { refunded = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [require.resolve('../services/providers/nowpayments')]: {
        verifyPayout: async () => ({ status: 'success', raw: {} }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '123456' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.status, 'success');
      assert.equal(updatedTo, 'success');
      assert.equal(refunded, false, 'a successful payout must never trigger a balance refund');
    });
  });

  test('failed result: refunds the creator crypto balance and marks the transaction failed', async () => {
    let updatedTo = null;
    let refundArgs = null;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getTransaction: async () => ({ transactionId: 'tx_1', creator: 'bob', type: 'withdrawal', cryptoCoin: 'btc', withdrawAmount: '0.01', providerRef: 'np_1', status: 'pending' }),
        updateTransaction: async (id, patch) => { updatedTo = patch.status; },
        refundCreatorCrypto: async (creator, coin, amount) => { refundArgs = { creator, coin, amount }; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [require.resolve('../services/providers/nowpayments')]: {
        verifyPayout: async () => ({ status: 'failed', raw: {} }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '000000' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.status, 'failed');
      assert.equal(updatedTo, 'failed');
      assert.deepEqual(refundArgs, { creator: 'bob', coin: 'btc', amount: '0.01' });
    });
  });

  test("pending result (code accepted, still processing): leaves the transaction untouched", async () => {
    let updateCalled = false;
    let refundCalled = false;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getTransaction: async () => ({ transactionId: 'tx_1', creator: 'bob', type: 'withdrawal', cryptoCoin: 'btc', withdrawAmount: '0.01', providerRef: 'np_1', status: 'pending' }),
        updateTransaction: async () => { updateCalled = true; },
        refundCreatorCrypto: async () => { refundCalled = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [require.resolve('../services/providers/nowpayments')]: {
        verifyPayout: async () => ({ status: 'pending', raw: {} }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '123456' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.status, 'pending');
      assert.equal(updateCalled, false);
      assert.equal(refundCalled, false);
    });
  });

  test('provider error (e.g. wrong/expired code rejected by NOWPayments) → 502, audit logged as failure', async () => {
    let auditOutcome = null;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getTransaction: async () => ({ transactionId: 'tx_1', creator: 'bob', type: 'withdrawal', cryptoCoin: 'btc', withdrawAmount: '0.01', providerRef: 'np_1', status: 'pending' }),
      },
      [auditLogPath]: { recordAdminAction: async ({ outcome }) => { auditOutcome = outcome; } },
      [notifierPath]: {},
      [require.resolve('../services/providers/nowpayments')]: {
        verifyPayout: async () => { throw new Error('invalid verification code'); },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/payouts/verify', {
        adminActor: asAdmin,
        body: { transactionId: 'tx_1', code: '999999' },
      });
      assert.equal(result.statusCode, 502);
      assert.equal(auditOutcome, 'failure');
    });
  });
});
