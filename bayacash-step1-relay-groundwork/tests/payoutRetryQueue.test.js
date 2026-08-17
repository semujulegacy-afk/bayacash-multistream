// tests/payoutRetryQueue.test.js
//
// Covers the pure logic added for the payout retry queue (see
// schema_payout_retry_migration.sql, services/payoutRetryQueue.js,
// services/payoutErrors.js):
//
// 1. PermanentPayoutError is correctly identifiable via instanceof, and
//    ordinary Errors are NOT mistaken for it — this is the switch the
//    withdraw routes use to decide "reverse immediately" vs "queue for
//    retry."
// 2. Every provider config/format error that should never be retried
//    (missing API keys, malformed payout handles) actually throws
//    PermanentPayoutError, not a plain Error — a regression here would
//    silently put unrecoverable failures into the retry queue forever.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { PermanentPayoutError } = require('../services/payoutErrors');
const { disburseFunds } = require('../services/payouts');

describe('PermanentPayoutError classification', () => {
  test('is an instanceof Error and PermanentPayoutError', () => {
    const err = new PermanentPayoutError('config missing');
    assert.ok(err instanceof Error);
    assert.ok(err instanceof PermanentPayoutError);
    assert.equal(err.isPermanentPayoutError, true);
  });

  test('a plain Error is NOT mistaken for PermanentPayoutError', () => {
    const err = new Error('ECONNRESET');
    assert.ok(!(err instanceof PermanentPayoutError));
  });
});

describe('disburseFunds() throws PermanentPayoutError for non-retryable config/format problems', () => {
  test('Stripe fallback: invalid payoutHandle (not acct_xxx) is permanent', async () => {
    // Country outside every regional set falls through to Stripe.
    await assert.rejects(
      () => disburseFunds({
        payoutId: 'wd_test1', country: 'FR', currency: 'EUR',
        amount: '10.00', payoutHandle: 'not-a-stripe-account',
      }),
      PermanentPayoutError
    );
  });

  test('Xendit: missing bankCode/accountNumber in payoutHandle is permanent', async () => {
    await assert.rejects(
      () => disburseFunds({
        payoutId: 'wd_test2', country: 'PH', currency: 'PHP',
        amount: '10.00', payoutHandle: '{"accountName":"Jane"}',
      }),
      PermanentPayoutError
    );
  });

  test('Paystack: malformed JSON payoutHandle is permanent', async () => {
    await assert.rejects(
      () => disburseFunds({
        payoutId: 'wd_test3', country: 'NG', currency: 'NGN',
        amount: '10.00', payoutHandle: '{not valid json',
      }),
      PermanentPayoutError
    );
  });
});
