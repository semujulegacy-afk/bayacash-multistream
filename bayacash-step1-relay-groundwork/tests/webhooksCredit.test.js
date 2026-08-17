// tests/webhooksCredit.test.js
//
// Covers routes/webhooks.js's exported creditCreatorIfNeeded() — the single
// ledger-crediting function every one of the six provider webhook handlers
// funnels through — plus POST /webhooks/stripe's signature verification,
// since that's the entry gate for the platform's largest-volume rail
// (Stripe is the global card fallback per README.md).
//
// services/db.js, services/notifier.js, services/pushNotifications.js,
// services/notifications.js, services/alertBus.js, and
// services/creatorWebhooks.js are substituted via require.cache — same
// convention as tests/adminRefundRoutes.test.js. services/feeEngine.js
// (reconcileFee) is used for real: it's pure fee-variance arithmetic, no I/O.
//
// This deliberately does NOT attempt full coverage of all nine webhook
// routes (paystack/pawapay/stripe/mercadopago/xendit/nowpayments) — that
// would mean faking six different providers' payload shapes and signature
// schemes. creditCreatorIfNeeded is where the money-moving logic common to
// all of them actually lives (hold-period selection, atomic double-credit
// prevention, split-tip sibling crediting), so it carries the highest value
// per test written.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_secret';

const dbPath              = require.resolve('../services/db');
const notifierPath        = require.resolve('../services/notifier');
const pushPath             = require.resolve('../services/pushNotifications');
const notificationsPath   = require.resolve('../services/notifications');
const alertBusPath        = require.resolve('../services/alertBus');
const creatorWebhooksPath = require.resolve('../services/creatorWebhooks');
const webhooksRoutePath   = require.resolve('../routes/webhooks');

function withStubbedWebhooksRoutes(overrides, fn) {
  const targets = [webhooksRoutePath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(webhooksRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

// No-op stand-ins for every best-effort side channel creditCreatorIfNeeded
// fans out to, so tests can assert on just the ledger/hold logic without
// each test needing to also mock email/push/webhook delivery.
function noopSideEffects(overrides = {}) {
  return {
    [notifierPath]: { sendFanReceipt: async () => {}, sendCreatorAlert: async () => {}, ...overrides.notifier },
    [pushPath]: { sendPush: async () => {}, ...overrides.push },
    [notificationsPath]: { notify: () => {}, ...overrides.notifications },
    [alertBusPath]: { publish: () => {}, ...overrides.alertBus },
    [creatorWebhooksPath]: { dispatchEvent: async () => {}, ...overrides.creatorWebhooks },
  };
}

function baseTx(overrides = {}) {
  return {
    transactionId: 'tx_1',
    type: 'tip',
    status: 'success',
    credited: false,
    creator: 'alice',
    provider: 'stripe',
    providerName: 'stripe',
    currency: 'USD',
    tipAmount: '10.00',
    creatorReceives: '8.80',
    networkFee: '0.30',
    totalCharged: '10.30',
    ...overrides,
  };
}

function baseCreator(overrides = {}) {
  return { username: 'alice', email: 'alice@example.com', balance: '0.00', heldBalance: '0.00', ...overrides };
}

describe('creditCreatorIfNeeded — the shared ledger-crediting path for every provider webhook', () => {
  test('a transaction that is not yet "success" is left alone (no claim, no balance touch)', async () => {
    const calls = { claim: 0, adjust: 0 };
    const stubDb = {
      getTransaction: async () => baseTx({ status: 'pending' }),
      claimTransactionForCredit: async () => { calls.claim++; return null; },
      adjustCreatorBalance: async () => { calls.adjust++; },
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        assert.equal(calls.claim, 0);
        assert.equal(calls.adjust, 0);
      }
    );
  });

  test('an already-credited transaction is left alone', async () => {
    const calls = { claim: 0 };
    const stubDb = {
      getTransaction: async () => baseTx({ credited: true }),
      claimTransactionForCredit: async () => { calls.claim++; return baseTx(); },
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        assert.equal(calls.claim, 0, 'must never even attempt the atomic claim once already credited');
      }
    );
  });

  test('losing the atomic claim (concurrent webhook redelivery) never touches the balance', async () => {
    const calls = { adjust: 0 };
    const stubDb = {
      getTransaction: async () => baseTx(),
      claimTransactionForCredit: async () => null, // another concurrent delivery already won
      adjustCreatorBalance: async () => { calls.adjust++; },
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        assert.equal(calls.adjust, 0, 'a caller that loses the claim race must be a pure no-op');
      }
    );
  });

  test('a Stripe (card) tip is held for the 15-day CARD window, not the 7-day LOCAL one', async () => {
    const creator = baseCreator();
    const updateCalls = [];
    const stubDb = {
      getTransaction: async () => baseTx({ provider: 'stripe', providerName: 'stripe' }),
      claimTransactionForCredit: async () => true,
      getCreator: async () => creator,
      updateTransaction: async (txId, updates) => { updateCalls.push(updates); },
      adjustCreatorBalance: async (username, deltas) => { creator.heldBalance = deltas.heldBalance.replace('+', ''); },
      incrementGoalProgress: async () => null,
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        const holdUpdate = updateCalls.find(u => u.holdType);
        assert.equal(holdUpdate.holdType, 'CARD');
        const releaseAt = new Date(holdUpdate.holdReleaseAt);
        const daysOut = Math.round((releaseAt - Date.now()) / (24 * 60 * 60 * 1000));
        assert.equal(daysOut, 15);
      }
    );
  });

  test('a mobile-money (pawapay) tip is held for the 7-day LOCAL window', async () => {
    const creator = baseCreator();
    const updateCalls = [];
    const stubDb = {
      getTransaction: async () => baseTx({ provider: 'pawapay', providerName: 'pawapay' }),
      claimTransactionForCredit: async () => true,
      getCreator: async () => creator,
      updateTransaction: async (txId, updates) => { updateCalls.push(updates); },
      adjustCreatorBalance: async () => {},
      incrementGoalProgress: async () => null,
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        const holdUpdate = updateCalls.find(u => u.holdType);
        assert.equal(holdUpdate.holdType, 'LOCAL');
        const releaseAt = new Date(holdUpdate.holdReleaseAt);
        const daysOut = Math.round((releaseAt - Date.now()) / (24 * 60 * 60 * 1000));
        assert.equal(daysOut, 7);
      }
    );
  });

  test('credits heldBalance by exactly creatorReceives, not tipAmount or totalCharged', async () => {
    const creator = baseCreator();
    const adjustCalls = [];
    const stubDb = {
      getTransaction: async () => baseTx({ tipAmount: '10.00', creatorReceives: '8.80', totalCharged: '10.30' }),
      claimTransactionForCredit: async () => true,
      getCreator: async () => creator,
      updateTransaction: async () => {},
      adjustCreatorBalance: async (username, deltas) => { adjustCalls.push(deltas); },
      incrementGoalProgress: async () => null,
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        assert.equal(adjustCalls.length, 1);
        assert.equal(adjustCalls[0].heldBalance, '+8.80');
      }
    );
  });

  test('sendReceipt:false (used for split-tip siblings) suppresses the fan receipt but still alerts the creator', async () => {
    const creator = baseCreator();
    const receiptCalls = [];
    const alertCalls = [];
    const stubDb = {
      getTransaction: async () => baseTx(),
      claimTransactionForCredit: async () => true,
      getCreator: async () => creator,
      updateTransaction: async () => {},
      adjustCreatorBalance: async () => {},
      incrementGoalProgress: async () => null,
    };
    await withStubbedWebhooksRoutes(
      {
        [dbPath]: stubDb,
        ...noopSideEffects({
          notifier: {
            sendFanReceipt: async (args) => receiptCalls.push(args),
            sendCreatorAlert: async (args) => alertCalls.push(args),
          },
        }),
      },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1', null, { sendReceipt: false });
        assert.equal(receiptCalls.length, 0);
        assert.equal(alertCalls.length, 1);
      }
    );
  });

  test('a co-stream split tip also credits its sibling row, each with its own hold', async () => {
    const creatorA = baseCreator({ username: 'alice' });
    const creatorB = baseCreator({ username: 'bob' });
    const siblingTx = baseTx({
      transactionId: 'tx_2_sibling',
      creator: 'bob',
      creatorReceives: '4.40',
      status: 'success',
      credited: false,
    });
    const claimedIds = [];
    const adjustCalls = [];
    const stubDb = {
      getTransaction: async (txId) => (txId === 'tx_1' ? baseTx({ splitGroupId: 'split_1' }) : siblingTx),
      claimTransactionForCredit: async (txId) => { claimedIds.push(txId); return true; },
      getCreator: async (username) => (username === 'alice' ? creatorA : creatorB),
      updateTransaction: async () => {},
      adjustCreatorBalance: async (username, deltas) => { adjustCalls.push({ username, deltas }); },
      incrementGoalProgress: async () => null,
      getSplitSiblings: async (splitGroupId, excludeTxId) => {
        assert.equal(splitGroupId, 'split_1');
        assert.equal(excludeTxId, 'tx_1');
        return [siblingTx];
      },
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        await routes.creditCreatorIfNeeded('tx_1');
        assert.deepEqual(claimedIds, ['tx_1', 'tx_2_sibling']);
        assert.equal(adjustCalls.length, 2);
        assert.equal(adjustCalls[0].username, 'alice');
        assert.equal(adjustCalls[1].username, 'bob');
        assert.equal(adjustCalls[1].deltas.heldBalance, '+4.40');
      }
    );
  });

  test('a sibling that fails to credit does not unwind or throw from the primary credit', async () => {
    const creatorA = baseCreator({ username: 'alice' });
    const siblingTx = baseTx({ transactionId: 'tx_2_sibling', creator: 'bob' });
    const stubDb = {
      getTransaction: async (txId) => (txId === 'tx_1' ? baseTx({ splitGroupId: 'split_1' }) : siblingTx),
      claimTransactionForCredit: async (txId) => {
        if (txId === 'tx_2_sibling') throw new Error('sibling DB blew up');
        return true;
      },
      getCreator: async () => creatorA,
      updateTransaction: async () => {},
      adjustCreatorBalance: async () => {},
      incrementGoalProgress: async () => null,
      getSplitSiblings: async () => [siblingTx],
    };
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        // Must resolve, not reject — alice's already-successful credit must
        // never be rolled back because bob's sibling row hit an error.
        await assert.doesNotReject(() => routes.creditCreatorIfNeeded('tx_1'));
      }
    );
  });
});

describe('POST /webhooks/stripe — signature verification gate', () => {
  function stripeSig(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
    const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
    return `t=${timestamp},v1=${signature}`;
  }

  async function callStripeWebhook(routes, { rawBody, signatureHeader }) {
    const layer = routes.stack.find(l => l.route && l.route.path === '/stripe' && l.route.methods.post);
    const req = { headers: { 'stripe-signature': signatureHeader }, rawBody, body: JSON.parse(rawBody) };
    return new Promise((resolve, reject) => {
      let statusCode = 200;
      const res = {
        status(code) { statusCode = code; return this; },
        json(b) { resolve({ statusCode, jsonBody: b }); return this; },
        sendStatus(code) { resolve({ statusCode: code, jsonBody: null }); return this; },
      };
      const handler = layer.route.stack[0].handle; // single asyncHandler-wrapped middleware
      Promise.resolve(handler(req, res, reject)).catch(reject);
    });
  }

  test('rejects a request with no stripe-signature header', async () => {
    const rawBody = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: {} } });
    await withStubbedWebhooksRoutes(
      { [dbPath]: {}, ...noopSideEffects() },
      async (routes) => {
        const { statusCode } = await callStripeWebhook(routes, { rawBody, signatureHeader: undefined });
        assert.equal(statusCode, 401);
      }
    );
  });

  test('rejects a request with a signature computed from the wrong secret', async () => {
    const rawBody = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: {} } });
    const badSig = stripeSig(rawBody, 'wrong_secret');
    await withStubbedWebhooksRoutes(
      { [dbPath]: {}, ...noopSideEffects() },
      async (routes) => {
        const { statusCode } = await callStripeWebhook(routes, { rawBody, signatureHeader: badSig });
        assert.equal(statusCode, 401);
      }
    );
  });

  test('rejects a correctly-signed but stale (>5 minute old) payload — replay protection', async () => {
    const rawBody = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: {} } });
    const staleTimestamp = Math.floor(Date.now() / 1000) - 400; // > 300s tolerance
    const sig = stripeSig(rawBody, process.env.STRIPE_WEBHOOK_SECRET, staleTimestamp);
    await withStubbedWebhooksRoutes(
      { [dbPath]: {}, ...noopSideEffects() },
      async (routes) => {
        const { statusCode } = await callStripeWebhook(routes, { rawBody, signatureHeader: sig });
        assert.equal(statusCode, 401);
      }
    );
  });

  test('accepts a correctly-signed, fresh payment_intent.succeeded and credits the transaction', async () => {
    const creator = baseCreator();
    const creditedTxIds = [];
    const stubDb = {
      getTransaction: async (txId) => (creditedTxIds.includes(txId) ? { ...baseTx({ transactionId: txId }), credited: true } : baseTx({ transactionId: txId, status: 'pending', credited: false })),
      updateTransaction: async (txId, updates) => { if (updates.status === 'success') creditedTxIds.push(txId); },
      claimTransactionForCredit: async () => true,
      getCreator: async () => creator,
      adjustCreatorBalance: async () => {},
      incrementGoalProgress: async () => null,
    };
    const rawBody = JSON.stringify({
      type: 'payment_intent.succeeded',
      data: { object: { metadata: { txId: 'tx_real' } } },
    });
    const sig = stripeSig(rawBody, process.env.STRIPE_WEBHOOK_SECRET);
    await withStubbedWebhooksRoutes(
      { [dbPath]: stubDb, ...noopSideEffects() },
      async (routes) => {
        const { statusCode } = await callStripeWebhook(routes, { rawBody, signatureHeader: sig });
        assert.equal(statusCode, 200);
        assert.deepEqual(creditedTxIds, ['tx_real']);
      }
    );
  });
});
