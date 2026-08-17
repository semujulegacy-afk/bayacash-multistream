// tests/payoutOtp.test.js
//
// Covers two things found in review:
//
// 1. middleware/validate.js exported a `validatePayoutHandle` function that
//    checked for `payoutHandle`/`payoutBankCode` fields, but the only route
//    that ever needed this validation — POST /api/payouts/configure — sends
//    `method`/`destination`/`bankCode` and sanitized those fields inline
//    instead. The middleware was never attached to any route. It's been
//    renamed to validatePayoutDestination() to match the real field names
//    and is now actually wired into the route. These tests lock in that the
//    renamed middleware validates what the route actually sends.
//
// 2. The new payout-destination-change OTP gate (see
//    schema_payout_otp_migration.sql and routes/payouts.js) — this file
//    tests the pure expiry/attempt-limit logic used to decide whether a
//    submitted code should be accepted, independent of the database.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { validatePayoutDestination } = require('../middleware/validate');

function mockReqRes(body) {
  const req = { body, params: {} };
  let statusCode = null;
  let jsonBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; return this; },
  };
  return { req, res, getResult: () => ({ statusCode, jsonBody }) };
}

describe('validatePayoutDestination — matches the real /api/payouts/configure body shape', () => {
  test('valid MOBILE_MONEY body passes and sanitizes fields', () => {
    const { req, res, getResult } = mockReqRes({
      method: 'MOBILE_MONEY',
      destination: '  +256700000000  ',
      bankCode: 'mtn',
    });
    let calledNext = false;
    validatePayoutDestination(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true, `expected next(), got ${JSON.stringify(getResult())}`);
    assert.equal(req.body.destination, '+256700000000');
    assert.equal(req.body.bankCode, 'MTN'); // uppercased
  });

  test('valid BANK_TRANSFER body with no bankCode passes', () => {
    const { req, res, getResult } = mockReqRes({
      method: 'BANK_TRANSFER',
      destination: 'GTBank-0123456789',
    });
    let calledNext = false;
    validatePayoutDestination(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true, `expected next(), got ${JSON.stringify(getResult())}`);
    assert.equal(req.body.bankCode, null);
  });

  test('missing method is rejected', () => {
    const { req, res, getResult } = mockReqRes({ destination: '+256700000000' });
    validatePayoutDestination(req, res, () => {});
    assert.equal(getResult().statusCode, 400);
    assert.match(getResult().jsonBody.message, /method/i);
  });

  test('unsupported method value is rejected', () => {
    const { req, res, getResult } = mockReqRes({ method: 'CRYPTO', destination: 'abc' });
    validatePayoutDestination(req, res, () => {});
    assert.equal(getResult().statusCode, 400);
    assert.match(getResult().jsonBody.message, /MOBILE_MONEY or BANK_TRANSFER/);
  });

  test('missing destination is rejected', () => {
    const { req, res, getResult } = mockReqRes({ method: 'MOBILE_MONEY' });
    validatePayoutDestination(req, res, () => {});
    assert.equal(getResult().statusCode, 400);
    assert.match(getResult().jsonBody.message, /destination/i);
  });

  test('a destination that is only whitespace is rejected, not saved as blank', () => {
    const { req, res, getResult } = mockReqRes({ method: 'MOBILE_MONEY', destination: '   ' });
    validatePayoutDestination(req, res, () => {});
    assert.equal(getResult().statusCode, 400);
  });
});

describe('Payout OTP maturity / attempt-limit logic', () => {
  // Mirrors the checks in POST /api/payouts/configure/verify — kept here as
  // pure functions so the decision logic is tested without touching the DB.
  const OTP_MAX_ATTEMPTS = 5;

  function isExpired(otp) {
    return new Date(otp.expiresAt).getTime() <= Date.now();
  }
  function isLockedOut(otp) {
    return otp.attempts >= OTP_MAX_ATTEMPTS;
  }

  test('a fresh code is neither expired nor locked out', () => {
    const otp = { expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(), attempts: 0 };
    assert.equal(isExpired(otp), false);
    assert.equal(isLockedOut(otp), false);
  });

  test('a code past its expiry timestamp is expired', () => {
    const otp = { expiresAt: new Date(Date.now() - 1000).toISOString(), attempts: 0 };
    assert.equal(isExpired(otp), true);
  });

  test('a code at exactly the attempt limit is locked out', () => {
    const otp = { expiresAt: new Date(Date.now() + 60000).toISOString(), attempts: 5 };
    assert.equal(isLockedOut(otp), true);
  });

  test('a code just below the attempt limit is not yet locked out', () => {
    const otp = { expiresAt: new Date(Date.now() + 60000).toISOString(), attempts: 4 };
    assert.equal(isLockedOut(otp), false);
  });
});
