// tests/kycGate.test.js
//
// Covers kycBlockReason() (routes/payouts.js) — the gate that blocks both
// POST /api/payouts/withdraw and POST /api/payouts/crypto-withdraw until a
// creator's identity verification is approved (see schema_kyc_migration.sql).
//
// Pure function, no DB access — same testing convention as
// tests/checkoutValidation.test.js (validateQuoteRequest/validateTipRequest)
// and routes/webhooks.js's exported creditCreatorIfNeeded(). Requiring
// routes/payouts.js at module load time normally also requires services/db.js
// (which opens a real pg Pool at import time), so DATABASE_URL is stubbed
// with a syntactically valid, never-connected-to value before the require —
// same reasoning as tests/payoutRetryQueue.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://user:pass@localhost:5432/nonexistent_test_db';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret';

const { kycBlockReason } = require('../routes/payouts');

function creatorWith(kycStatus, extra = {}) {
  return { username: 'alice', kycStatus, kycReviewerNote: null, ...extra };
}

describe('kycBlockReason() — payout gate', () => {
  test('verified creators are never blocked', () => {
    assert.equal(kycBlockReason(creatorWith('verified')), null);
  });

  test('unverified creators (never submitted) are blocked with a submit-first message', () => {
    const block = kycBlockReason(creatorWith('unverified'));
    assert.ok(block, 'expected a block for an unverified creator');
    assert.equal(block.status, 403);
    assert.equal(block.body.success, false);
    assert.equal(block.body.kycStatus, 'unverified');
    assert.match(block.body.message, /identity verification/i);
    assert.match(block.body.message, /\/api\/payouts\/kyc\/submit/);
  });

  test('pending creators (submitted, awaiting review) are blocked with an under-review message', () => {
    const block = kycBlockReason(creatorWith('pending'));
    assert.ok(block);
    assert.equal(block.status, 403);
    assert.equal(block.body.kycStatus, 'pending');
    assert.match(block.body.message, /under review/i);
  });

  test('rejected creators are blocked and told to resubmit', () => {
    const block = kycBlockReason(creatorWith('rejected'));
    assert.ok(block);
    assert.equal(block.status, 403);
    assert.equal(block.body.kycStatus, 'rejected');
    assert.match(block.body.message, /resubmit/i);
    assert.match(block.body.message, /\/api\/payouts\/kyc\/submit/);
  });

  test('a rejected creator with a reviewer note surfaces that note to explain why', () => {
    const block = kycBlockReason(creatorWith('rejected', { kycReviewerNote: 'ID number did not match name on file.' }));
    assert.ok(block);
    assert.match(block.body.message, /ID number did not match name on file\./);
  });

  test('a rejected creator with no reviewer note still returns a clean message (no "undefined")', () => {
    const block = kycBlockReason(creatorWith('rejected', { kycReviewerNote: null }));
    assert.ok(block);
    assert.doesNotMatch(block.body.message, /undefined/);
  });

  test('an unrecognized/legacy kyc_status value fails closed (blocked), not open', () => {
    // Defensive: if this ever sees a value outside the known enum (e.g. a
    // future migration adds a state this function doesn't know about yet),
    // it must never silently treat that as "verified" and let money out.
    const block = kycBlockReason(creatorWith('some_future_status'));
    assert.ok(block, 'unrecognized status must still block — fail closed, not open');
    assert.equal(block.status, 403);
  });
});
