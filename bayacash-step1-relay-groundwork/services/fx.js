// services/fx.js
//
// Real currency conversion for gift pricing. Gifts are defined once in
// services/giftCatalog.js in a single canonical currency (UGX) — this
// module converts that canonical price into whatever currency the fan
// is actually tipping in, using live exchange rates.
//
// This REPLACES the old LOW_UNIT_CURRENCIES nominal-halving hack in
// giftCatalog.js, which just used the same flat number (e.g. "500") in
// every currency regardless of what that currency is actually worth —
// meaning a 500 NGN floor gift and a 500 UGX floor gift were treated as
// equal even though NGN is worth several times more per unit. Real FX
// conversion means the floor gift is worth roughly the same in real
// terms no matter what currency the fan pays in.
//
// Rate source: open.er-api.com — free, no API key required, updates
// daily. If BayaCash later wants a paid/more-frequently-updated source
// (exchangerate-api.com, Open Exchange Rates, etc.), only FX_API_URL and
// the response-parsing in fetchRatesFromApi() need to change; everything
// else (caching, convert(), fallback behavior) stays the same.
//
// SAFETY: this module NEVER silently guesses a rate. If a fresh rate
// can't be fetched and there's no usable cache, convert() throws rather
// than falling back to some made-up 1:1 rate — an unknown FX rate must
// never quietly become "close enough" when real money is involved.

'use strict';

const FX_API_URL = process.env.FX_API_URL || 'https://open.er-api.com/v6/latest/UGX';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h — tipping amounts are small enough that intraday FX drift doesn't matter
const STALE_CACHE_GRACE_MS = 7 * 24 * 60 * 60 * 1000; // if the API is down, still serve a cache up to 7 days old rather than fail every tip

let cache = {
  rates: null,       // { UGX: 1, NGN: 4.1, GHS: 0.036, ... } — units of that currency per 1 UGX
  fetchedAt: 0,
  base: 'UGX',
};

let inFlightFetch = null; // de-dupes concurrent refreshes so a burst of tips doesn't fire N simultaneous API calls

/**
 * Fetches fresh UGX-based rates from the configured FX API.
 * Kept separate from getRates() so it's easy to mock in tests.
 */
async function fetchRatesFromApi() {
  const res = await fetch(FX_API_URL);
  if (!res.ok) {
    throw new Error(`FX API returned HTTP ${res.status}`);
  }
  const data = await res.json();

  // open.er-api.com shape: { result: "success", base_code: "UGX", rates: { USD: 0.00026, ... } }
  if (data.result !== 'success' || !data.rates) {
    throw new Error(`FX API response missing rates: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data.rates;
}

/**
 * Returns a fresh-enough UGX-based rate table, refreshing from the API
 * if the cache is older than CACHE_TTL_MS. On fetch failure, serves a
 * cache up to STALE_CACHE_GRACE_MS old (logging a warning) rather than
 * failing every tip because of a transient FX API outage. Only throws
 * if there's no usable cache at all.
 */
async function getRates() {
  const age = Date.now() - cache.fetchedAt;
  if (cache.rates && age < CACHE_TTL_MS) {
    return cache.rates;
  }

  // Concurrent callers share one in-flight refresh instead of each firing their own request
  if (inFlightFetch) {
    return inFlightFetch;
  }

  inFlightFetch = (async () => {
    try {
      const rates = await fetchRatesFromApi();
      cache = { rates, fetchedAt: Date.now(), base: 'UGX' };
      return rates;
    } catch (err) {
      if (cache.rates && age < STALE_CACHE_GRACE_MS) {
        console.error(`[fx] rate refresh failed (${err.message}) — serving cached rates from ${new Date(cache.fetchedAt).toISOString()}`);
        return cache.rates;
      }
      // No usable cache at all — do not guess. Callers must handle this
      // (e.g. checkout falls back to showing/charging in the creator's
      // own currency rather than an unknown fan currency).
      throw new Error(`FX rates unavailable and no usable cache: ${err.message}`);
    } finally {
      inFlightFetch = null;
    }
  })();

  return inFlightFetch;
}

/**
 * Converts an amount from one currency to another using UGX-based rates.
 * Returns a Number (callers doing money math should immediately wrap the
 * result in Decimal.js, same as everywhere else in this codebase).
 *
 * @param {number} amount
 * @param {string} fromCurrency — ISO code
 * @param {string} toCurrency — ISO code
 * @returns {Promise<number>}
 */
async function convert(amount, fromCurrency, toCurrency) {
  const from = (fromCurrency || '').toUpperCase();
  const to = (toCurrency || '').toUpperCase();
  if (from === to) return amount;

  const rates = await getRates();

  const fromRate = from === 'UGX' ? 1 : rates[from];
  const toRate = to === 'UGX' ? 1 : rates[to];

  if (!fromRate) throw new Error(`No FX rate available for currency: ${from}`);
  if (!toRate) throw new Error(`No FX rate available for currency: ${to}`);

  // rates are "units of X per 1 UGX", so: amount_in_UGX = amount / fromRate, then * toRate
  // Uses Decimal for the arithmetic itself (not just the final rounding) —
  // consistent with the rest of the codebase's money-math discipline, and
  // avoids float bleed on the division step before it ever reaches a
  // caller's own Decimal wrapping.
  const Decimal = require('decimal.js');
  const amountInUgx = new Decimal(amount).dividedBy(fromRate);
  return amountInUgx.times(toRate).toNumber();
}

/**
 * Returns true if a currency is currently convertible (i.e. the last
 * successful rate fetch included it, or it's UGX itself). Lets callers
 * check before committing to a fan currency rather than discovering the
 * failure mid-checkout.
 */
async function isSupported(currency) {
  const code = (currency || '').toUpperCase();
  if (code === 'UGX') return true;
  try {
    const rates = await getRates();
    return Boolean(rates[code]);
  } catch {
    return false;
  }
}

module.exports = { convert, isSupported, getRates };
