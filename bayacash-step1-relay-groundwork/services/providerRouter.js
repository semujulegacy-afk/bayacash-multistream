// services/providerRouter.js
//
// Routes a payment to the correct provider based on creator country +
// requested payment method. Each provider module exposes:
//   initiate({ creator, tipAmount, currency, payerPhone, payerEmail, txId, ... })
//     -> { providerRef, status, redirectUrl?, clientSecret?, raw }

const paystack       = require('./providers/paystack');
const pawapay        = require('./providers/pawapay');
const stripeProvider = require('./providers/stripe');
const mercadopago    = require('./providers/mercadopago');
const xendit         = require('./providers/xendit');
const nowpayments    = require('./providers/nowpayments');

// ── Region sets ───────────────────────────────────────────────────────────────

const PAWAPAY_COUNTRIES = new Set([
  'UG', 'KE', 'TZ', 'RW', 'MZ', 'MW', 'ZM', 'ZW',
  'GH', 'SN', 'CI', 'TG', 'BJ',
  'CM', 'CD', 'CG', 'GA', 'AO',
  'MG',
]);

const PAYSTACK_COUNTRIES       = new Set(['NG', 'GH', 'ZA', 'SN', 'CI', 'BJ', 'TG']);
const SOUTH_AFRICA_COUNTRIES   = new Set(['ZA']);
const LATAM_COUNTRIES          = new Set(['BR', 'MX', 'CO', 'AR', 'CL', 'PE']);
const SOUTHEAST_ASIA_COUNTRIES = new Set(['ID', 'PH', 'MY', 'TH', 'VN', 'SG']);

// ── getSupportedMethods ───────────────────────────────────────────────────────

/**
 * Returns the supported payment methods for a given country code.
 * Called by /api/checkout/config and at creator registration to store
 * supported_methods on the creator record.
 *
 * CRYPTO is intentionally always included regardless of country — NOWPayments
 * operates globally. A creator who hasn't set a withdrawal wallet address can
 * still receive crypto tips; they just can't withdraw until they configure one.
 */
function getSupportedMethods(country) {
  const methods = ['CARD', 'CRYPTO']; // both always available worldwide

  if (PAWAPAY_COUNTRIES.has(country)) {
    methods.push('MOBILE_MONEY');
  } else if (PAYSTACK_COUNTRIES.has(country)) {
    methods.push('MOBILE_MONEY');
  }

  if (SOUTH_AFRICA_COUNTRIES.has(country)) {
    methods.push('LOCAL_TRANSFER');
  }

  if (LATAM_COUNTRIES.has(country)) {
    methods.push('PIX');
  }

  if (SOUTHEAST_ASIA_COUNTRIES.has(country)) {
    methods.push('LOCAL_WALLET');
  }

  return methods;
}

// ── resolveProvider ───────────────────────────────────────────────────────────

/**
 * Resolves which provider module handles a given country + paymentMethod.
 * Returns { name, module, subMethod? }
 * Throws a descriptive error if the combination is unsupported.
 */
function resolveProvider({ country, paymentMethod }) {

  // ── CRYPTO — global, any country, any creator ─────────────────────────────
  // CRYPTO is never gated by country. Whether the creator has a withdrawal
  // address configured is checked at WITHDRAWAL time (routes/payouts.js),
  // not here at tip time. Tips always go through.
  if (paymentMethod === 'CRYPTO') {
    return { name: 'nowpayments', module: nowpayments };
  }

  // ── CARD ──────────────────────────────────────────────────────────────────
  if (paymentMethod === 'CARD') {
    if (SOUTHEAST_ASIA_COUNTRIES.has(country)) {
      return { name: 'xendit', module: xendit, subMethod: 'CREDIT_CARD' };
    }
    return { name: 'stripe', module: stripeProvider };
  }

  // ── MOBILE_MONEY ──────────────────────────────────────────────────────────
  if (paymentMethod === 'MOBILE_MONEY') {
    if (PAWAPAY_COUNTRIES.has(country)) {
      return { name: 'pawapay', module: pawapay };
    }
    // NG and ZA are the two PAYSTACK_COUNTRIES not already covered by
    // PawaPay above — getSupportedMethods() advertises MOBILE_MONEY for
    // both (since both are in PAYSTACK_COUNTRIES), so both must resolve
    // here too, or checkout throws for a method the UI claims is supported.
    if (country === 'NG' || country === 'ZA') {
      return { name: 'paystack', module: paystack };
    }
    throw new Error(`Mobile money not supported for country: ${country}`);
  }

  // ── LOCAL_TRANSFER ────────────────────────────────────────────────────────
  if (paymentMethod === 'LOCAL_TRANSFER') {
    if (SOUTH_AFRICA_COUNTRIES.has(country)) {
      return { name: 'paystack', module: paystack };
    }
    throw new Error(`Local transfer not supported for country: ${country}`);
  }

  // ── PIX ───────────────────────────────────────────────────────────────────
  if (paymentMethod === 'PIX') {
    if (LATAM_COUNTRIES.has(country)) {
      return { name: 'mercadopago', module: mercadopago };
    }
    throw new Error(`PIX not supported for country: ${country}`);
  }

  // ── LOCAL_WALLET ──────────────────────────────────────────────────────────
  if (paymentMethod === 'LOCAL_WALLET') {
    if (SOUTHEAST_ASIA_COUNTRIES.has(country)) {
      return { name: 'xendit', module: xendit };
    }
    throw new Error(`Local wallet not supported for country: ${country}`);
  }

  throw new Error(`Unsupported payment method: ${paymentMethod}`);
}

module.exports = {
  resolveProvider,
  getSupportedMethods,
  SOUTHEAST_ASIA_COUNTRIES,
  PAWAPAY_COUNTRIES,
  PAYSTACK_COUNTRIES,
};
