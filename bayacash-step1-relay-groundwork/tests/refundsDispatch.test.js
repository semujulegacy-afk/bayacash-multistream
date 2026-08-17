// tests/refundsDispatch.test.js
//
// Covers services/refunds.js — the dispatcher that routes an admin-issued
// fan-tip refund to the correct provider module, then applies the ledger
// side effects via db.claimRefund()/failRefund()/completeRefund(). See
// schema_refunds_migration.sql for the design.
//
// Every provider module and services/db.js are substituted via
// require.cache — no real Postgres connection or network call, same
// convention as tests/reconciliation.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath          = require.resolve('../services/db');
const stripePath      = require.resolve('../services/providers/stripe');
const paystackPath    = require.resolve('../services/providers/paystack');
const pawapayPath     = require.resolve('../services/providers/pawapay');
const mercadopagoPath = require.resolve('../services/providers/mercadopago');
const xenditPath      = require.resolve('../services/providers/xendit');
const refundsPath     = require.resolve('../services/refunds');

function withStubbedRefunds(overrides, fn) {
  const savedTarget = require.cache[refundsPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[refundsPath];

  return Promise.resolve()
    .then(() => fn(require(refundsPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[refundsPath] = savedTarget; else delete require.cache[refundsPath];
    });
}

function baseTx(overrides = {}) {
  return {
    transactionId: 'tx_1',
    creator: 'alice',
    type: 'tip',
    status: 'success',
    provider: 'stripe',
    providerRef: 'pi_123',
    totalCharged: '100.00',
    creatorReceives: '88.00',
    currency: 'USD',
    ...overrides,
  };
}

describe('services/refunds.js — issueRefund()', () => {
  test('rejects crypto (nowpayments) with a clear, non-retryable message', async () => {
    await withStubbedRefunds({
      [dbPath]: {},
      [stripePath]: {}, [paystackPath]: {}, [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx({ provider: 'nowpayments' }) });
      assert.equal(result.outcome, 'unsupported');
      assert.match(result.message, /irreversible/);
    });
  });

  test('rejects an unrecognized provider', async () => {
    await withStubbedRefunds({
      [dbPath]: {},
      [stripePath]: {}, [paystackPath]: {}, [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx({ provider: 'some_new_rail' }) });
      assert.equal(result.outcome, 'unsupported');
    });
  });

  test('reports already_active when claimRefund() returns null (idempotency guard tripped)', async () => {
    await withStubbedRefunds({
      [dbPath]: { claimRefund: async () => null },
      [stripePath]: { refund: async () => { throw new Error('should not be called'); } },
      [paystackPath]: {}, [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx() });
      assert.equal(result.outcome, 'already_active');
    });
  });

  test('marks the refund failed (not thrown) when the provider call throws', async () => {
    let failedWith = null;
    await withStubbedRefunds({
      [dbPath]: {
        claimRefund: async () => ({ id: 'r1' }),
        failRefund: async (id, reason) => { failedWith = { id, reason }; },
      },
      [stripePath]: { refund: async () => { throw new Error('card issuer declined the refund'); } },
      [paystackPath]: {}, [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx() });
      assert.equal(result.outcome, 'failed');
      assert.match(result.message, /declined/);
      assert.equal(failedWith.id, 'r1');
    });
  });

  test('marks the refund failed when the provider reports success:false', async () => {
    await withStubbedRefunds({
      [dbPath]: {
        claimRefund: async () => ({ id: 'r1' }),
        failRefund: async () => {},
      },
      [stripePath]: { refund: async () => ({ success: false, raw: { status: 'failed' } }) },
      [paystackPath]: {}, [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx() });
      assert.equal(result.outcome, 'failed');
    });
  });

  test('happy path: claims, calls the right provider, completes, returns new balance', async () => {
    let completedWith = null;
    let calledProviderWith = null;
    await withStubbedRefunds({
      [dbPath]: {
        claimRefund: async () => ({ id: 'r1' }),
        completeRefund: async (id, args) => {
          completedWith = { id, args };
          return { completed: true, refund: { id, status: 'succeeded' }, newBalance: '54.00' };
        },
      },
      [stripePath]: {
        refund: async (ref, amount, currency) => {
          calledProviderWith = { ref, amount, currency };
          return { success: true, providerRefundId: 're_abc' };
        },
      },
      [paystackPath]: {}, [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx(), reason: 'fan requested', initiatedBy: 'admin1' });
      assert.equal(result.outcome, 'succeeded');
      assert.equal(result.newBalance, '54.00');
      assert.equal(calledProviderWith.ref, 'pi_123');
      assert.equal(calledProviderWith.amount, '100.00');
      assert.equal(completedWith.id, 'r1');
      assert.equal(completedWith.args.providerRefundId, 're_abc');
    });
  });

  test('routes to the correct provider module based on transaction.provider', async () => {
    let hitPaystack = false;
    await withStubbedRefunds({
      [dbPath]: {
        claimRefund: async () => ({ id: 'r2' }),
        completeRefund: async () => ({ completed: true, refund: {}, newBalance: '0' }),
      },
      [stripePath]: { refund: async () => { throw new Error('wrong provider called'); } },
      [paystackPath]: { refund: async () => { hitPaystack = true; return { success: true, providerRefundId: 'rf_1' }; } },
      [pawapayPath]: {}, [mercadopagoPath]: {}, [xenditPath]: {},
    }, async ({ issueRefund }) => {
      const result = await issueRefund({ transaction: baseTx({ provider: 'paystack', providerRef: 'ref_abc' }) });
      assert.equal(result.outcome, 'succeeded');
      assert.equal(hitPaystack, true);
    });
  });
});
