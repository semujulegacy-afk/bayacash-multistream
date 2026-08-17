// tests/payoutsRoutes.test.js
//
// Route-level tests for routes/payouts.js — specifically the two highest-
// stakes endpoints in the codebase, POST /api/payouts/withdraw and
// POST /api/payouts/crypto-withdraw (real money leaves the platform here),
// plus POST /api/payouts/quote and the exported pure helpers
// (kycBlockReason, resolvePayoutProvider).
//
// services/db.js, services/payouts.js (disburseFunds), services/notifier.js,
// services/payoutRetryQueue.js, and services/providers/nowpayments.js are
// substituted via require.cache — same convention as
// tests/adminRefundRoutes.test.js. No real Postgres or provider network
// calls. services/feeEngine.js and services/payoutErrors.js are used for
// real: both are pure/deterministic (no I/O), so stubbing them would only
// make the tests less honest about what the real fee math and error
// classification actually do.
//
// A real JWT is minted with jsonwebtoken (not a stubbed auth middleware) so
// middleware/auth.js's real verification logic — including the
// `role !== 'creator'` rejection — runs unmodified on every request below.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath          = require.resolve('../services/db');
const payoutsSvcPath  = require.resolve('../services/payouts');
const notifierPath    = require.resolve('../services/notifier');
const retryQueuePath  = require.resolve('../services/payoutRetryQueue');
const nowpaymentsPath = require.resolve('../services/providers/nowpayments');
const holdReleasePath = require.resolve('../services/holdRelease');
const payoutsRoutePath = require.resolve('../routes/payouts');

const { PermanentPayoutError } = require('../services/payoutErrors');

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

// NOTE on this harness: real middleware in this codebase (middleware/auth.js,
// middleware/validate.js) calls `next()` fire-and-forget, exactly as Express
// itself expects — it does NOT return/await the promise next() produces. An
// earlier version of this helper awaited each handler's own return value in
// a recursive chain, which silently resolved as soon as a synchronous
// middleware like verifyToken returned, well before the async route handler
// two layers down had actually finished — every assertion then ran against
// a still-default { statusCode: 200, jsonBody: null }. Express itself is
// driven entirely by *calling* next(), not by anyone awaiting it, so this
// harness mirrors that: completion is signaled by res.json()/sendStatus()
// actually being invoked, via a Promise resolved from inside those methods,
// not by awaiting the handler chain.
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

async function pinHash(pin) {
  return bcrypt.hash(pin, 4); // low cost factor — this is a test, not production
}

function baseCreator(overrides = {}) {
  return {
    username: 'alice',
    email: 'alice@example.com',
    country: 'UG',
    currency: 'UGX',
    balance: '100.00',
    heldBalance: '0.00',
    kycStatus: 'verified',
    idVerificationFeeCharged: false,
    payoutHandle: '+256700000000',
    payoutMethod: 'MOBILE_MONEY',
    payoutBankCode: null,
    payoutPin: null,
    cryptoBalances: {},
    cryptoAddresses: {},
    widgetToken: null,
    ...overrides,
  };
}

function noopHoldRelease() {
  return { releaseMaturedHoldsFor: async () => {} };
}
function noopNotifier() {
  return { sendPayoutOtpEmail: async () => {} };
}

describe('resolvePayoutProvider / kycBlockReason — exported pure helpers', () => {
  test('routes African mobile-money countries to pawapay', async () => {
    await withStubbedPayoutsRoutes({ [holdReleasePath]: noopHoldRelease(), [notifierPath]: noopNotifier() }, (routes) => {
      assert.equal(routes.resolvePayoutProvider('UG'), 'pawapay');
      assert.equal(routes.resolvePayoutProvider('GH'), 'pawapay');
    });
  });

  test('routes Nigeria/South Africa to paystack, LatAm to mercadopago, SEA to xendit, else stripe', async () => {
    await withStubbedPayoutsRoutes({}, (routes) => {
      assert.equal(routes.resolvePayoutProvider('NG'), 'paystack');
      assert.equal(routes.resolvePayoutProvider('BR'), 'mercadopago');
      assert.equal(routes.resolvePayoutProvider('PH'), 'xendit');
      assert.equal(routes.resolvePayoutProvider('US'), 'stripe');
    });
  });

  test('kycBlockReason blocks unverified/pending/rejected, clears verified', async () => {
    await withStubbedPayoutsRoutes({}, (routes) => {
      assert.equal(routes.kycBlockReason({ kycStatus: 'verified' }), null);
      assert.equal(routes.kycBlockReason({ kycStatus: 'pending' }).status, 403);
      assert.equal(routes.kycBlockReason({ kycStatus: 'rejected', kycReviewerNote: 'blurry ID' }).status, 403);
      assert.match(routes.kycBlockReason({ kycStatus: 'rejected', kycReviewerNote: 'blurry ID' }).body.message, /blurry ID/);
      assert.equal(routes.kycBlockReason({ kycStatus: 'unverified' }).status, 403);
    });
  });
});

describe('POST /api/payouts/quote', () => {
  test('rejects a request amount greater than the available balance', async () => {
    const creator = baseCreator({ balance: '10.00' });
    const stubDb = { getCreator: async () => creator };

    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/quote', {
          headers: { authorization: `Bearer ${token('alice')}` },
          body: { username: 'alice', amount: '50.00' },
        });
        assert.equal(statusCode, 400);
        assert.match(jsonBody.message, /Insufficient balance/);
      }
    );
  });

  test('returns a fee quote for a valid amount, routed to the right provider', async () => {
    const creator = baseCreator({ balance: '100.00', country: 'NG', currency: 'NGN' });
    const stubDb = { getCreator: async () => creator };

    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/quote', {
          headers: { authorization: `Bearer ${token('alice')}` },
          body: { username: 'alice', amount: '40.00' },
        });
        assert.equal(statusCode, 200, JSON.stringify(jsonBody));
        assert.equal(jsonBody.providerName, 'paystack');
        assert.equal(jsonBody.withdrawAmount, '40.00');
        // creatorReceives must be strictly less than the requested amount —
        // a fee was actually deducted, not silently dropped.
        assert.ok(Number(jsonBody.creatorReceives) < 40);
      }
    );
  });

  test('rejects a request whose JWT username does not match the body username', async () => {
    await withStubbedPayoutsRoutes(
      { [dbPath]: { getCreator: async () => baseCreator() }, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode } = await invokeRoute(routes, 'POST', '/quote', {
          headers: { authorization: `Bearer ${token('alice')}` },
          body: { username: 'mallory', amount: '10.00' },
        });
        assert.equal(statusCode, 403);
      }
    );
  });
});

describe('GET /api/payouts/history/:username', () => {
  // This route is JWT-only by design (see the comment above its handler in
  // routes/payouts.js) — PIN is deliberately NOT required here, only on
  // routes that move money. public/dashboard.html previously called this
  // as a POST with a PIN in the body, which never matched this GET-only
  // route and silently 404'd; these tests pin down the real contract so
  // that regression can't reoccur unnoticed.
  test('returns the creator\'s withdrawal history for a valid JWT, no PIN required', async () => {
    const creator = baseCreator({ balance: '55.00', currency: 'UGX' });
    const withdrawal = {
      type: 'withdrawal',
      status: 'success',
      creatorReceives: '20.00',
      currency: 'UGX',
      timestamp: new Date().toISOString(),
    };
    const tip = { type: 'tip', status: 'success', tipAmount: '5.00', currency: 'UGX' };
    const stubDb = {
      getCreator: async () => creator,
      listTransactionsForCreator: async (username) => {
        assert.equal(username, 'alice');
        return [withdrawal, tip];
      },
    };

    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'GET', '/history/:username', {
          headers: { authorization: `Bearer ${token('alice')}` },
          params: { username: 'alice' },
        });
        assert.equal(statusCode, 200, JSON.stringify(jsonBody));
        assert.equal(jsonBody.balance, '55.00');
        // Only the withdrawal-type transaction should come back, not the tip.
        assert.equal(jsonBody.withdrawals.length, 1);
        assert.equal(jsonBody.withdrawals[0].creatorReceives, '20.00');
      }
    );
  });

  test('rejects a JWT for a different username than the one requested', async () => {
    const stubDb = { getCreator: async () => baseCreator(), listTransactionsForCreator: async () => [] };

    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode } = await invokeRoute(routes, 'GET', '/history/:username', {
          headers: { authorization: `Bearer ${token('alice')}` },
          params: { username: 'mallory' },
        });
        assert.equal(statusCode, 403);
      }
    );
  });

  test('404s cleanly when the creator does not exist', async () => {
    const stubDb = { getCreator: async () => null, listTransactionsForCreator: async () => [] };

    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode } = await invokeRoute(routes, 'GET', '/history/:username', {
          headers: { authorization: `Bearer ${token('alice')}` },
          params: { username: 'alice' },
        });
        assert.equal(statusCode, 404);
      }
    );
  });

  test('rejects a request with no Authorization header at all', async () => {
    const stubDb = { getCreator: async () => baseCreator(), listTransactionsForCreator: async () => [] };

    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode } = await invokeRoute(routes, 'GET', '/history/:username', {
          params: { username: 'alice' },
        });
        assert.equal(statusCode, 401);
      }
    );
  });
});

describe('POST /api/payouts/withdraw', () => {
  function makeDb({ creator, existingTx = null, addTransactionThrows = null } = {}) {
    const transactions = new Map();
    const calls = { adjustCreatorBalance: [], updateTransaction: [], addTransaction: [] };
    return {
      calls,
      getCreator: async () => creator,
      getTransactionByIdempotencyKey: async (key) => existingTx && existingTx.idempotencyKey === key ? existingTx : null,
      addTransaction: async (tx) => {
        calls.addTransaction.push(tx);
        if (addTransactionThrows) throw addTransactionThrows;
        transactions.set(tx.transactionId, { ...tx });
        return tx;
      },
      adjustCreatorBalance: async (username, deltas) => {
        calls.adjustCreatorBalance.push({ username, deltas });
        const delta = new (require('decimal.js'))(deltas.balance);
        creator.balance = new (require('decimal.js'))(creator.balance).plus(delta).toFixed(2);
        if (deltas.idVerificationFeeCharged !== undefined) {
          creator.idVerificationFeeCharged = deltas.idVerificationFeeCharged;
        }
        return creator;
      },
      updateTransaction: async (txId, updates) => {
        calls.updateTransaction.push({ txId, updates });
        const existing = transactions.get(txId) || {};
        transactions.set(txId, { ...existing, ...updates });
        return transactions.get(txId);
      },
    };
  }

  test('rejects a withdrawal missing the Idempotency-Key header', async () => {
    const creator = baseCreator();
    const stubDb = makeDb({ creator });
    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}` },
          body: { username: 'alice', amount: '10.00' },
        });
        assert.equal(statusCode, 400);
        assert.match(jsonBody.message, /Idempotency-Key/);
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 0, 'balance must never be touched without an idempotency key');
      }
    );
  });

  test('a duplicate Idempotency-Key returns the original result and moves no money again', async () => {
    const creator = baseCreator();
    const existingTx = { transactionId: 'wd_existing', status: 'success', idempotencyKey: 'key-123' };
    const stubDb = makeDb({ creator, existingTx });
    const disburseCalls = [];
    await withStubbedPayoutsRoutes(
      {
        [dbPath]: stubDb,
        [holdReleasePath]: noopHoldRelease(),
        [payoutsSvcPath]: { disburseFunds: async (args) => { disburseCalls.push(args); return { status: 'success', reference: 'ref' }; } },
      },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-123' },
          body: { username: 'alice', amount: '10.00' },
        });
        assert.equal(statusCode, 200);
        assert.equal(jsonBody.transactionId, 'wd_existing');
        assert.match(jsonBody.message, /Duplicate request/);
        assert.equal(disburseCalls.length, 0, 'a duplicate request must never call the real payout provider again');
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 0, 'a duplicate request must never debit the balance again');
      }
    );
  });

  test('rejects an incorrect payout PIN and moves no money', async () => {
    const creator = baseCreator({ payoutPin: await pinHash('1234') });
    const stubDb = makeDb({ creator });
    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-abc' },
          body: { username: 'alice', amount: '10.00', pin: '0000' },
        });
        assert.equal(statusCode, 401);
        assert.match(jsonBody.message, /Invalid or missing payout PIN/);
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 0);
      }
    );
  });

  test('blocks the withdrawal while KYC is unverified, before any money moves', async () => {
    const creator = baseCreator({ payoutPin: await pinHash('1234'), kycStatus: 'unverified' });
    const stubDb = makeDb({ creator });
    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-kyc' },
          body: { username: 'alice', amount: '10.00', pin: '1234' },
        });
        assert.equal(statusCode, 403);
        assert.equal(jsonBody.kycStatus, 'unverified');
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 0);
      }
    );
  });

  test('a successful withdrawal debits the ledger once and calls the real disbursement exactly once', async () => {
    const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00' });
    const stubDb = makeDb({ creator });
    const disburseCalls = [];
    await withStubbedPayoutsRoutes(
      {
        [dbPath]: stubDb,
        [holdReleasePath]: noopHoldRelease(),
        [payoutsSvcPath]: {
          disburseFunds: async (args) => { disburseCalls.push(args); return { status: 'success', reference: 'prov_ref_1' }; },
        },
      },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-ok' },
          body: { username: 'alice', amount: '40.00', pin: '1234' },
        });
        assert.equal(statusCode, 200, JSON.stringify(jsonBody));
        assert.equal(jsonBody.status, 'success');
        assert.equal(disburseCalls.length, 1);
        // The provider must be sent the NET amount (after fee), never the
        // gross withdrawal amount — that's the whole point of quoteOutbound.
        assert.ok(Number(disburseCalls[0].amount) < 40);
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 1);
        assert.equal(stubDb.calls.adjustCreatorBalance[0].deltas.balance, '-40.00');
        assert.equal(creator.balance, '60.00');
      }
    );
  });

  test('a permanent disbursement failure reverses the ledger debit and reports the restored balance', async () => {
    const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00' });
    const stubDb = makeDb({ creator });
    await withStubbedPayoutsRoutes(
      {
        [dbPath]: stubDb,
        [holdReleasePath]: noopHoldRelease(),
        [payoutsSvcPath]: {
          disburseFunds: async () => { throw new PermanentPayoutError('Malformed payout handle'); },
        },
      },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-perm' },
          body: { username: 'alice', amount: '40.00', pin: '1234' },
        });
        assert.equal(statusCode, 502);
        assert.match(jsonBody.message, /balance has been restored/);
        // Debited once, then restored once — net balance unchanged.
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 2);
        assert.equal(creator.balance, '100.00');
        const finalTx = stubDb.calls.updateTransaction.at(-1);
        assert.equal(finalTx.updates.status, 'failed');
      }
    );
  });

  test('a transient disbursement failure queues a retry and leaves the debit in place (money is "in flight")', async () => {
    const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00' });
    const stubDb = makeDb({ creator });
    const retryCalls = [];
    await withStubbedPayoutsRoutes(
      {
        [dbPath]: stubDb,
        [holdReleasePath]: noopHoldRelease(),
        [payoutsSvcPath]: {
          disburseFunds: async () => { throw new Error('ECONNRESET'); }, // plain Error = transient by default
        },
        [retryQueuePath]: {
          enqueueFiatRetry: async (txId, payload, err) => { retryCalls.push({ txId, payload, err }); },
        },
      },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-transient' },
          body: { username: 'alice', amount: '40.00', pin: '1234' },
        });
        assert.equal(statusCode, 202);
        assert.equal(jsonBody.status, 'retrying');
        assert.equal(retryCalls.length, 1);
        // Only ONE debit — no reversal for a transient failure.
        assert.equal(stubDb.calls.adjustCreatorBalance.length, 1);
        assert.equal(creator.balance, '60.00');
      }
    );
  });

  describe('one-time ID verification fee', () => {
    test('first withdrawal deducts the fee and flags the creator atomically with the debit', async () => {
      const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00', idVerificationFeeCharged: false });
      const stubDb = makeDb({ creator });
      const disburseCalls = [];
      await withStubbedPayoutsRoutes(
        {
          [dbPath]: stubDb,
          [holdReleasePath]: noopHoldRelease(),
          [payoutsSvcPath]: {
            disburseFunds: async (args) => { disburseCalls.push(args); return { status: 'success', reference: 'prov_ref_2' }; },
          },
        },
        async (routes) => {
          const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
            headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-first-wd' },
            body: { username: 'alice', amount: '40.00', pin: '1234' },
          });
          assert.equal(statusCode, 200, JSON.stringify(jsonBody));
          assert.equal(jsonBody.idVerificationFee, '2.00');
          // Balance debit is still the full requested amount — the fee comes
          // out of what's disbursed, not out of the ledger debit.
          assert.equal(stubDb.calls.adjustCreatorBalance[0].deltas.balance, '-40.00');
          // Flag flips true in the SAME call that performs the debit.
          assert.equal(stubDb.calls.adjustCreatorBalance[0].deltas.idVerificationFeeCharged, true);
          assert.equal(creator.idVerificationFeeCharged, true);
          // Provider was sent creatorReceives AFTER the fee, not before.
          assert.equal(disburseCalls[0].amount, jsonBody.creatorReceives);
        }
      );
    });

    test('second withdrawal (already charged) applies no fee', async () => {
      const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00', idVerificationFeeCharged: true });
      const stubDb = makeDb({ creator });
      await withStubbedPayoutsRoutes(
        {
          [dbPath]: stubDb,
          [holdReleasePath]: noopHoldRelease(),
          [payoutsSvcPath]: {
            disburseFunds: async () => ({ status: 'success', reference: 'prov_ref_3' }),
          },
        },
        async (routes) => {
          const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
            headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-second-wd' },
            body: { username: 'alice', amount: '40.00', pin: '1234' },
          });
          assert.equal(statusCode, 200, JSON.stringify(jsonBody));
          assert.equal(jsonBody.idVerificationFee, undefined);
          // Flag is untouched — no idVerificationFeeCharged key sent at all.
          assert.equal('idVerificationFeeCharged' in stubDb.calls.adjustCreatorBalance[0].deltas, false);
        }
      );
    });

    test('a permanent disbursement failure on the fee-charging withdrawal un-flags the creator too', async () => {
      const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00', idVerificationFeeCharged: false });
      const stubDb = makeDb({ creator });
      await withStubbedPayoutsRoutes(
        {
          [dbPath]: stubDb,
          [holdReleasePath]: noopHoldRelease(),
          [payoutsSvcPath]: {
            disburseFunds: async () => { throw new PermanentPayoutError('Malformed payout handle'); },
          },
        },
        async (routes) => {
          const { statusCode } = await invokeRoute(routes, 'POST', '/withdraw', {
            headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-fee-reversed' },
            body: { username: 'alice', amount: '40.00', pin: '1234' },
          });
          assert.equal(statusCode, 502);
          // Balance restored AND the fee-charged flag reverted, so the fee
          // is retried on the creator's next actual withdrawal.
          assert.equal(creator.balance, '100.00');
          assert.equal(creator.idVerificationFeeCharged, false);
          const reversalCall = stubDb.calls.adjustCreatorBalance.at(-1);
          assert.equal(reversalCall.deltas.idVerificationFeeCharged, false);
        }
      );
    });

    test('a transient failure on the fee-charging withdrawal threads idVerificationFeeApplied into the retry payload', async () => {
      const creator = baseCreator({ payoutPin: await pinHash('1234'), balance: '100.00', idVerificationFeeCharged: false });
      const stubDb = makeDb({ creator });
      const retryCalls = [];
      await withStubbedPayoutsRoutes(
        {
          [dbPath]: stubDb,
          [holdReleasePath]: noopHoldRelease(),
          [payoutsSvcPath]: {
            disburseFunds: async () => { throw new Error('ECONNRESET'); },
          },
          [retryQueuePath]: {
            enqueueFiatRetry: async (txId, payload, err) => { retryCalls.push({ txId, payload, err }); },
          },
        },
        async (routes) => {
          const { statusCode } = await invokeRoute(routes, 'POST', '/withdraw', {
            headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-fee-transient' },
            body: { username: 'alice', amount: '40.00', pin: '1234' },
          });
          assert.equal(statusCode, 202);
          // Flag was flipped true at debit time (still "in flight")...
          assert.equal(creator.idVerificationFeeCharged, true);
          // ...and the retry payload carries enough context for
          // payoutRetryQueue.js's reverseAndFail() to undo it later if this
          // withdrawal ultimately never goes through.
          assert.equal(retryCalls[0].payload.idVerificationFeeApplied, true);
        }
      );
    });

    test('a withdrawal too small to cover the fee is rejected with a clear 400 before touching the ledger', async () => {
      const creator = baseCreator({
        payoutPin: await pinHash('1234'),
        balance: '5.00',
        country: 'BR', currency: 'BRL', // mercadopago outbound is fee-free, isolates the id-verification-fee check
        idVerificationFeeCharged: false,
      });
      const stubDb = makeDb({ creator });
      await withStubbedPayoutsRoutes(
        { [dbPath]: stubDb, [holdReleasePath]: noopHoldRelease() },
        async (routes) => {
          const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/withdraw', {
            headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'key-too-small' },
            body: { username: 'alice', amount: '1.00', pin: '1234' },
          });
          assert.equal(statusCode, 400);
          assert.match(jsonBody.message, /too small to cover/);
          assert.equal(stubDb.calls.adjustCreatorBalance.length, 0);
          assert.equal(stubDb.calls.addTransaction.length, 0);
        }
      );
    });
  });
});

describe('POST /api/payouts/crypto-withdraw', () => {
  function makeCryptoDb({ creator, existingTx = null }) {
    const calls = { debitCreatorCrypto: [], refundCreatorCrypto: [], updateTransaction: [], addTransaction: [] };
    return {
      calls,
      getCreator: async () => creator,
      getTransactionByIdempotencyKey: async (key) => existingTx && existingTx.idempotencyKey === key ? existingTx : null,
      addTransaction: async (tx) => { calls.addTransaction.push(tx); return tx; },
      debitCreatorCrypto: async (username, coin, amount) => {
        calls.debitCreatorCrypto.push({ username, coin, amount });
        const Decimal = require('decimal.js');
        const cur = new Decimal(creator.cryptoBalances[coin] || '0');
        creator.cryptoBalances[coin] = cur.minus(amount).toFixed(8);
        return creator.cryptoBalances[coin];
      },
      refundCreatorCrypto: async (username, coin, amount) => {
        calls.refundCreatorCrypto.push({ username, coin, amount });
        const Decimal = require('decimal.js');
        const cur = new Decimal(creator.cryptoBalances[coin] || '0');
        creator.cryptoBalances[coin] = cur.plus(amount).toFixed(8);
      },
      updateTransaction: async (txId, updates) => { calls.updateTransaction.push({ txId, updates }); },
    };
  }

  test('refuses to withdraw a coin with no configured wallet address', async () => {
    const creator = baseCreator({
      payoutPin: await pinHash('1234'),
      cryptoBalances: { btc: '0.01000000' },
      cryptoAddresses: {},
    });
    const stubDb = makeCryptoDb({ creator });
    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/crypto-withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'ck-1' },
          body: { coin: 'btc', pin: '1234' },
        });
        assert.equal(statusCode, 400);
        assert.match(jsonBody.message, /No btc wallet address configured/i);
        assert.equal(stubDb.calls.debitCreatorCrypto.length, 0);
      }
    );
  });

  test('rejects withdrawing more than the coin balance available', async () => {
    const creator = baseCreator({
      payoutPin: await pinHash('1234'),
      cryptoBalances: { btc: '0.01000000' },
      cryptoAddresses: { btc: 'bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
    });
    const stubDb = makeCryptoDb({ creator });
    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/crypto-withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'ck-2' },
          body: { coin: 'btc', amount: '1.00000000', pin: '1234' },
        });
        assert.equal(statusCode, 400);
        assert.match(jsonBody.message, /Insufficient btc balance/i);
      }
    );
  });

  test('a duplicate Idempotency-Key on crypto withdrawal never debits the coin balance twice', async () => {
    const creator = baseCreator({
      payoutPin: await pinHash('1234'),
      cryptoBalances: { btc: '0.01000000' },
      cryptoAddresses: { btc: 'bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
    });
    const existingTx = { transactionId: 'wd_existing_crypto', status: 'success', idempotencyKey: 'ck-dup' };
    const stubDb = makeCryptoDb({ creator, existingTx });
    await withStubbedPayoutsRoutes(
      { [dbPath]: stubDb },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/crypto-withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'ck-dup' },
          body: { coin: 'btc', pin: '1234' },
        });
        assert.equal(statusCode, 200);
        assert.equal(jsonBody.transactionId, 'wd_existing_crypto');
        assert.equal(stubDb.calls.debitCreatorCrypto.length, 0);
      }
    );
  });

  test('a successful crypto withdrawal debits exactly the requested coin and calls NOWPayments once', async () => {
    const creator = baseCreator({
      payoutPin: await pinHash('1234'),
      cryptoBalances: { btc: '0.01000000', eth: '1.00000000' },
      cryptoAddresses: { btc: 'bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
    });
    const stubDb = makeCryptoDb({ creator });
    const disburseCalls = [];
    await withStubbedPayoutsRoutes(
      {
        [dbPath]: stubDb,
        [nowpaymentsPath]: {
          disburse: async (txId, amount, coin, address) => {
            disburseCalls.push({ txId, amount, coin, address });
            return { status: 'success', reference: 'np_ref' };
          },
        },
      },
      async (routes) => {
        const { statusCode, jsonBody } = await invokeRoute(routes, 'POST', '/crypto-withdraw', {
          headers: { authorization: `Bearer ${token('alice')}`, 'Idempotency-Key': 'ck-ok' },
          body: { coin: 'btc', amount: '0.00500000', pin: '1234' },
        });
        assert.equal(statusCode, 200, JSON.stringify(jsonBody));
        assert.equal(disburseCalls.length, 1);
        assert.equal(disburseCalls[0].coin, 'btc');
        // ETH balance must be completely untouched — coins are isolated.
        assert.equal(creator.cryptoBalances.eth, '1.00000000');
        assert.equal(stubDb.calls.debitCreatorCrypto.length, 1);
        assert.equal(stubDb.calls.debitCreatorCrypto[0].coin, 'btc');
      }
    );
  });
});
