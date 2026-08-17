// tests/payoutRetryDeadLetter.test.js
//
// Covers the dead-letter alerting added to reverseAndFail() in
// services/payoutRetryQueue.js: when a payout retry either hits a
// PermanentPayoutError or exhausts MAX_ATTEMPTS, the balance is reversed
// (existing behavior) AND — as of this change — sendPayoutFailureAlert()
// is called so ops (Slack, via notifier.js) and the creator (email, if on
// file) are told. Before this change, that final failure was only ever
// written to console — nobody was notified.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/payoutRetryQueue.js is loaded — this runs with no real
// Postgres connection or network access. reverseAndFail() is exported
// from payoutRetryQueue.js ("exposed for tests", same as
// processDueRetries) so it can be driven directly rather than only via a
// full claimDuePayoutRetries() round trip.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath          = require.resolve('../services/db');
const notifierPath    = require.resolve('../services/notifier');
const payoutsPath     = require.resolve('../services/payouts');
const nowpaymentsPath = require.resolve('../services/providers/nowpayments');
const queuePath       = require.resolve('../services/payoutRetryQueue');
const { PermanentPayoutError } = require('../services/payoutErrors');

// Swaps require.cache entries for the given absolute paths, requires a
// fresh copy of payoutRetryQueue.js against those stubs, runs `fn` against
// it, then restores the original cache state — so stubbing one test never
// leaks into another.
function withStubbedQueue(overrides, fn) {
  const savedQueue = require.cache[queuePath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[queuePath];

  return Promise.resolve()
    .then(() => fn(require(queuePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedQueue) require.cache[queuePath] = savedQueue; else delete require.cache[queuePath];
    });
}

function makeStubs({ getCreator } = {}) {
  const calls = { balanceOps: [], updateTransaction: [], alerts: [] };
  const dbStub = {
    adjustCreatorBalance: async (username, opts) => {
      calls.balanceOps.push({ kind: 'fiat', username, opts });
      return { balance: '100.00' };
    },
    refundCreatorCrypto: async (username, coin, amount) => {
      calls.balanceOps.push({ kind: 'crypto', username, coin, amount });
    },
    updateTransaction: async (txId, fields) => {
      calls.updateTransaction.push({ txId, fields });
    },
    getCreator: getCreator || (async (username) => ({ username, email: 'creator@example.com' })),
  };
  const notifierStub = {
    sendPayoutFailureAlert: async (params) => { calls.alerts.push(params); },
  };
  return { calls, dbStub, notifierStub };
}

describe('reverseAndFail() dead-letter alerting', () => {
  test('exhausted transient error on fiat rail: reverses balance and alerts once with correct attempt count', async () => {
    const { calls, dbStub, notifierStub } = makeStubs();

    await withStubbedQueue(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        [payoutsPath]: { disburseFunds: async () => {} },
        [nowpaymentsPath]: { disburse: async () => {} },
      },
      async (queue) => {
        const retryRow = {
          transactionId: 'wd_test1',
          rail: 'fiat',
          attemptCount: 7, // this failure is the 8th and final attempt
          lastError: 'stale error from a previous attempt',
          payload: { username: 'alice', requested: '50.00', currency: 'UGX' },
        };
        await queue.reverseAndFail(retryRow, new Error('ECONNRESET'));
      }
    );

    assert.equal(calls.balanceOps.length, 1);
    assert.deepEqual(calls.balanceOps[0], {
      kind: 'fiat', username: 'alice', opts: { balance: '+50.00' },
    });

    assert.equal(calls.updateTransaction.length, 1);
    assert.equal(calls.updateTransaction[0].txId, 'wd_test1');
    assert.equal(calls.updateTransaction[0].fields.status, 'failed');

    assert.equal(calls.alerts.length, 1, 'exactly one dead-letter alert should fire');
    const alert = calls.alerts[0];
    assert.equal(alert.creatorUsername, 'alice');
    assert.equal(alert.creatorEmail, 'creator@example.com');
    assert.equal(alert.amount, '50.00');
    assert.equal(alert.currency, 'UGX');
    assert.equal(alert.txId, 'wd_test1');
    assert.match(alert.reason, /ECONNRESET/);
    assert.match(alert.reason, /exhausted all 8 retry attempts/);
  });

  test('permanent error on crypto rail: refunds crypto balance, uses coin as currency, no email on file', async () => {
    const { calls, dbStub, notifierStub } = makeStubs({ getCreator: async () => ({ username: 'bob', email: null }) });

    await withStubbedQueue(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        [payoutsPath]: { disburseFunds: async () => {} },
        [nowpaymentsPath]: { disburse: async () => {} },
      },
      async (queue) => {
        const retryRow = {
          transactionId: 'wd_test2',
          rail: 'crypto',
          attemptCount: 1,
          lastError: null,
          payload: { username: 'bob', requested: '0.00500000', coin: 'usdttrc20' },
        };
        await queue.reverseAndFail(retryRow, new PermanentPayoutError('invalid wallet address'));
      }
    );

    assert.equal(calls.balanceOps.length, 1);
    assert.deepEqual(calls.balanceOps[0], {
      kind: 'crypto', username: 'bob', coin: 'usdttrc20', amount: '0.00500000',
    });

    assert.equal(calls.alerts.length, 1);
    const alert = calls.alerts[0];
    assert.equal(alert.creatorEmail, null, 'no email on file — notifier decides whether to skip, not the queue');
    assert.equal(alert.currency, 'usdttrc20', 'falls back to coin when no fiat currency is present');
    assert.match(alert.reason, /invalid wallet address/);
    assert.match(alert.reason, /permanent error — not retried further/);
  });

  test('dead-letter alert failure never masks a successful balance reversal', async () => {
    const { calls, dbStub } = makeStubs();
    const notifierStub = {
      sendPayoutFailureAlert: async () => { throw new Error('Slack webhook down'); },
    };

    await withStubbedQueue(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        [payoutsPath]: { disburseFunds: async () => {} },
        [nowpaymentsPath]: { disburse: async () => {} },
      },
      async (queue) => {
        const retryRow = {
          transactionId: 'wd_test3',
          rail: 'fiat',
          attemptCount: 7,
          lastError: null,
          payload: { username: 'carol', requested: '10.00', currency: 'KES' },
        };
        // Must not throw even though the alert itself fails.
        await assert.doesNotReject(() => queue.reverseAndFail(retryRow, new Error('timeout')));
      }
    );

    // Balance reversal and transaction update still happened despite the
    // alert failing.
    assert.equal(calls.balanceOps.length, 1);
    assert.equal(calls.updateTransaction.length, 1);
    assert.equal(calls.updateTransaction[0].fields.status, 'failed');
  });

  test('a getCreator lookup failure still results in an alert attempt with no email, and never throws', async () => {
    const { calls, dbStub } = makeStubs({
      getCreator: async () => { throw new Error('DB connection reset'); },
    });
    const notifierStub = {
      sendPayoutFailureAlert: async (params) => { calls.alerts.push(params); },
    };

    await withStubbedQueue(
      {
        [dbPath]: dbStub,
        [notifierPath]: notifierStub,
        [payoutsPath]: { disburseFunds: async () => {} },
        [nowpaymentsPath]: { disburse: async () => {} },
      },
      async (queue) => {
        const retryRow = {
          transactionId: 'wd_test4',
          rail: 'fiat',
          attemptCount: 7,
          lastError: null,
          payload: { username: 'dave', requested: '5.00', currency: 'GHS' },
        };
        await assert.doesNotReject(() => queue.reverseAndFail(retryRow, new Error('provider 500')));
      }
    );

    assert.equal(calls.alerts.length, 1);
    assert.equal(calls.alerts[0].creatorEmail, null);
  });
});
