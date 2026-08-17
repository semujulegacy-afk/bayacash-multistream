// tests/webhookSplitCredit.test.js
//
// Covers routes/webhooks.js's creditCreatorIfNeeded() — specifically the
// co-stream split-tip sibling-mirroring path added alongside
// schema_costream_split_tip_migration.sql. Ordinary (non-split) crediting
// is exercised implicitly since the split path reuses the same function.
//
// This project has no DB-mocking harness, so services/db.js,
// services/notifier.js, and services/alertBus.js are substituted via
// require.cache before routes/webhooks.js is loaded — same convention as
// tests/reconciliation.test.js and tests/payoutRetryDeadLetter.test.js.
// Runs with no real Postgres connection or network access.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const alertBusPath  = require.resolve('../services/alertBus');
const webhooksPath  = require.resolve('../routes/webhooks');

function withStubbedWebhooks(overrides, fn) {
  const savedTarget = require.cache[webhooksPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[webhooksPath];

  return Promise.resolve()
    .then(() => fn(require(webhooksPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[webhooksPath] = savedTarget; else delete require.cache[webhooksPath];
    });
}

function noopNotifier() {
  return {
    sendFanReceipt:      async () => {},
    sendCreatorAlert:    async () => {},
    sendPayoutFailureAlert: async () => {},
    sendOpsAlert:        async () => {},
  };
}

function noopAlertBus() {
  return { publish: () => {} };
}

// Builds a minimal split-tip pair: row A (the real charge, just confirmed
// 'success' by a webhook) and row B (still 'pending', no provider_ref of
// its own) — exactly the shape routes/checkout.js's /co/:slug/process-tip
// writes.
function makeSplitPair() {
  const rowA = {
    transactionId: 'tx_A', creator: 'alice', provider: 'stripe', providerRef: 'pi_real',
    status: 'success', credited: false, currency: 'USD',
    tipAmount: '600.00', networkFee: '30.00', totalCharged: '630.00',
    platformFee: '72.00', creatorReceives: '528.00',
    payerEmail: 'fan@example.com', paymentMethod: 'CARD',
    splitGroupId: 'grp_1', splitRole: 'A', splitPercent: '60.00', splitPartnerUsername: 'bob',
    giftId: null, giftName: null,
  };
  const rowB = {
    transactionId: 'tx_B', creator: 'bob', provider: 'stripe', providerRef: null,
    status: 'pending', credited: false, currency: 'USD',
    tipAmount: '400.00', networkFee: null, totalCharged: null,
    platformFee: '48.00', creatorReceives: '352.00',
    payerEmail: 'fan@example.com', paymentMethod: 'CARD',
    splitGroupId: 'grp_1', splitRole: 'B', splitPercent: '40.00', splitPartnerUsername: 'alice',
    giftId: null, giftName: null,
  };
  return { rowA, rowB };
}

describe('creditCreatorIfNeeded() — co-stream split-tip sibling crediting', () => {
  test('confirming row A also credits sibling row B, both held at their own share', async () => {
    const { rowA, rowB } = makeSplitPair();
    const store = { tx_A: { ...rowA }, tx_B: { ...rowB } };
    const balances = { alice: { balance: '0.00', heldBalance: '0.00' }, bob: { balance: '0.00', heldBalance: '0.00' } };
    const heldCalls = [];
    const receiptCalls = [];

    const dbStub = {
      getTransaction: async (id) => ({ ...store[id] }),
      claimTransactionForCredit: async (id) => {
        if (store[id].credited) return null;
        store[id].credited = true;
        return { ...store[id] };
      },
      getCreator: async (username) => ({ username, email: `${username}@x.com`, currency: 'USD', ...balances[username] }),
      updateTransaction: async (id, updates) => { Object.assign(store[id], updates); return { ...store[id] }; },
      adjustCreatorBalance: async (username, deltas) => {
        heldCalls.push({ username, deltas });
        return balances[username];
      },
      incrementGoalProgress: async () => null,
      getSplitSiblings: async (splitGroupId, excludeId) => {
        return Object.values(store).filter(t => t.splitGroupId === splitGroupId && t.transactionId !== excludeId).map(t => ({ ...t }));
      },
    };

    const notifierStub = {
      ...noopNotifier(),
      sendFanReceipt: async (args) => receiptCalls.push(args),
    };

    await withStubbedWebhooks(
      { [dbPath]: dbStub, [notifierPath]: notifierStub, [alertBusPath]: noopAlertBus() },
      async (webhooks) => {
        await webhooks.creditCreatorIfNeeded('tx_A', null);
      }
    );

    // Both rows credited, each held for their own share.
    assert.equal(store.tx_A.credited, true);
    assert.equal(store.tx_B.credited, true);
    assert.equal(store.tx_A.held, true);
    assert.equal(store.tx_B.held, true);

    // Row B was mirrored to 'success' and inherited row A's real providerRef.
    assert.equal(store.tx_B.status, 'success');
    assert.equal(store.tx_B.providerRef, 'pi_real');

    // Each creator's held balance moved by exactly THEIR OWN share, not the
    // full tip and not each other's share.
    const aliceHeld = heldCalls.find(c => c.username === 'alice');
    const bobHeld   = heldCalls.find(c => c.username === 'bob');
    assert.equal(aliceHeld.deltas.heldBalance, '+528.00');
    assert.equal(bobHeld.deltas.heldBalance, '+352.00');

    // Fan got exactly ONE receipt (for row A), not two.
    assert.equal(receiptCalls.length, 1);
    assert.equal(receiptCalls[0].creatorUsername, 'alice');
  });

  test('an already-credited row A is a no-op — no double crediting, no re-mirroring', async () => {
    const { rowA, rowB } = makeSplitPair();
    rowA.credited = true; // already processed by an earlier webhook delivery
    const store = { tx_A: { ...rowA }, tx_B: { ...rowB } };
    let claimCalls = 0;

    const dbStub = {
      getTransaction: async (id) => ({ ...store[id] }),
      claimTransactionForCredit: async (id) => { claimCalls++; return null; },
      getCreator: async () => { throw new Error('should not be reached'); },
      updateTransaction: async () => { throw new Error('should not be reached'); },
      adjustCreatorBalance: async () => { throw new Error('should not be reached'); },
      incrementGoalProgress: async () => null,
      getSplitSiblings: async () => { throw new Error('should not be reached — sibling lookup only happens after a successful claim'); },
    };

    await withStubbedWebhooks(
      { [dbPath]: dbStub, [notifierPath]: noopNotifier(), [alertBusPath]: noopAlertBus() },
      async (webhooks) => {
        await webhooks.creditCreatorIfNeeded('tx_A', null);
      }
    );

    // credited=true short-circuits before even attempting the claim.
    assert.equal(claimCalls, 0);
    assert.equal(store.tx_B.status, 'pending', 'sibling must never be touched for an already-credited row');
  });

  test('a non-split (ordinary) tip never looks up siblings', async () => {
    const store = {
      tx_solo: {
        transactionId: 'tx_solo', creator: 'carol', provider: 'stripe', providerRef: 'pi_solo',
        status: 'success', credited: false, currency: 'USD',
        tipAmount: '100.00', networkFee: '5.00', totalCharged: '105.00',
        platformFee: '12.00', creatorReceives: '88.00',
        payerEmail: 'fan@example.com', paymentMethod: 'CARD',
        splitGroupId: null, splitRole: null, giftId: null, giftName: null,
      },
    };
    let siblingLookups = 0;

    const dbStub = {
      getTransaction: async (id) => ({ ...store[id] }),
      claimTransactionForCredit: async (id) => { store[id].credited = true; return { ...store[id] }; },
      getCreator: async (username) => ({ username, email: 'c@x.com', currency: 'USD', balance: '0.00', heldBalance: '0.00' }),
      updateTransaction: async (id, updates) => { Object.assign(store[id], updates); return { ...store[id] }; },
      adjustCreatorBalance: async () => ({ balance: '0.00', heldBalance: '88.00' }),
      incrementGoalProgress: async () => null,
      getSplitSiblings: async () => { siblingLookups++; return []; },
    };

    await withStubbedWebhooks(
      { [dbPath]: dbStub, [notifierPath]: noopNotifier(), [alertBusPath]: noopAlertBus() },
      async (webhooks) => {
        await webhooks.creditCreatorIfNeeded('tx_solo', null);
      }
    );

    assert.equal(siblingLookups, 0, 'ordinary tips have no splitGroupId — sibling lookup should never run');
  });
});
