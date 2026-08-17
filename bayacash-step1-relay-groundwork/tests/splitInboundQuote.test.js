// tests/splitInboundQuote.test.js
//
// Run with: node --test tests/splitInboundQuote.test.js
//
// Tests the REAL feeEngine.js splitInboundQuote() — the core money-math
// for co-stream split tips (schema_costream_split_tip_migration.sql).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Decimal = require('decimal.js');

const { quoteInbound, splitInboundQuote } = require('../services/feeEngine');

describe('splitInboundQuote — basic 50/50 split', () => {
  test('fan-facing totals are unchanged from quoteInbound', () => {
    const base = quoteInbound('1000', 'stripe', 'USD');
    const split = splitInboundQuote('1000', 'stripe', 'USD', 50);
    assert.equal(split.totalCharge, base.totalCharge);
    assert.equal(split.networkFee, base.networkFee);
    assert.equal(split.tipAmount, base.tipAmount);
  });

  test('an even amount splits into two equal, exact halves', () => {
    const q = splitInboundQuote('1000', 'stripe', 'USD', 50);
    assert.equal(q.tipAmountA, '500.00');
    assert.equal(q.tipAmountB, '500.00');
    assert.equal(q.creatorAReceives, '440.00'); // 500 * 0.88
    assert.equal(q.creatorBReceives, '440.00');
  });

  test('each row is internally consistent: tipAmountX = platformFeeX + creatorXReceives', () => {
    const q = splitInboundQuote('1000', 'stripe', 'USD', 50);
    const sumA = new Decimal(q.platformFeeA).plus(q.creatorAReceives);
    const sumB = new Decimal(q.platformFeeB).plus(q.creatorBReceives);
    assert.equal(sumA.toFixed(2), q.tipAmountA);
    assert.equal(sumB.toFixed(2), q.tipAmountB);
  });
});

describe('splitInboundQuote — uneven splits and rounding', () => {
  test('tipAmountA + tipAmountB always sums exactly back to the original tipAmount', () => {
    // $10.01 doesn't divide evenly by any percentage below — this is
    // exactly the case the remainder-to-A rule exists for.
    for (const pct of [5, 12.5, 33, 50, 67, 91, 95]) {
      const q = splitInboundQuote('10.01', 'stripe', 'USD', pct);
      const sum = new Decimal(q.tipAmountA).plus(q.tipAmountB);
      assert.equal(sum.toFixed(2), q.tipAmount, `pct=${pct}`);
    }
  });

  test('90/10 split gives creator A the larger share', () => {
    const q = splitInboundQuote('1000', 'stripe', 'USD', 90);
    assert.equal(q.tipAmountA, '900.00');
    assert.equal(q.tipAmountB, '100.00');
  });

  test('an extreme 95/5 split on a tiny tip never goes negative', () => {
    const q = splitInboundQuote('0.10', 'stripe', 'USD', 95);
    assert.ok(new Decimal(q.tipAmountB).gte(0), `tipAmountB=${q.tipAmountB} should be >= 0`);
    assert.ok(new Decimal(q.creatorBReceives).gte(0), `creatorBReceives=${q.creatorBReceives} should be >= 0`);
  });
});

describe('splitInboundQuote — validation', () => {
  test('rejects splitPercent <= 0', () => {
    assert.throws(() => splitInboundQuote('100', 'stripe', 'USD', 0), /between 0 and 100/);
    assert.throws(() => splitInboundQuote('100', 'stripe', 'USD', -5), /between 0 and 100/);
  });

  test('rejects splitPercent >= 100', () => {
    assert.throws(() => splitInboundQuote('100', 'stripe', 'USD', 100), /between 0 and 100/);
    assert.throws(() => splitInboundQuote('100', 'stripe', 'USD', 150), /between 0 and 100/);
  });

  test('rejects non-numeric splitPercent', () => {
    assert.throws(() => splitInboundQuote('100', 'stripe', 'USD', 'half'));
  });

  test('propagates an unknown provider error, same as quoteInbound', () => {
    assert.throws(() => splitInboundQuote('100', 'not-a-real-provider', 'USD', 50), /Unknown inbound provider/);
  });
});
