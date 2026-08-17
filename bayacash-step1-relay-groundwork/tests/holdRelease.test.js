// tests/holdRelease.test.js
//
// Run with: node --test tests/holdRelease.test.js
// Fully self-contained — no dependencies needed.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// ── Hold-release maturity filter ──────────────────────────────────────────────

describe('Hold maturity filter logic', () => {
  function isMatured(tx) {
    return (
      tx.type === 'tip' &&
      tx.held === true &&
      !tx.holdReleased &&
      tx.holdReleaseAt &&
      new Date(tx.holdReleaseAt).getTime() <= Date.now()
    );
  }

  test('past hold date → matured', () => {
    const tx = {
      type: 'tip', held: true, holdReleased: false,
      holdReleaseAt: new Date(Date.now() - 1000).toISOString(),
    };
    assert.equal(isMatured(tx), true);
  });

  test('future hold date → not matured', () => {
    const tx = {
      type: 'tip', held: true, holdReleased: false,
      holdReleaseAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    };
    assert.ok(!isMatured(tx));
  });

  test('already released → not matured', () => {
    const tx = {
      type: 'tip', held: true, holdReleased: true,
      holdReleaseAt: new Date(Date.now() - 1000).toISOString(),
    };
    assert.ok(!isMatured(tx));
  });

  test('withdrawal type → not matured', () => {
    const tx = {
      type: 'withdrawal', held: true, holdReleased: false,
      holdReleaseAt: new Date(Date.now() - 1000).toISOString(),
    };
    assert.ok(!isMatured(tx));
  });

  test('missing holdReleaseAt → not matured', () => {
    const tx = { type: 'tip', held: true, holdReleased: false, holdReleaseAt: null };
    assert.ok(!isMatured(tx));
  });
});

// ── Hold release amount capping (pure float arithmetic) ───────────────────────

describe('Hold release amount capping', () => {
  function computeReleaseAmount(claimedAmount, currentHeldBalance) {
    const claimed = parseFloat(claimedAmount);
    const held = parseFloat(currentHeldBalance);
    const safeHeld = held < 0 ? 0 : held;
    return Math.min(claimed, safeHeld);
  }

  test('full release when heldBalance >= claimed', () => {
    assert.equal(computeReleaseAmount('500.00', '500.00'), 500);
  });

  test('partial release when heldBalance < claimed (dispute clawed back some)', () => {
    assert.equal(computeReleaseAmount('500.00', '200.00'), 200);
  });

  test('zero release when heldBalance is 0 (fully clawed back)', () => {
    assert.equal(computeReleaseAmount('500.00', '0.00'), 0);
  });

  test('zero release when heldBalance is negative (dispute overdrew)', () => {
    assert.equal(computeReleaseAmount('500.00', '-100.00'), 0);
  });
});

// ── Idempotency guard ─────────────────────────────────────────────────────────

describe('Idempotency guard', () => {
  function handleWithIdempotency(key, existingTx) {
    if (key && existingTx) {
      return { duplicate: true, transactionId: existingTx.transactionId, status: existingTx.status };
    }
    return { duplicate: false };
  }

  test('returns existing transaction on duplicate key', () => {
    const result = handleWithIdempotency('key-abc', { transactionId: 'tx_123', status: 'success' });
    assert.equal(result.duplicate, true);
    assert.equal(result.transactionId, 'tx_123');
  });

  test('proceeds normally when key is new', () => {
    assert.equal(handleWithIdempotency('key-new', null).duplicate, false);
  });

  test('proceeds normally when no key sent', () => {
    assert.equal(handleWithIdempotency(null, null).duplicate, false);
  });

  test('null key + existing tx is not treated as duplicate', () => {
    assert.equal(handleWithIdempotency(null, { transactionId: 'tx_old' }).duplicate, false);
  });
});

