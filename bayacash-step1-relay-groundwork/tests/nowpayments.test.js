// tests/nowpayments.test.js
//
// Run with: node --test tests/nowpayments.test.js
//
// Regression test for a real bug found in review: normalizeStatus() used to
// map NOWPayments' 'confirmed' status to 'success', which would let the
// webhook handler credit a creator's balance and lock in actually_paid
// before the funds had actually reached BayaCash's account.
//
// Per NOWPayments' own status glossary
// (https://nowpayments.zendesk.com/hc/en-us/articles/18395434917149):
//   "Confirming/confirmed - a deposit is gaining confirmations on
//    blockchain." — this happens BEFORE "sending" (funds forwarded to us)
//    and before "finished" (funds actually received).
// Per NOWPayments' own integration checklist: "Do not recommend granting
// goods and services with any status other than finished..."

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { normalizeStatus } = require('../services/providers/nowpayments');

describe('nowpayments.normalizeStatus', () => {
  test('finished → success (the only status that should credit)', () => {
    assert.equal(normalizeStatus('finished'), 'success');
  });

  test('confirmed → pending, NOT success (funds not yet in our account)', () => {
    assert.equal(normalizeStatus('confirmed'), 'pending');
  });

  test('confirming → pending', () => {
    assert.equal(normalizeStatus('confirming'), 'pending');
  });

  test('sending → pending (still being forwarded to us)', () => {
    assert.equal(normalizeStatus('sending'), 'pending');
  });

  test('waiting → pending', () => {
    assert.equal(normalizeStatus('waiting'), 'pending');
  });

  test('partially_paid → pending (not auto-credited without a product decision)', () => {
    assert.equal(normalizeStatus('partially_paid'), 'pending');
  });

  test('failed → failed', () => {
    assert.equal(normalizeStatus('failed'), 'failed');
  });

  test('refunded → failed', () => {
    assert.equal(normalizeStatus('refunded'), 'failed');
  });

  test('expired → failed', () => {
    assert.equal(normalizeStatus('expired'), 'failed');
  });

  test('unknown/garbage status → pending (fail safe, never silently credits)', () => {
    assert.equal(normalizeStatus('some_future_status_we_dont_know_about'), 'pending');
  });

  test('case-insensitive', () => {
    assert.equal(normalizeStatus('FINISHED'), 'success');
    assert.equal(normalizeStatus('Confirmed'), 'pending');
  });
});
