// tests/feeEngine.test.js
//
// Run with: node --test tests/feeEngine.test.js
//
// Tests call the REAL feeEngine.js functions — not reimplementations.
// Previously, the tests duplicated the fee formula in plain floats, which
// meant a precision bug in the real Decimal.js implementation could pass
// the tests undetected. These tests import and exercise the live module.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// Load the real feeEngine — tests break if the module has a bug
const {
  quoteInbound,
  quoteOutbound,
  applyIdVerificationFee,
  reconcileFee,
  isValidAmount,
} = require('../services/feeEngine');

// ── quoteInbound ──────────────────────────────────────────────────────────────

describe('quoteInbound — Stripe (global cards)', () => {
  test('after Stripe fee deduction, tipAmount lands correctly', () => {
    const q = quoteInbound('1000', 'stripe', 'USD');
    // Fan pays totalCharge; after 2.9% deduction, ~1000 remains
    const afterFee = parseFloat(q.totalCharge) * (1 - 0.029);
    assert.ok(Math.abs(afterFee - 1000) < 1, `afterFee=${afterFee} too far from 1000`);
  });

  test('platformFee = 12% of tipAmount', () => {
    const q = quoteInbound('1000', 'stripe', 'USD');
    assert.equal(q.platformFee, '120.00');
  });

  test('creatorReceives = 88% of tipAmount', () => {
    const q = quoteInbound('1000', 'stripe', 'USD');
    assert.equal(q.creatorReceives, '880.00');
  });

  test('tipAmount + networkFee = totalCharge', () => {
    const q = quoteInbound('5000', 'stripe', 'USD');
    const sum = (parseFloat(q.tipAmount) + parseFloat(q.networkFee)).toFixed(2);
    assert.equal(sum, q.totalCharge);
  });

  test('Decimal precision — no float bleed on awkward amounts', () => {
    const q = quoteInbound('333.33', 'stripe', 'USD');
    // platformFee must be exactly 12% — float math gives 39.9996 which rounds wrong
    assert.equal(q.platformFee, '40.00');
    assert.equal(q.creatorReceives, '293.33');
  });
});

describe('quoteInbound — Paystack NGN (1.5% + NGN 100 flat, cap 2000)', () => {
  test('small amount: flat fee + percentage both apply', () => {
    const q = quoteInbound('10000', 'paystack', 'NGN');
    assert.ok(parseFloat(q.networkFee) > 0);
    assert.ok(parseFloat(q.totalCharge) > 10000);
  });

  test('large amount: fee is capped at provider cap', () => {
    const q = quoteInbound('500000', 'paystack', 'NGN');
    // Paystack NGN fee cap is 2000
    assert.equal(parseFloat(q.networkFee), 2000);
    assert.equal(q.totalCharge, '502000.00');
  });

  test('creatorReceives still 88% of tipAmount regardless of network fee', () => {
    const q = quoteInbound('500000', 'paystack', 'NGN');
    assert.equal(q.creatorReceives, '440000.00');
  });
});

describe('quoteInbound — Mercado Pago Pix (0.99%, no flat)', () => {
  test('very small fee on Pix — fan pays barely more', () => {
    const q = quoteInbound('100', 'mercadopago', 'BRL');
    assert.ok(parseFloat(q.networkFee) < 2);
    assert.ok(parseFloat(q.totalCharge) > 100);
  });

  test('tipAmount + networkFee = totalCharge', () => {
    const q = quoteInbound('1000', 'mercadopago', 'BRL');
    const sum = (parseFloat(q.tipAmount) + parseFloat(q.networkFee)).toFixed(2);
    assert.equal(sum, q.totalCharge);
  });
});

describe('quoteInbound — PawaPay Africa (3.6%)', () => {
  test('fan pays ~3.6% more', () => {
    const q = quoteInbound('1000', 'pawapay', 'UGX');
    assert.ok(parseFloat(q.networkFee) > 30); // ~3.6% of 1000
    assert.ok(parseFloat(q.networkFee) < 50);
  });
});

describe('quoteInbound — unknown provider throws', () => {
  test('throws on unrecognized provider key', () => {
    assert.throws(
      () => quoteInbound('1000', 'unknown_provider_xyz', 'USD'),
      /Unknown.*provider/i
    );
  });
});

// ── quoteOutbound ─────────────────────────────────────────────────────────────

describe('quoteOutbound — Paystack NGN transfer (0.5%, max 2000)', () => {
  test('small withdrawal: 0.5% fee', () => {
    const q = quoteOutbound('10000', 'paystack', 'NGN');
    assert.equal(q.providerFee, '50.00');
    assert.equal(q.creatorReceives, '9950.00');
  });

  test('large withdrawal: capped at 2000', () => {
    const q = quoteOutbound('1000000', 'paystack', 'NGN');
    assert.equal(q.providerFee, '2000.00');
    assert.equal(q.creatorReceives, '998000.00');
  });

  test('withdrawAmount = providerFee + creatorReceives', () => {
    const q = quoteOutbound('50000', 'paystack', 'NGN');
    const sum = (parseFloat(q.providerFee) + parseFloat(q.creatorReceives)).toFixed(2);
    assert.equal(sum, q.withdrawAmount);
  });
});

describe('quoteOutbound — Mercado Pago Pix (free)', () => {
  test('zero fee — creator receives full amount', () => {
    const q = quoteOutbound('500', 'mercadopago', 'BRL');
    assert.equal(q.providerFee, '0.00');
    assert.equal(q.creatorReceives, '500.00');
  });
});

describe('quoteOutbound — PawaPay Africa (~1%)', () => {
  test('1% payout fee deducted', () => {
    const q = quoteOutbound('100000', 'pawapay', 'UGX');
    assert.equal(q.providerFee, '1000.00');
    assert.equal(q.creatorReceives, '99000.00');
  });
});

// ── applyIdVerificationFee ───────────────────────────────────────────────────

describe('applyIdVerificationFee — first-withdrawal one-time fee', () => {
  test('creator not yet charged: fee is deducted from creatorReceives', () => {
    const quote = quoteOutbound('10000', 'pawapay', 'UGX'); // providerFee 100, creatorReceives 9900
    const result = applyIdVerificationFee(quote, false);
    assert.equal(result.idVerificationFee, '2.00');
    assert.equal(result.creatorReceives, '9898.00');
    // withdrawAmount and providerFee are untouched — only creatorReceives shrinks
    assert.equal(result.withdrawAmount, quote.withdrawAmount);
    assert.equal(result.providerFee, quote.providerFee);
  });

  test('creator already charged: quote is unchanged aside from idVerificationFee=0.00', () => {
    const quote = quoteOutbound('10000', 'pawapay', 'UGX');
    const result = applyIdVerificationFee(quote, true);
    assert.equal(result.idVerificationFee, '0.00');
    assert.equal(result.creatorReceives, quote.creatorReceives);
    assert.equal(result.feeDescription, quote.feeDescription);
  });

  test('withdrawal too small to cover the fee throws instead of going negative', () => {
    const quote = quoteOutbound('1', 'mercadopago', 'BRL'); // free provider, creatorReceives 1.00
    assert.throws(() => applyIdVerificationFee(quote, false), /too small to cover/);
  });

  test('feeDescription notes the one-time charge only when applied', () => {
    const quote = quoteOutbound('10000', 'pawapay', 'UGX');
    const applied = applyIdVerificationFee(quote, false);
    assert.match(applied.feeDescription, /identity verification fee/);
    const skipped = applyIdVerificationFee(quote, true);
    assert.doesNotMatch(skipped.feeDescription, /identity verification fee/);
  });
});



describe('reconcileFee — actual vs quoted network fee', () => {
  test('no variance — exact match', () => {
    const r = reconcileFee('150.00', '150.00');
    assert.equal(r.variance, '0.00');
    assert.equal(r.overcharged, false);
  });

  test('detects overcharge (provider took more than quoted)', () => {
    const r = reconcileFee('150.00', '160.00');
    assert.equal(r.variance, '10.00');
    assert.equal(r.overcharged, true);
  });

  test('detects undercharge (provider took less than quoted)', () => {
    const r = reconcileFee('150.00', '140.00');
    assert.equal(r.variance, '-10.00');
    assert.equal(r.overcharged, false);
  });

  test('Decimal precision — no float bleed on reconciliation', () => {
    const r = reconcileFee('0.10', '0.20');
    // float: 0.2 - 0.1 = 0.10000000000000001 — Decimal gives exact 0.10
    assert.equal(r.variance, '0.10');
  });
});

// ── isValidAmount ─────────────────────────────────────────────────────────────

describe('isValidAmount', () => {
  test('accepts positive integers', () => {
    assert.equal(isValidAmount(100), true);
    assert.equal(isValidAmount('500'), true);
  });

  test('accepts positive decimals', () => {
    assert.equal(isValidAmount('50.50'), true);
    assert.equal(isValidAmount(0.01), true);
  });

  test('rejects zero', () => {
    assert.equal(isValidAmount(0), false);
    assert.equal(isValidAmount('0'), false);
    assert.equal(isValidAmount('0.00'), false);
  });

  test('rejects negative numbers', () => {
    assert.equal(isValidAmount(-5), false);
    assert.equal(isValidAmount('-100'), false);
  });

  test('rejects non-numeric input', () => {
    assert.equal(isValidAmount('abc'), false);
    assert.equal(isValidAmount(null), false);
    assert.equal(isValidAmount(undefined), false);
    assert.equal(isValidAmount({}), false);
  });

  test('rejects Infinity and NaN', () => {
    assert.equal(isValidAmount(Infinity), false);
    assert.equal(isValidAmount(NaN), false);
  });

  test('rejects absurdly large amounts (upper bound guard)', () => {
    // Regression test: previously had no upper bound at all, so a typo'd
    // or malicious amount would pass validation and only fail deep inside
    // a provider SDK call or as a Postgres NUMERIC(18,2) overflow 500.
    assert.equal(isValidAmount('999999999999999999'), false);
    assert.equal(isValidAmount('99999999999'), false);
  });

  test('accepts amounts at/under the default cap', () => {
    assert.equal(isValidAmount('1000000'), true);
    assert.equal(isValidAmount('999999.99'), true);
  });
});
