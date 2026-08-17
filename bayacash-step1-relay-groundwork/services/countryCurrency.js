// services/countryCurrency.js
//
// Country → currency lookup for every country BayaCash actually supports a
// payment rail for (see services/providerRouter.js's region sets). Used by
// routes/checkout.js to turn the fan's selected country into the currency
// they're charged in, so this is the one place that mapping needs to be
// correct and kept in sync if a new country/rail is ever added.

'use strict';

const COUNTRY_CURRENCY = {
  // PawaPay markets (East/West/Central Africa + Madagascar)
  UG: 'UGX', KE: 'KES', TZ: 'TZS', RW: 'RWF', MZ: 'MZN', MW: 'MWK',
  // ZW: EcoCash (PawaPay's Zimbabwe rail) is USD-denominated, not ZWL —
  // must match services/providers/pawapay.js's COUNTRY_CURRENCY exactly,
  // or a Zimbabwean fan gets quoted/charged in a currency PawaPay never
  // actually bills in for this rail.
  ZM: 'ZMW', ZW: 'USD', GH: 'GHS', SN: 'XOF', CI: 'XOF', TG: 'XOF',
  BJ: 'XOF', CM: 'XAF', CD: 'CDF', CG: 'XAF', GA: 'XAF', AO: 'AOA',
  MG: 'MGA',

  // Paystack markets not already listed above
  NG: 'NGN', ZA: 'ZAR',

  // LatAm (MercadoPago / PIX)
  BR: 'BRL', MX: 'MXN', CO: 'COP', AR: 'ARS', CL: 'CLP', PE: 'PEN',

  // Southeast Asia (Xendit)
  ID: 'IDR', PH: 'PHP', MY: 'MYR', TH: 'THB', VN: 'VND', SG: 'SGD',

  // Card/crypto-only markets fans commonly tip from that don't have a
  // local rail of their own — CARD (Stripe) and CRYPTO (NOWPayments) work
  // everywhere, so these just need a currency to price/display in.
  US: 'USD', GB: 'GBP', CA: 'CAD', AU: 'AUD', EG: 'EGP',
  DE: 'EUR', FR: 'EUR', ES: 'EUR', IT: 'EUR', NL: 'EUR', IE: 'EUR', PT: 'EUR',
};

/**
 * Returns the currency for a country code, or null if unknown. Callers
 * should fall back to the creator's own currency when this returns null
 * (e.g. an unrecognized/unsupported country) rather than fail checkout.
 */
function currencyForCountry(country) {
  return COUNTRY_CURRENCY[(country || '').toUpperCase()] || null;
}

/** All countries this table knows a currency for, e.g. for a checkout picker. */
function listSupportedCountries() {
  return Object.keys(COUNTRY_CURRENCY).sort();
}

module.exports = { currencyForCountry, listSupportedCountries, COUNTRY_CURRENCY };
