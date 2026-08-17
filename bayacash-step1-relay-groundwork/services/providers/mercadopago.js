// services/providers/mercadopago.js
//
// Mercado Pago — used for LatAm local payments including Pix (BR), and
// cards/local methods in MX, AR, CO, CL, PE. Chosen over Flutterwave for
// lower fees on Pix transactions.
// Docs: https://www.mercadopago.com/developers/en/reference/payments/_payments/post
//
// Real integration steps:
//   1. Set MERCADOPAGO_ACCESS_TOKEN in .env
//   2. POST /v1/payments (for Pix, payment_method_id: "pix")
//   3. Handle the webhook (POST /api/webhooks/mercadopago) — verify(), match
//      external_reference to txId, then credit balance.

const axios = require('../httpClient');
const Decimal = require('decimal.js');

const MP_BASE_URL = 'https://api.mercadopago.com';

/**
 * Initiate a Pix charge via Mercado Pago.
 * @param {object} params
 * @param {object} params.creator
 * @param {string} params.tipAmount
 * @param {string} params.currency
 * @param {string} [params.payerEmail]
 * @param {string} params.txId
 */
async function initiate({ creator, tipAmount, currency, payerEmail, txId }) {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;

  if (!accessToken) {
    throw new Error('MERCADOPAGO_ACCESS_TOKEN is not configured. Pix tips cannot be processed until it is set in .env.');
  }

  const response = await axios.post(
    `${MP_BASE_URL}/v1/payments`,
    {
      // Mercado Pago accepts decimal amounts — use Decimal to prevent
      // float bleed on values like 10.999 before serializing to JSON.
      transaction_amount: new Decimal(tipAmount).toDecimalPlaces(2).toNumber(),
      description: `Tip to @${creator.username}`,
      payment_method_id: 'pix',
      payer: {
        email: payerEmail || `${creator.username}+${txId}@payers.bayacash.app`,
      },
      external_reference: txId,
    },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-Idempotency-Key': txId, // Guard Mercado Pago against downstream duplicate hits
      },
    }
  );

  const pointOfInteraction = response.data.point_of_interaction?.transaction_data;

  return {
    providerRef: String(response.data.id),
    status: response.data.status === 'approved' ? 'success' : 'pending',
    // ticket_url houses the presentation interface context for PIX QR rendering
    redirectUrl: pointOfInteraction?.ticket_url || null,
    raw: response.data,
  };
}

/**
 * Check payment status.
 * GET /v1/payments/{id}
 */
async function verify(paymentId) {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;

  if (!accessToken) {
    // This is called directly from the webhook credit path (routes/webhooks.js)
    // to independently confirm a payment before crediting a creator. Faking
    // "success" here would let anyone who knows the webhook signing secret
    // credit an arbitrary transaction with no real payment behind it.
    throw new Error('MERCADOPAGO_ACCESS_TOKEN is not configured — cannot verify payment.');
  }

  const response = await axios.get(`${MP_BASE_URL}/v1/payments/${paymentId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  const rawStatus = response.data.status;
  let normalizedStatus = 'pending';

  // Normalize Mercado Pago's status set down to your app's success/failed/pending.
  // https://www.mercadopago.com/developers/en/docs/checkout-api/payment-management/collection-statuses
  if (rawStatus === 'approved') {
    normalizedStatus = 'success';
  } else if (rawStatus === 'rejected' || rawStatus === 'cancelled') {
    normalizedStatus = 'failed';
  }

  return {
    status: normalizedStatus,
    raw: response.data,
  };
}

/**
 * Refund a completed payment via Mercado Pago's Refunds API.
 * Docs: https://www.mercadopago.com/developers/en/reference/chargebacks/_payments_id_refunds/post
 * Used by services/refunds.js for admin-initiated fan-tip refunds.
 *
 * @param {string} providerRef - the Mercado Pago payment ID (transactions.provider_ref)
 * @param {string} amount - decimal string, fan-facing amount to refund
 * @returns {{ success: boolean, providerRefundId: string, raw: object }}
 */
async function refund(providerRef, amount) {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
  if (!accessToken) {
    throw new Error('MERCADOPAGO_ACCESS_TOKEN is not configured — cannot issue refund.');
  }

  const response = await axios.post(
    `${MP_BASE_URL}/v1/payments/${providerRef}/refunds`,
    { amount: new Decimal(amount).toDecimalPlaces(2).toNumber() },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-Idempotency-Key': `refund-${providerRef}`,
      },
    }
  );

  return {
    success: true, // a non-2xx throws before reaching here; Mercado Pago has no separate "refund pending" state
    providerRefundId: String(response.data.id),
    raw: response.data,
  };
}

module.exports = { initiate, verify, refund };
