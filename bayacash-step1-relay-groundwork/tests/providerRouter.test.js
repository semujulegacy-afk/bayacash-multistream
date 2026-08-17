// tests/providerRouter.test.js
//
// Covers services/providerRouter.js — resolveProvider() picks which
// payment-provider module handles a given (country, paymentMethod) pair,
// and getSupportedMethods() advertises what a creator/fan can use for a
// country. Had zero test coverage before this file, despite being the
// single chokepoint every tip and every /api/checkout/config response
// routes through — a bug here either silently misroutes real money to
// the wrong provider, or advertises a method that then throws at
// checkout time.
//
// Pure logic, no DB/network involved — no stubbing needed.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveProvider,
  getSupportedMethods,
  SOUTHEAST_ASIA_COUNTRIES,
  PAWAPAY_COUNTRIES,
  PAYSTACK_COUNTRIES,
} = require('../services/providerRouter');

// ── getSupportedMethods() ───────────────────────────────────────────────────

describe('getSupportedMethods()', () => {
  test('CARD and CRYPTO are always included, for any country including unknown ones', () => {
    for (const country of ['UG', 'US', 'BR', 'ID', 'ZA', 'XX', undefined]) {
      const methods = getSupportedMethods(country);
      assert.ok(methods.includes('CARD'), `expected CARD for ${country}`);
      assert.ok(methods.includes('CRYPTO'), `expected CRYPTO for ${country}`);
    }
  });

  test('a PawaPay country gets MOBILE_MONEY and nothing region-specific beyond that', () => {
    const methods = getSupportedMethods('UG');
    assert.deepEqual(methods.sort(), ['CARD', 'CRYPTO', 'MOBILE_MONEY'].sort());
  });

  test('Nigeria (Paystack-only, not PawaPay) still gets MOBILE_MONEY', () => {
    const methods = getSupportedMethods('NG');
    assert.ok(methods.includes('MOBILE_MONEY'));
  });

  test('South Africa gets MOBILE_MONEY (via Paystack) AND LOCAL_TRANSFER', () => {
    const methods = getSupportedMethods('ZA');
    assert.ok(methods.includes('MOBILE_MONEY'));
    assert.ok(methods.includes('LOCAL_TRANSFER'));
  });

  test('a LATAM country gets PIX', () => {
    const methods = getSupportedMethods('BR');
    assert.ok(methods.includes('PIX'));
    assert.ok(!methods.includes('MOBILE_MONEY'));
  });

  test('a Southeast Asia country gets LOCAL_WALLET', () => {
    const methods = getSupportedMethods('ID');
    assert.ok(methods.includes('LOCAL_WALLET'));
  });

  test('a country in none of the regional sets only gets CARD + CRYPTO', () => {
    const methods = getSupportedMethods('FR');
    assert.deepEqual(methods.sort(), ['CARD', 'CRYPTO'].sort());
  });

  test('every country a Paystack fallback country (NG, ZA) resolves for MOBILE_MONEY is actually advertised', () => {
    // Regression guard for the exact footgun the code comment in
    // resolveProvider() calls out: getSupportedMethods() must not
    // advertise MOBILE_MONEY for a country resolveProvider() can't
    // actually route.
    for (const country of PAYSTACK_COUNTRIES) {
      const methods = getSupportedMethods(country);
      if (methods.includes('MOBILE_MONEY')) {
        assert.doesNotThrow(
          () => resolveProvider({ country, paymentMethod: 'MOBILE_MONEY' }),
          `getSupportedMethods(${country}) advertises MOBILE_MONEY but resolveProvider() throws for it`
        );
      }
    }
  });
});

// ── resolveProvider() — CRYPTO ──────────────────────────────────────────────

describe('resolveProvider() — CRYPTO', () => {
  test('always routes to nowpayments, regardless of country', () => {
    for (const country of ['UG', 'US', 'ZZ', undefined, null]) {
      const { name } = resolveProvider({ country, paymentMethod: 'CRYPTO' });
      assert.equal(name, 'nowpayments');
    }
  });
});

// ── resolveProvider() — CARD ────────────────────────────────────────────────

describe('resolveProvider() — CARD', () => {
  test('Southeast Asia countries route to xendit with CREDIT_CARD subMethod', () => {
    for (const country of SOUTHEAST_ASIA_COUNTRIES) {
      const result = resolveProvider({ country, paymentMethod: 'CARD' });
      assert.equal(result.name, 'xendit');
      assert.equal(result.subMethod, 'CREDIT_CARD');
    }
  });

  test('every other country falls back to stripe', () => {
    for (const country of ['UG', 'NG', 'US', 'BR', 'ZA', 'FR']) {
      const result = resolveProvider({ country, paymentMethod: 'CARD' });
      assert.equal(result.name, 'stripe');
      assert.equal(result.subMethod, undefined);
    }
  });
});

// ── resolveProvider() — MOBILE_MONEY ────────────────────────────────────────

describe('resolveProvider() — MOBILE_MONEY', () => {
  test('every PawaPay country routes to pawapay', () => {
    for (const country of PAWAPAY_COUNTRIES) {
      const { name } = resolveProvider({ country, paymentMethod: 'MOBILE_MONEY' });
      assert.equal(name, 'pawapay');
    }
  });

  test('NG and ZA (Paystack-only) route to paystack', () => {
    for (const country of ['NG', 'ZA']) {
      const { name } = resolveProvider({ country, paymentMethod: 'MOBILE_MONEY' });
      assert.equal(name, 'paystack');
    }
  });

  test('a country with no mobile money support throws a descriptive error', () => {
    assert.throws(
      () => resolveProvider({ country: 'US', paymentMethod: 'MOBILE_MONEY' }),
      /Mobile money not supported for country: US/
    );
  });

  test('PawaPay takes precedence for a country that happens to be in both sets', () => {
    // GH, SN, CI, TG, BJ appear in both PAWAPAY_COUNTRIES and
    // PAYSTACK_COUNTRIES. PawaPay must win — regression guard against
    // the branch order in resolveProvider() being reordered.
    const overlap = [...PAWAPAY_COUNTRIES].filter(c => PAYSTACK_COUNTRIES.has(c));
    assert.ok(overlap.length > 0, 'test assumption: some overlap should exist');
    for (const country of overlap) {
      const { name } = resolveProvider({ country, paymentMethod: 'MOBILE_MONEY' });
      assert.equal(name, 'pawapay', `expected ${country} to route to pawapay, not paystack`);
    }
  });
});

// ── resolveProvider() — LOCAL_TRANSFER ──────────────────────────────────────

describe('resolveProvider() — LOCAL_TRANSFER', () => {
  test('South Africa routes to paystack', () => {
    const { name } = resolveProvider({ country: 'ZA', paymentMethod: 'LOCAL_TRANSFER' });
    assert.equal(name, 'paystack');
  });

  test('any other country throws a descriptive error', () => {
    assert.throws(
      () => resolveProvider({ country: 'NG', paymentMethod: 'LOCAL_TRANSFER' }),
      /Local transfer not supported for country: NG/
    );
  });
});

// ── resolveProvider() — PIX ─────────────────────────────────────────────────

describe('resolveProvider() — PIX', () => {
  test('every LATAM country routes to mercadopago', () => {
    for (const country of ['BR', 'MX', 'CO', 'AR', 'CL', 'PE']) {
      const { name } = resolveProvider({ country, paymentMethod: 'PIX' });
      assert.equal(name, 'mercadopago');
    }
  });

  test('a non-LATAM country throws a descriptive error', () => {
    assert.throws(
      () => resolveProvider({ country: 'UG', paymentMethod: 'PIX' }),
      /PIX not supported for country: UG/
    );
  });
});

// ── resolveProvider() — LOCAL_WALLET ────────────────────────────────────────

describe('resolveProvider() — LOCAL_WALLET', () => {
  test('every Southeast Asia country routes to xendit with no subMethod', () => {
    for (const country of SOUTHEAST_ASIA_COUNTRIES) {
      const result = resolveProvider({ country, paymentMethod: 'LOCAL_WALLET' });
      assert.equal(result.name, 'xendit');
      assert.equal(result.subMethod, undefined);
    }
  });

  test('a non-Southeast-Asia country throws a descriptive error', () => {
    assert.throws(
      () => resolveProvider({ country: 'UG', paymentMethod: 'LOCAL_WALLET' }),
      /Local wallet not supported for country: UG/
    );
  });
});

// ── resolveProvider() — unsupported method ──────────────────────────────────

describe('resolveProvider() — unsupported paymentMethod', () => {
  test('an unrecognized paymentMethod throws a descriptive error naming it', () => {
    assert.throws(
      () => resolveProvider({ country: 'UG', paymentMethod: 'BANK_CHEQUE' }),
      /Unsupported payment method: BANK_CHEQUE/
    );
  });

  test('a missing paymentMethod throws rather than silently picking a default provider', () => {
    assert.throws(() => resolveProvider({ country: 'UG', paymentMethod: undefined }));
  });
});

// ── module shape ─────────────────────────────────────────────────────────────

describe('exported region sets', () => {
  test('are actual Sets, not arrays, so callers can use .has() directly', () => {
    assert.ok(PAWAPAY_COUNTRIES instanceof Set);
    assert.ok(PAYSTACK_COUNTRIES instanceof Set);
    assert.ok(SOUTHEAST_ASIA_COUNTRIES instanceof Set);
  });
});
