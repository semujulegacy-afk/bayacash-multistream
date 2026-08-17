// services/giftCatalog.js
//
// Server-side gift catalog — the ONLY authoritative source for gift
// pricing. Previously this catalog existed in two places, both
// client-side, and both able to diverge from each other:
//   public/checkout.html          → GIFT_CATALOG (multiplier-based pricing)
//   public/gifts-app/src/lib/gifts.ts → gifts[] (a "coins" preview list,
//     hands off to checkout.html to actually charge)
//
// checkout.html computed the real charge amount ENTIRELY client-side —
// price = Math.round(gift.multiplier * baseUnit) — and sent that number
// straight to POST /api/checkout/process-tip with no server-side check.
// Anyone could edit the `data-price` attribute (or just call the API
// directly) and pay less than a gift's real price while still triggering
// its full animation/alert. This file is the fix: routes/checkout.js now
// computes the price itself from here whenever a giftId is present,
// ignoring whatever `amount` the client sent.
//
// PRICING MODEL: every gift has one canonical price, defined in UGX
// (gift-1/Dove = 500 UGX, the platform floor). To price a gift in any
// other currency, we convert that canonical UGX price using real,
// live exchange rates (services/fx.js) — so a fan tipping in NGN, GHS,
// or USD pays what that gift is actually worth in real terms, not just
// the same nominal number relabeled into a different currency.
//
// If a live FX rate can't be fetched (API down, unsupported currency),
// we fall back to the old flat-nominal formula so checkout never hard-
// fails — see legacyNominalPrice() below — but this should be rare and
// is logged when it happens.

'use strict';

const fx = require('./fx');

const CANONICAL_CURRENCY = 'UGX';

// Multiplier = the gift's price relative to gift-1 (the floor). Actual
// canonical price = multiplier * BASE_UNIT_VALUE, in UGX.
const GIFT_CATALOG = [
  { id: 'gift-1',  name: 'I Got You',         animal: 'Dove',         emoji: '🕊️', hex: '#00e5ff', image: '/gifts/gift-1.png',  multiplier: 1     },
  { id: 'gift-2',  name: "I'm Rising",        animal: 'Fox',          emoji: '🦊', hex: '#ff6600', image: '/gifts/gift-2.png',  multiplier: 5     },
  { id: 'gift-3',  name: 'I Strike',          animal: 'Tiger',        emoji: '🐯', hex: '#cc00ff', image: '/gifts/gift-3.png',  multiplier: 10    },
  { id: 'gift-4',  name: 'I Hold You High',   animal: 'Eagle',        emoji: '🦅', hex: '#0088ff', image: '/gifts/gift-4.png',  multiplier: 50    },
  { id: 'gift-5',  name: 'I Stand Above All', animal: 'Wolf',         emoji: '🐺', hex: '#ffd700', image: '/gifts/gift-5.png',  multiplier: 100   },
  { id: 'gift-6',  name: 'I Am A Legend',     animal: 'Lion',         emoji: '🦁', hex: '#ff00cc', image: '/gifts/gift-6.png',  multiplier: 500   },
  { id: 'gift-7',  name: 'I Own The Room',    animal: 'Panther',      emoji: '🐆', hex: '#ff8800', image: '/gifts/gift-7.png',  multiplier: 1000  },
  { id: 'gift-8',  name: 'I Rule The World',  animal: 'Dragon',       emoji: '🐉', hex: '#00ff88', image: '/gifts/gift-8.png',  multiplier: 2500  },
  { id: 'gift-9',  name: 'I Am Untouchable',  animal: 'Snow Leopard', emoji: '❄️', hex: '#88ddff', image: '/gifts/gift-9.png',  multiplier: 5000  },
  { id: 'gift-10', name: 'I Am Eternal',      animal: 'Phoenix',      emoji: '🔥', hex: '#dd44ff', image: '/gifts/gift-10.png', multiplier: 22000 },
];

// What "multiplier: 1" (gift-1, the floor) is worth, in UGX. Every other
// tier is a multiple of this, so raising this one constant moves the
// whole ladder together (gift-10 / gift-1 stays exactly 22000x).
const BASE_UNIT_VALUE = 500;

// Retained ONLY as the fallback formula's currency list — used when a
// live FX rate isn't available for a currency, so checkout can still
// show *some* reasonable price rather than failing outright. Not used
// when FX conversion succeeds (the normal case).
const LOW_UNIT_CURRENCIES = new Set([
  'BRL', 'MXN', 'CLP', 'COP', 'PEN', 'PHP', 'GHS', 'KES', 'ZAR', 'EGP', 'SGD',
]);

const GIFTS_BY_ID = new Map(GIFT_CATALOG.map(g => [g.id, g]));

/**
 * Returns the raw gift definition (name/animal/emoji/hex/image/multiplier)
 * for a gift ID, or null if unknown.
 */
function getGiftDefinition(giftId) {
  return GIFTS_BY_ID.get(giftId) || null;
}

/**
 * The gift's canonical price in UGX, before any currency conversion.
 * @returns {number|null}
 */
function canonicalPriceUgx(giftId) {
  const gift = getGiftDefinition(giftId);
  if (!gift) return null;
  return Math.max(1, Math.round(gift.multiplier * BASE_UNIT_VALUE));
}

/**
 * Old flat-nominal formula (same number in every "standard" currency,
 * halved for LOW_UNIT_CURRENCIES) — used ONLY as a fallback when a live
 * FX rate isn't available, so checkout degrades gracefully instead of
 * failing. Logged whenever it's actually used so the fallback rate
 * doesn't go unnoticed.
 */
function legacyNominalPrice(giftId, currency) {
  const gift = getGiftDefinition(giftId);
  if (!gift) return null;
  const baseUnit = LOW_UNIT_CURRENCIES.has((currency || '').toUpperCase()) ? 0.1 : 1;
  return Math.max(1, Math.round(gift.multiplier * baseUnit * BASE_UNIT_VALUE));
}

/**
 * Computes the authoritative price for a gift in a given currency, via
 * real FX conversion from the canonical UGX price. This is what
 * routes/checkout.js uses for /gifts, /quote, and /process-tip, so it
 * can never be bypassed by a tampered client request.
 *
 * @param {string} giftId
 * @param {string} currency — the currency to price in (fan's currency
 *   at display/quote time; whatever currency is actually being charged
 *   at process-tip time)
 * @returns {Promise<string|null>} price as a fixed 2dp string, or null if giftId is unknown
 */
async function getGiftPrice(giftId, currency) {
  const ugxPrice = canonicalPriceUgx(giftId);
  if (ugxPrice === null) return null;

  const targetCurrency = (currency || CANONICAL_CURRENCY).toUpperCase();
  if (targetCurrency === CANONICAL_CURRENCY) {
    return ugxPrice.toFixed(2);
  }

  try {
    const converted = await fx.convert(ugxPrice, CANONICAL_CURRENCY, targetCurrency);
    const Decimal = require('decimal.js');
    const rounded = Decimal.max(1, new Decimal(converted).toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
    return rounded.toFixed(2);
  } catch (err) {
    console.error(`[giftCatalog] FX conversion failed for ${giftId} → ${targetCurrency} (${err.message}) — using legacy nominal fallback`);
    return legacyNominalPrice(giftId, targetCurrency).toFixed(2);
  }
}

/**
 * Returns the full catalog priced for a specific currency — used by
 * GET /api/checkout/gifts/:username.
 *
 * @param {string} currency
 * @returns {Promise<Array<{id, name, animal, emoji, hex, image, price}>>}
 */
async function listGifts(currency) {
  return Promise.all(GIFT_CATALOG.map(async g => ({
    id:     g.id,
    name:   g.name,
    animal: g.animal,
    emoji:  g.emoji,
    hex:    g.hex,
    image:  g.image,
    price:  await getGiftPrice(g.id, currency),
  })));
}

module.exports = {
  getGiftDefinition,
  getGiftPrice,
  listGifts,
  canonicalPriceUgx,
  LOW_UNIT_CURRENCIES,
  BASE_UNIT_VALUE,
  CANONICAL_CURRENCY,
};
