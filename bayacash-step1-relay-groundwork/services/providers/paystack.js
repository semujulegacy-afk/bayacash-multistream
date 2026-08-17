// services/providers/paystack.js
//
// Paystack — West Africa (NG, GH, SN, CI, BJ, TG) + South Africa (ZA).
// Covers: cards, mobile money (NG/GH), Ozow EFT, Capitec Pay, SnapScan (ZA).
// Docs: https://paystack.com/docs/payments/accept-payments/

const axios = require('../httpClient');
const Decimal = require('decimal.js');

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

/**
 * Convert tip amount to Paystack subunits (kobo for NGN, pesewas for GHS,
 * cents for ZAR). All supported Paystack currencies use 2 decimal places.
 * Uses toDecimalPlaces(0) to prevent float bleed before converting to Number.
 */
function toPaystackAmount(tipAmount) {
  return new Decimal(tipAmount).times(100).toDecimalPlaces(0).toNumber();
}

/**
 * Initiate a Paystack transaction.
 * Returns an authorization_url the fan is redirected to for payment.
 * @param {object} params
 * @param {object} params.creator
 * @param {string} params.tipAmount - gross decimal string
 * @param {string} params.currency - NGN, GHS, ZAR etc.
 * @param {string} [params.payerEmail]
 * @param {string} params.txId - used as Paystack reference (must be unique)
 */
async function initiate({ creator, tipAmount, currency, payerEmail, txId }) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;

  if (!secretKey) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured. Mobile money / card tips via Paystack cannot be processed until it is set in .env.');
  }

  const response = await axios.post(
    `${PAYSTACK_BASE_URL}/transaction/initialize`,
    {
      email: payerEmail || `${creator.username}+${txId}@payers.bayacash.app`,
      amount: toPaystackAmount(tipAmount),
      currency: currency.toUpperCase(),
      reference: txId,
      metadata: { creatorUsername: creator.username, txId },
    },
    { headers: { Authorization: `Bearer ${secretKey}` } }
  );

  // Paystack initialize returns status:true (boolean) if the HTTP call succeeded —
  // NOT a payment status string. Payment is always 'pending' at this stage;
  // confirmed only via webhook (charge.success).
  const { authorization_url, reference } = response.data.data;

  return {
    providerRef: reference,
    status: 'pending',
    redirectUrl: authorization_url,
    raw: response.data,
  };
}

/**
 * Verify a transaction by reference.
 * Normalizes Paystack's status strings to 'success' | 'pending'.
 * Prefer webhook confirmation — use this only as a fallback.
 */
async function verify(reference) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  if (!secretKey) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured — cannot verify transaction.');
  }

  const response = await axios.get(
    `${PAYSTACK_BASE_URL}/transaction/verify/${reference}`,
    { headers: { Authorization: `Bearer ${secretKey}` } }
  );

  const paystackStatus = response.data.data.status;

  // Distinguish a genuinely dead transaction ('failed'/'abandoned') from
  // one that's still in flight ('pending', 'processing', etc). Collapsing
  // both into 'pending' meant a fallback poll of this function could never
  // resolve a dead transaction to 'failed' — it would look pending forever.
  // Webhooks remain the primary confirmation path; this only matters when
  // verify() is used as a fallback/manual-reconciliation check.
  let status;
  if (paystackStatus === 'success') status = 'success';
  else if (['failed', 'abandoned', 'reversed'].includes(paystackStatus)) status = 'failed';
  else status = 'pending';

  return { status, raw: response.data };
}

/**
 * Refund a completed transaction via Paystack's Refunds API.
 * Docs: https://paystack.com/docs/payments/refunds/
 * Used by services/refunds.js for admin-initiated fan-tip refunds.
 *
 * @param {string} providerRef - transaction reference (transactions.provider_ref)
 * @param {string} amount - decimal string, fan-facing amount to refund
 * @returns {{ success: boolean, providerRefundId: string, raw: object }}
 */
async function refund(providerRef, amount) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  if (!secretKey) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured — cannot issue refund.');
  }

  const response = await axios.post(
    `${PAYSTACK_BASE_URL}/refund`,
    {
      transaction: providerRef,
      amount: toPaystackAmount(amount),
    },
    { headers: { Authorization: `Bearer ${secretKey}` } }
  );

  const data = response.data.data || {};
  // Paystack refund statuses: 'processed' | 'pending' | 'processing' | 'failed'
  const success = !['failed'].includes(data.status);

  return {
    success,
    providerRefundId: data.id !== undefined ? String(data.id) : null,
    raw: response.data,
  };
}

module.exports = { initiate, verify, refund, toPaystackAmount };
