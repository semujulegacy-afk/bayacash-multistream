// tests/referrals.test.js
//
// Tests the pure-logic pieces of services/referrals.js: referral code
// generation. Signup capture and reward granting need a real Postgres
// connection (db.ensureReferralCode / getPendingUnrewardedReferrals) and
// aren't exercised here — same known limitation as the rest of this suite.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { generateReferralCode, REFERRAL_REWARD_AMOUNT } = require('../services/referrals');

describe('generateReferralCode', () => {
  test('produces an 8-character code', () => {
    const code = generateReferralCode();
    assert.equal(code.length, 8);
  });

  test('never includes ambiguous characters (0/O, 1/I)', () => {
    for (let i = 0; i < 200; i++) {
      const code = generateReferralCode();
      assert.doesNotMatch(code, /[01OI]/, `code "${code}" contains an ambiguous character`);
    }
  });

  test('only uses uppercase letters and digits', () => {
    const code = generateReferralCode();
    assert.match(code, /^[A-Z0-9]{8}$/);
  });

  test('generates different codes across calls (not a fixed constant)', () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateReferralCode()));
    assert.ok(codes.size > 1, 'expected variation across generated codes');
  });
});

describe('REFERRAL_REWARD_AMOUNT', () => {
  test('is a positive numeric string', () => {
    const amount = Number(REFERRAL_REWARD_AMOUNT);
    assert.ok(amount > 0, `expected a positive reward amount, got ${REFERRAL_REWARD_AMOUNT}`);
  });
});
