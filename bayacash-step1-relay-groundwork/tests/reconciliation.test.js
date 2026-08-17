// tests/reconciliation.test.js
//
// Covers services/reconciliation.js — the periodic sweep that re-verifies
// recent tips against each provider and pages ops on any status mismatch.
//
// This project has no DB-mocking harness, so services/db.js, notifier.js,
// and every provider module are substituted via require.cache before
// services/reconciliation.js is loaded — this runs with no real Postgres
// connection or network access, same convention as
// tests/payoutRetryDeadLetter.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath          = require.resolve('../services/db');
const notifierPath    = require.resolve('../services/notifier');
const stripePath      = require.resolve('../services/providers/stripe');
const paystackPath    = require.resolve('../services/providers/paystack');
const pawapayPath     = require.resolve('../services/providers/pawapay');
const mercadopagoPath = require.resolve('../services/providers/mercadopago');
const xenditPath      = require.resolve('../services/providers/xendit');
const nowpaymentsPath = require.resolve('../services/providers/nowpayments');
const reconciliationPath = require.resolve('../services/reconciliation');

function withStubbedReconciliation(overrides, fn) {
  const savedTarget = require.cache[reconciliationPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[reconciliationPath];

  return Promise.resolve()
    .then(() => fn(require(reconciliationPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[reconciliationPath] = savedTarget; else delete require.cache[reconciliationPath];
    });
}

// All six provider stubs default to "never called" — individual tests
// override just the ones they exercise.
function noopProviders() {
  const neverCalled = (name) => async () => { throw new Error(`${name}.verify() should not have been called`); };
  return {
    [stripePath]:      { verify: neverCalled('stripe') },
    [paystackPath]:    { verify: neverCalled('paystack') },
    [pawapayPath]:     { verify: neverCalled('pawapay') },
    [mercadopagoPath]: { verify: neverCalled('mercadopago') },
    [xenditPath]:      { verify: neverCalled('xendit') },
    [nowpaymentsPath]: { verify: neverCalled('nowpayments') },
  };
}

function makeTx(overrides = {}) {
  return {
    transactionId: 'tx_test1',
    creator: 'alice',
    provider: 'stripe',
    providerRef: 'pi_test1',
    status: 'success',
    credited: true,
    totalCharged: '1000.00',
    tipAmount: '880.00',
    currency: 'USD',
    ...overrides,
  };
}

describe('runReconciliationSweep()', () => {
  test('no mismatches: matching status across all candidates, no alert fires', async () => {
    const alerts = [];
    const dbStub = {
      listReconcilableTransactions: async () => [makeTx()],
    };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedReconciliation(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        ...noopProviders(),
        [stripePath]: { verify: async (ref) => { assert.equal(ref, 'pi_test1'); return { status: 'success', raw: {} }; } },
      },
      async (reconciliation) => {
        const result = await reconciliation.runReconciliationSweep();
        assert.equal(result.checked, 1);
        assert.equal(result.mismatches.length, 0);
        assert.equal(result.skipped.length, 0);
      }
    );

    assert.equal(alerts.length, 0, 'no alert should fire when nothing mismatches');
  });

  test('mismatch: we say success but provider says failed — reports it and alerts, without touching any balance', async () => {
    const alerts = [];
    const dbStub = {
      listReconcilableTransactions: async () => [makeTx({ status: 'success', credited: true })],
    };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedReconciliation(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        ...noopProviders(),
        [stripePath]: { verify: async () => ({ status: 'failed', raw: {} }) },
      },
      async (reconciliation) => {
        const result = await reconciliation.runReconciliationSweep();
        assert.equal(result.checked, 1);
        assert.equal(result.mismatches.length, 1);
        assert.equal(result.mismatches[0].transactionId, 'tx_test1');
        assert.equal(result.mismatches[0].ourStatus, 'success');
        assert.equal(result.mismatches[0].providerStatus, 'failed');
        assert.equal(result.mismatches[0].credited, true);
      }
    );

    assert.equal(alerts.length, 1, 'exactly one ops alert should fire for the mismatch batch');
    assert.match(alerts[0].title, /1 mismatch/);
    assert.match(alerts[0].detail, /tx_test1/);
    assert.match(alerts[0].detail, /no balances were changed/i);
  });

  test('provider verify() throws: transaction is skipped, not reported as a mismatch', async () => {
    const alerts = [];
    const dbStub = {
      listReconcilableTransactions: async () => [makeTx()],
    };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedReconciliation(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        ...noopProviders(),
        [stripePath]: { verify: async () => { throw new Error('rate limited'); } },
      },
      async (reconciliation) => {
        const result = await reconciliation.runReconciliationSweep();
        assert.equal(result.mismatches.length, 0, 'a verify() failure must never be treated as a confirmed mismatch');
        assert.equal(result.skipped.length, 1);
        assert.match(result.skipped[0].reason, /rate limited/);
      }
    );

    assert.equal(alerts.length, 0, 'no alert should fire for a skipped (unverifiable) transaction');
  });

  test('unknown provider on the row: skipped rather than crashing the sweep', async () => {
    const dbStub = {
      listReconcilableTransactions: async () => [makeTx({ provider: 'some_future_provider' })],
    };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedReconciliation(
      { [dbPath]: dbStub, [notifierPath]: notifierStub, ...noopProviders() },
      async (reconciliation) => {
        const result = await reconciliation.runReconciliationSweep();
        assert.equal(result.mismatches.length, 0);
        assert.equal(result.skipped.length, 1);
        assert.match(result.skipped[0].reason, /no verifier registered/);
      }
    );
  });

  test('one bad transaction never blocks the rest of the sweep', async () => {
    const dbStub = {
      listReconcilableTransactions: async () => [
        makeTx({ transactionId: 'tx_bad', provider: 'stripe', providerRef: 'pi_bad' }),
        makeTx({ transactionId: 'tx_good', provider: 'paystack', providerRef: 'ref_good', status: 'success' }),
      ],
    };
    const alerts = [];
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedReconciliation(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        ...noopProviders(),
        [stripePath]:   { verify: async () => { throw new Error('stripe is down'); } },
        [paystackPath]: { verify: async () => ({ status: 'failed', raw: {} }) },
      },
      async (reconciliation) => {
        const result = await reconciliation.runReconciliationSweep();
        assert.equal(result.checked, 2);
        assert.equal(result.skipped.length, 1);
        assert.equal(result.skipped[0].transactionId, 'tx_bad');
        assert.equal(result.mismatches.length, 1);
        assert.equal(result.mismatches[0].transactionId, 'tx_good');
      }
    );

    assert.equal(alerts.length, 1);
  });

  test('startReconciliationScheduler() runs an immediate sweep and can be stopped cleanly', async () => {
    let sweepCalls = 0;
    const dbStub = {
      listReconcilableTransactions: async () => { sweepCalls++; return []; },
    };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedReconciliation(
      { [dbPath]: dbStub, [notifierPath]: notifierStub, ...noopProviders() },
      async (reconciliation) => {
        reconciliation.startReconciliationScheduler(60 * 60 * 1000);
        // Immediate sweep runs async (not awaited internally) — give it a tick.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(sweepCalls, 1, 'starting the scheduler should run one sweep immediately');
        reconciliation.stopReconciliationScheduler();
      }
    );
  });
});
