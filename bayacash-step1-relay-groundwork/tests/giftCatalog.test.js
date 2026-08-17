// tests/giftCatalog.test.js
//
// Run with: node --test tests/giftCatalog.test.js
//
// Covers services/giftCatalog.js — now async, since it converts its
// canonical UGX price into the requested currency via services/fx.js
// (real exchange rates) rather than a flat nominal formula.
//
// These tests run with no network access to the live FX API (sandboxed
// test environment, and CI likely has no EXCHANGE_RATE_API_KEY either),
// so every non-UGX conversion below exercises fx.js's error path and
// falls back to legacyNominalPrice() in giftCatalog.js — the same
// flat-nominal formula as before this refactor. That's intentional and
// exactly what should happen in a live FX outage too: checkout keeps
// working with a reasonable (if less accurate) price instead of failing
// tips outright. If a real EXCHANGE_RATE_API_KEY / working FX endpoint
// is present when these run, the non-UGX assertions below would need
// updating to real converted values instead of the fallback ones.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const giftCatalog = require('../services/giftCatalog');

describe('giftCatalog.getGiftPrice', () => {
  test('canonical currency (UGX) — floor gift is 500 UGX, no FX involved', async () => {
    assert.equal(await giftCatalog.getGiftPrice('gift-1', 'UGX'), '500.00');   // multiplier 1 * 500
    assert.equal(await giftCatalog.getGiftPrice('gift-3', 'UGX'), '5000.00');  // multiplier 10 * 500
    assert.equal(await giftCatalog.getGiftPrice('gift-10', 'UGX'), '11000000.00'); // multiplier 22000 * 500
  });

  test('non-UGX currency falls back to the legacy nominal formula when FX is unavailable (no network in this test env)', async () => {
    // BRL is in LOW_UNIT_CURRENCIES, so the fallback halves it (÷10 baseUnit)
    assert.equal(await giftCatalog.getGiftPrice('gift-1', 'BRL'), '50.00');   // round(1*0.1*500)
    assert.equal(await giftCatalog.getGiftPrice('gift-3', 'BRL'), '500.00');  // round(10*0.1*500)
    assert.equal(await giftCatalog.getGiftPrice('gift-6', 'BRL'), '25000.00'); // round(500*0.1*500)
    assert.equal(await giftCatalog.getGiftPrice('gift-10', 'BRL'), '1100000.00'); // round(22000*0.1*500)
  });

  test('every low-unit currency in the fallback list scales identically', async () => {
    const lowUnitCurrencies = ['BRL','MXN','CLP','COP','PEN','PHP','GHS','KES','ZAR','EGP','SGD'];
    for (const currency of lowUnitCurrencies) {
      assert.equal(await giftCatalog.getGiftPrice('gift-5', currency), '5000.00', `mismatch for ${currency}`); // round(100*0.1*500)
    }
  });

  test('currency not in the fallback low-unit list uses the full nominal multiplier (e.g. NGN, IDR)', async () => {
    assert.equal(await giftCatalog.getGiftPrice('gift-5', 'NGN'), '50000.00');
    assert.equal(await giftCatalog.getGiftPrice('gift-5', 'IDR'), '50000.00');
  });

  test('unknown giftId returns null, never a fabricated price', async () => {
    assert.equal(await giftCatalog.getGiftPrice('gift-does-not-exist', 'UGX'), null);
    assert.equal(await giftCatalog.getGiftPrice('', 'UGX'), null);
    assert.equal(await giftCatalog.getGiftPrice(undefined, 'UGX'), null);
  });

  test('currency matching is case-insensitive (lowercase input still scales correctly)', async () => {
    assert.equal(await giftCatalog.getGiftPrice('gift-5', 'brl'), '5000.00');
  });

  test('every real gift has a floor price of at least 1 unit, never 0', async () => {
    // Regression guard for the Math.max(1, ...) floor — a badly-scaled
    // low multiplier in a low-unit currency should never round down to 0
    // and let a "gift" be sent for free.
    for (const currency of ['UGX', 'BRL']) {
      const gifts = await giftCatalog.listGifts(currency);
      for (const gift of gifts) {
        assert.ok(Number(gift.price) >= 1, `${gift.id} priced at ${gift.price} in ${currency} — must be >= 1`);
      }
    }
  });
});

describe('giftCatalog.getGiftDefinition', () => {
  test('returns full metadata for a known gift', () => {
    const gift = giftCatalog.getGiftDefinition('gift-10');
    assert.equal(gift.name, 'I Am Eternal');
    assert.equal(gift.animal, 'Phoenix');
    assert.equal(gift.multiplier, 22000);
  });

  test('returns null for an unknown gift — never throws', () => {
    assert.equal(giftCatalog.getGiftDefinition('gift-999'), null);
  });
});

describe('giftCatalog.listGifts', () => {
  test('returns all 10 gifts, each with a computed price for the given currency', async () => {
    const gifts = await giftCatalog.listGifts('UGX');
    assert.equal(gifts.length, 10);
    for (const gift of gifts) {
      assert.ok(gift.id && gift.name && gift.animal && gift.price);
    }
  });

  test('same gift, different currencies, produces different prices where scaling applies', async () => {
    const ugxGifts = await giftCatalog.listGifts('UGX');
    const brlGifts = await giftCatalog.listGifts('BRL');
    const ugxPhoenix = ugxGifts.find(g => g.id === 'gift-10');
    const brlPhoenix = brlGifts.find(g => g.id === 'gift-10');
    assert.notEqual(ugxPhoenix.price, brlPhoenix.price);
  });
});
