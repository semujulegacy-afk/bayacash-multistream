// services/providers/pawapay.js
//
// PawaPay — mobile money collection & disbursement across 20 African countries.
//
// Supported countries & correspondents (https://docs.pawapay.io/elements#correspondents):
//
//  East Africa
//   UG  → MTN_MOMO_UGA, AIRTEL_OAPI_UGA
//   KE  → MPESA_KEN
//   TZ  → VODACOM_TZA, AIRTEL_OAPI_TZA, TIGO_TZA, HALOTEL_TZA
//   RW  → MTN_MOMO_RWA, AIRTEL_OAPI_RWA
//   MZ  → MPESA_MOZ, TMCEL_MOZ
//   MW  → TNM_MWI, AIRTEL_OAPI_MWI
//   ZM  → MTN_MOMO_ZMB, AIRTEL_OAPI_ZMB
//   ZW  → ECOCASH_ZWE
//
//  West Africa
//   GH  → MTN_MOMO_GHA, VODAFONE_GHA, AIRTEL_TIGO_GHA
//   SN  → ORANGE_SEN, EXPRESSO_SEN, FREE_SEN
//   CI  → MTN_MOMO_CIV, ORANGE_CIV
//   TG  → TOGOCEL_TGO, MOOV_TGO
//   BJ  → MTN_MOMO_BEN, MOOV_BEN
//
//  Central Africa
//   CM  → MTN_MOMO_CMR, ORANGE_CMR
//   CD  → MPESA_DRC, AIRTEL_OAPI_DRC, ORANGE_DRC
//   CG  → AIRTEL_OAPI_COG, MTN_MOMO_COG
//   GA  → AIRTEL_OAPI_GAB
//   AO  → UNITEL_AGO
//
//  Southern / Indian Ocean
//   MG  → MVOLA_MDG, AIRTEL_OAPI_MDG, ORANGE_MDG
//
// Docs: https://docs.pawapay.io/
//
// Environment variables required:
//   PAWAPAY_API_TOKEN    — Bearer token from PawaPay merchant dashboard
//   PAWAPAY_ENV          — 'production' | 'sandbox' (default: 'sandbox')
//   PAWAPAY_WEBHOOK_SECRET — HMAC-SHA256 signing secret from dashboard
//
// Integration flow:
//   Collection (fan pays):
//     1. POST /deposits    → returns depositId + status CREATED/COMPLETED/FAILED
//     2. Webhook (POST /api/webhooks/pawapay/deposit) confirms final status
//     3. GET /deposits/{depositId} — fallback polling if webhook missed
//
//   Disbursement (creator payout):
//     1. POST /payouts    → returns payoutId + status CREATED/COMPLETED/FAILED
//     2. Webhook or GET /payouts/{payoutId} to confirm

'use strict';

const { v5: uuidv5 } = require('uuid');
const Decimal = require('decimal.js');
const axios = require('../httpClient');

// Fixed namespace UUID for deriving deterministic PawaPay UUIDs from
// BayaCash's own string IDs (see toDeterministicPawaPayId below). This is
// just a random, constant UUID used as a v5 namespace — it has no meaning
// beyond making the derivation stable and collision-resistant across our
// own IDs specifically.
const PAWAPAY_ID_NAMESPACE = '6f2b8b0a-7c1e-4e9d-9a3e-2a6f0c9d8b1f';

/**
 * Derives a stable, valid PawaPay UUID from an arbitrary BayaCash ID string.
 *
 * PawaPay requires depositId/payoutId to be a UUID, and treats retrying the
 * SAME id as a duplicate (safe no-op) rather than a new transaction — that
 * dedup guarantee is exactly what protects against double payouts on a
 * retry. The old logic only derived a stable ID when the input already
 * started with "wd_" or "tx_"; any other prefix (e.g. holdRelease.js's
 * "autopay_<transactionId>" auto-pay IDs) fell through to a fresh random
 * uuidv4() on every call — meaning every retry got a brand-new PawaPay ID
 * and no dedup ever kicked in. Hashing the whole input string into a v5
 * UUID means ANY input (any prefix, any shape) always maps to the exact
 * same UUID on every call, closing that gap for good.
 */
function toDeterministicPawaPayId(id) {
  return uuidv5(String(id), PAWAPAY_ID_NAMESPACE);
}

// ── Base URL ──────────────────────────────────────────────────────────────────

function getBaseUrl() {
  return process.env.PAWAPAY_ENV === 'production'
    ? 'https://api.pawapay.io'
    : 'https://api.sandbox.pawapay.io';
}

// ── Auth header ───────────────────────────────────────────────────────────────

function authHeader() {
  const token = process.env.PAWAPAY_API_TOKEN;
  if (!token) throw new Error('PAWAPAY_API_TOKEN is not configured.');
  return { Authorization: `Bearer ${token}` };
}

// ── Correspondent resolution ──────────────────────────────────────────────────
// PawaPay requires you specify the correspondent (network operator) per country.
// We default to the dominant operator per country. For multi-operator countries
// use detectCorrespondent() with the MSISDN to get the exact operator.
//
// Reference: https://docs.pawapay.io/elements#correspondents

const DEFAULT_CORRESPONDENTS = {
  // East Africa
  UG: 'MTN_MOMO_UGA',      // MTN dominates Uganda mobile money
  KE: 'MPESA_KEN',         // Safaricom M-Pesa near-monopoly in Kenya
  TZ: 'VODACOM_TZA',       // Vodacom (M-Pesa Tanzania) is largest
  RW: 'MTN_MOMO_RWA',      // MTN dominates Rwanda
  MZ: 'MPESA_MOZ',         // M-Pesa Mozambique (Vodacom)
  MW: 'TNM_MWI',           // TNM largest in Malawi
  ZM: 'MTN_MOMO_ZMB',      // MTN Zambia
  ZW: 'ECOCASH_ZWE',       // EcoCash dominates Zimbabwe

  // West Africa
  GH: 'MTN_MOMO_GHA',      // MTN Ghana Mobile Money
  SN: 'ORANGE_SEN',        // Orange Senegal
  CI: 'MTN_MOMO_CIV',      // MTN Côte d'Ivoire
  TG: 'TOGOCEL_TGO',       // Togocel (Moov/Maroc Telecom) Togo
  BJ: 'MTN_MOMO_BEN',      // MTN Benin

  // Central Africa
  CM: 'MTN_MOMO_CMR',      // MTN Cameroon
  CD: 'MPESA_DRC',         // M-Pesa DR Congo (Vodacom)
  CG: 'AIRTEL_OAPI_COG',   // Airtel Congo (Brazzaville)
  GA: 'AIRTEL_OAPI_GAB',   // Airtel Gabon
  AO: 'UNITEL_AGO',        // Unitel Angola

  // Southern / Indian Ocean
  MG: 'MVOLA_MDG',         // MVola Madagascar (Telma/Vericel)
};

// Currency per country — used for validation and fee quoting
const COUNTRY_CURRENCY = {
  UG: 'UGX',
  KE: 'KES',
  TZ: 'TZS',
  RW: 'RWF',
  MZ: 'MZN',
  MW: 'MWK',
  ZM: 'ZMW',
  ZW: 'USD', // EcoCash USD-denominated
  GH: 'GHS',
  SN: 'XOF',
  CI: 'XOF',
  TG: 'XOF',
  BJ: 'XOF',
  CM: 'XAF',
  CD: 'CDF',
  CG: 'XAF',
  GA: 'XAF',
  AO: 'AOA',
  MG: 'MGA',
};

/**
 * Returns true if PawaPay supports the given country code.
 * @param {string} country  ISO 3166-1 alpha-2
 */
function supportsCountry(country) {
  return Object.prototype.hasOwnProperty.call(DEFAULT_CORRESPONDENTS, (country || '').toUpperCase());
}

/**
 * Resolves the PawaPay correspondent for a given country.
 * If the phone MSISDN is available, use detectCorrespondent() instead
 * for multi-operator countries (UG, TZ, RW, GH, etc.).
 *
 * @param {string} country   ISO 3166-1 alpha-2 country code
 * @returns {string}         PawaPay correspondent code
 */
function getCorrespondent(country) {
  const correspondent = DEFAULT_CORRESPONDENTS[(country || '').toUpperCase()];
  if (!correspondent) {
    throw new Error(
      `PawaPay: no correspondent configured for country "${country}". ` +
      `Supported: ${Object.keys(DEFAULT_CORRESPONDENTS).join(', ')}.`
    );
  }
  return correspondent;
}

/**
 * Calls the PawaPay /active-conf endpoint to detect the exact correspondent
 * from a specific MSISDN (phone number with country code, e.g. "256771234567").
 * Returns the detected correspondent code, or falls back to the country default.
 *
 * Use this when a user provides their phone number and accurate operator
 * selection matters (e.g., Uganda has both MTN and Airtel).
 *
 * @param {string} msisdn     Phone number in international format without "+"
 * @param {string} country    ISO country code (fallback only)
 * @returns {Promise<string>} Correspondent code
 */
async function detectCorrespondent(msisdn, country) {
  try {
    const res = await axios.get(
      `${getBaseUrl()}/active-conf`,
      {
        params: { msisdn },
        headers: authHeader(),
      }
    );
    // Response: [{ correspondent, currency, country, ... }, ...]
    const match = Array.isArray(res.data) && res.data[0]?.correspondent;
    if (match) return match;
  } catch (err) {
    console.warn(
      `[pawapay] detectCorrespondent failed for ${msisdn} — falling back to country default:`,
      err.message
    );
  }
  return getCorrespondent(country);
}

// ── Amount formatting ─────────────────────────────────────────────────────────
// PawaPay accepts amounts as decimal strings (no float bleed).
// We always send 2 dp for safety across all currencies.

function toPawaPayAmount(amount) {
  return new Decimal(amount).toDecimalPlaces(2).toFixed(2);
}

// ── Collection (Deposit) ──────────────────────────────────────────────────────

/**
 * Initiates a mobile money collection from a fan.
 *
 * PawaPay sends a USSD push / STK push to the fan's phone.
 * Final status arrives via webhook (POST /api/webhooks/pawapay/deposit).
 *
 * @param {object} params
 * @param {object} params.creator       Creator DB record
 * @param {string} params.tipAmount     Gross charge amount (decimal string)
 * @param {string} params.currency      ISO currency (KES, UGX, TZS, GHS, XOF, XAF …)
 * @param {string} params.payerPhone    Fan's phone in international format, no "+" (e.g. "254712345678")
 * @param {string} params.txId          BayaCash transaction ID (used as depositId)
 * @returns {{ providerRef, status, raw }}
 */
async function initiate({ creator, tipAmount, currency, payerPhone, txId }) {
  if (!process.env.PAWAPAY_API_TOKEN) {
    throw new Error('PAWAPAY_API_TOKEN is not configured. Mobile money tips cannot be processed until it is set in .env.');
  }

  if (!payerPhone) {
    throw new Error(
      'PawaPay requires a payer phone number (payerPhone) for mobile money collection. ' +
      'Ensure the checkout form collects the fan\'s phone number.'
    );
  }

  // Normalise phone: strip leading "+" if present
  const msisdn = payerPhone.replace(/^\+/, '');

  // Detect operator for multi-operator countries; fall back to country default
  const correspondent = await detectCorrespondent(msisdn, creator.country);

  // PawaPay depositId must be a UUID — derived deterministically from txId
  // (regardless of prefix/shape) so retrying the same txId always sends the
  // same depositId, which PawaPay will reject as a duplicate rather than
  // double-charging.
  const depositId = toDeterministicPawaPayId(txId);

  const payload = {
    depositId,
    returnUrl:     `${process.env.APP_BASE_URL}/api/checkout/callback/pawapay?txId=${txId}`,
    amount:        toPawaPayAmount(tipAmount),
    currency:      currency.toUpperCase(),
    correspondent,
    payer: {
      type:    'MSISDN',
      address: { value: msisdn },
    },
    customerTimestamp: new Date().toISOString(),
    statementDescription: `BayaCash tip @${creator.username}`.slice(0, 22), // max 22 chars per PawaPay spec
    metadata: [
      { fieldName: 'txId',    fieldValue: txId,             isPII: false },
      { fieldName: 'creator', fieldValue: creator.username, isPII: false },
    ],
  };

  const response = await axios.post(
    `${getBaseUrl()}/deposits`,
    payload,
    { headers: { ...authHeader(), 'Content-Type': 'application/json' } }
  );

  const data = response.data;

  // PawaPay returns status: 'CREATED' | 'COMPLETED' | 'FAILED'
  // 'CREATED' is the normal initial state — confirmation comes via webhook.
  const normalizedStatus = normalizePawaPayStatus(data.status);

  return {
    providerRef: depositId,
    status:      normalizedStatus,
    redirectUrl: null, // PawaPay is a push-to-phone flow, no redirect
    raw:         data,
  };
}

/**
 * Verify a PawaPay deposit status by polling.
 * Use this as a fallback when a webhook is missed or for manual reconciliation.
 *
 * @param {string} depositId   The UUID depositId used when creating the deposit
 * @returns {{ status: 'success'|'pending'|'failed', raw: object }}
 */
async function verify(depositId) {
  if (!process.env.PAWAPAY_API_TOKEN) {
    throw new Error('PAWAPAY_API_TOKEN is not configured — cannot verify deposit.');
  }

  const response = await axios.get(
    `${getBaseUrl()}/deposits/${depositId}`,
    { headers: authHeader() }
  );

  // GET /deposits/{id} returns an array with one element
  const deposit = Array.isArray(response.data) ? response.data[0] : response.data;
  return {
    status: normalizePawaPayStatus(deposit?.status),
    raw:    deposit,
  };
}

// ── Disbursement (Payout) ─────────────────────────────────────────────────────

/**
 * Sends funds to a creator's mobile money wallet across all 20 PawaPay countries.
 *
 * @param {string} payoutId       BayaCash payout ID (wd_xxx)
 * @param {string} amount         Net amount to disburse (decimal string)
 * @param {string} currency       ISO currency code
 * @param {string} phoneNumber    Creator's phone in international format, no "+"
 * @param {string} country        Creator's country (ISO alpha-2)
 * @returns {{ status: 'success'|'pending'|'failed', reference: string }}
 */
async function disburse(payoutId, amount, currency, phoneNumber, country) {
  if (!process.env.PAWAPAY_API_TOKEN) {
    throw new Error('PAWAPAY_API_TOKEN is not configured. Cannot disburse funds — this would otherwise silently debit the creator without sending real money.');
  }

  const msisdn        = phoneNumber.replace(/^\+/, '');
  const correspondent = await detectCorrespondent(msisdn, country);

  // PawaPay payoutId must be a UUID — derived deterministically from
  // BayaCash's own payoutId string (regardless of prefix: "wd_..." for
  // manual withdrawals, "autopay_..." for hold-release auto-pay, or
  // anything else) so a retry after a partial failure always resends the
  // exact same payoutId. PawaPay treats a repeated payoutId as a duplicate
  // no-op rather than a new transfer — this is what actually prevents a
  // double-send, and only works if the ID is stable across retries.
  const pawaPayPayoutId = toDeterministicPawaPayId(payoutId);

  const payload = {
    payoutId:             pawaPayPayoutId,
    amount:               toPawaPayAmount(amount),
    currency:             currency.toUpperCase(),
    correspondent,
    recipient: {
      type:    'MSISDN',
      address: { value: msisdn },
    },
    customerTimestamp:    new Date().toISOString(),
    statementDescription: 'BayaCash payout'.slice(0, 22),
    metadata: [
      { fieldName: 'payoutId', fieldValue: payoutId, isPII: false },
    ],
  };

  const response = await axios.post(
    `${getBaseUrl()}/payouts`,
    payload,
    { headers: { ...authHeader(), 'Content-Type': 'application/json' } }
  );

  const data   = response.data;
  const status = normalizePawaPayStatus(data.status);

  return {
    status,
    reference: pawaPayPayoutId,
  };
}

/**
 * Verify a PawaPay payout status by polling.
 *
 * @param {string} pawaPayPayoutId  UUID used when creating the payout
 * @returns {{ status: 'success'|'pending'|'failed', raw: object }}
 */
async function verifyPayout(pawaPayPayoutId) {
  if (!process.env.PAWAPAY_API_TOKEN) {
    throw new Error('PAWAPAY_API_TOKEN is not configured — cannot verify payout.');
  }

  const response = await axios.get(
    `${getBaseUrl()}/payouts/${pawaPayPayoutId}`,
    { headers: authHeader() }
  );

  const payout = Array.isArray(response.data) ? response.data[0] : response.data;
  return {
    status: normalizePawaPayStatus(payout?.status),
    raw:    payout,
  };
}

// ── Status normaliser ─────────────────────────────────────────────────────────

/**
 * Maps PawaPay status strings to BayaCash internal status.
 *
 * PawaPay statuses:
 *   CREATED           — request accepted, waiting for mobile network confirmation
 *   COMPLETED         — payment confirmed by correspondent
 *   FAILED            — payment failed (user rejected, timeout, insufficient funds, etc.)
 *   DUPLICATE_IGNORED — same depositId/payoutId submitted twice; treat as pending
 *
 * @param {string} rawStatus
 * @returns {'success'|'pending'|'failed'}
 */
function normalizePawaPayStatus(rawStatus) {
  switch ((rawStatus || '').toUpperCase()) {
    case 'COMPLETED':         return 'success';
    case 'FAILED':            return 'failed';
    case 'CREATED':
    case 'DUPLICATE_IGNORED':
    default:                  return 'pending';
  }
}

/**
 * Refund a completed deposit via PawaPay's Refunds API.
 * Docs: https://docs.pawapay.io/ (Refunds)
 *
 * PawaPay requires its own UUID `refundId`, distinct from the original
 * `depositId` — derived deterministically from BayaCash's own refund row
 * ID (internalRefundId) the same way toDeterministicPawaPayId() is already
 * used for deposits/payouts, so a retried request always sends the same
 * refundId and PawaPay rejects a duplicate rather than double-refunding.
 *
 * @param {string} providerRef - the original depositId (transactions.provider_ref)
 * @param {string} amount - decimal string, fan-facing amount to refund
 * @param {string} currency
 * @param {string} internalRefundId - BayaCash's own refunds.id, used to derive PawaPay's refundId
 * @returns {{ success: boolean, providerRefundId: string, raw: object }}
 */
async function refund(providerRef, amount, currency, internalRefundId) {
  if (!process.env.PAWAPAY_API_TOKEN) {
    throw new Error('PAWAPAY_API_TOKEN is not configured. Cannot issue refund.');
  }
  if (!internalRefundId) {
    throw new Error('internalRefundId is required to derive a deterministic PawaPay refundId.');
  }

  const refundId = toDeterministicPawaPayId(`refund:${internalRefundId}`);

  const response = await axios.post(
    `${getBaseUrl()}/refunds`,
    {
      refundId,
      depositId: providerRef,
      amount: toPawaPayAmount(amount),
    },
    { headers: { ...authHeader(), 'Content-Type': 'application/json' } }
  );

  const data = response.data;
  // Same status vocabulary as deposits/payouts — 'COMPLETED' | 'ACCEPTED' | 'FAILED' | 'REJECTED'
  const success = !['FAILED', 'REJECTED'].includes(data.status);

  return {
    success,
    providerRefundId: refundId,
    raw: data,
  };
}

module.exports = {
  initiate,
  verify,
  disburse,
  refund,
  verifyPayout,
  detectCorrespondent,
  normalizePawaPayStatus,
  supportsCountry,
  getCorrespondent,
  COUNTRY_CURRENCY,
  DEFAULT_CORRESPONDENTS,
};


