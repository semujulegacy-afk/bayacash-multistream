// services/providers/xendit.js
//
// Xendit — Southeast Asia payment gateway.
// Covers: Indonesia (ID), Philippines (PH), Malaysia (MY),
//         Thailand (TH), Vietnam (VN), Singapore (SG).
//
// Docs: https://developers.xendit.co/
//
// How it works:
//   1. Set XENDIT_SECRET_KEY in .env (from Xendit dashboard → Settings → API Keys)
//   2. Set XENDIT_WEBHOOK_TOKEN in .env (from Xendit dashboard → Settings → Webhooks)
//   3. Set APP_BASE_URL to your deployed server domain
//   4. Xendit creates an Invoice (hosted payment page) — fan is redirected there
//   5. Fan pays via local method (GCash, GoPay, PromptPay, FPX, etc.)
//   6. Xendit sends webhook to POST /api/webhooks/xendit on completion
//
// Sandbox:
//   - Use secret key from Xendit sandbox dashboard (starts with xnd_development_...)
//   - Invoice page is real but uses test credentials
//   - Set XENDIT_ENV=sandbox in .env (default)
//
// Production:
//   - Switch to live key (starts with xnd_production_...)
//   - Set XENDIT_ENV=live in .env

const axios = require('../httpClient');
const Decimal = require('decimal.js');

// Xendit uses the same base URL for both sandbox and live —
// the secret key prefix determines the environment.
const XENDIT_BASE_URL = 'https://api.xendit.co';

// Currency → country mapping for Xendit supported currencies
const CURRENCY_MAP = {
  ID: 'IDR',
  PH: 'PHP',
  MY: 'MYR',
  TH: 'THB',
  VN: 'VND',
  SG: 'SGD',
};

// Payment methods available per country on Xendit
// These map to Xendit's payment_methods array on the Invoice object.
// Xendit auto-filters to what's available for the currency.
const COUNTRY_PAYMENT_METHODS = {
  ID: ['OVO', 'DANA', 'LINKAJA', 'SHOPEEPAY', 'QRIS', 'BCA', 'BNI', 'BRI', 'MANDIRI', 'PERMATA', 'CREDIT_CARD'],
  PH: ['GCASH', 'PAYMAYA', 'GRABPAY', 'SHOPEEPAY', 'OTC_CEBUANA', 'OTC_MLHUILLIER', 'CREDIT_CARD'],
  MY: ['FPX', 'TNG_EWALLET', 'GRABPAY', 'BOOST', 'SHOPEEPAY', 'CREDIT_CARD'],
  TH: ['PROMPTPAY', 'TRUEMONEY', 'CREDIT_CARD'],
  VN: ['VIETTELPAY', 'APPOTA', 'CREDIT_CARD'],
  SG: ['PAYNOW', 'GRABPAY', 'SHOPEEPAY', 'CREDIT_CARD'],
};

/**
 * Build the Authorization header.
 * Xendit uses HTTP Basic Auth with the secret key as the username and empty password.
 * Buffer.from ensures no character encoding issues with special chars in the key.
 */
function buildAuthHeader() {
  const secretKey = process.env.XENDIT_SECRET_KEY;
  if (!secretKey) return null;
  return `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;
}

/**
 * Initiate a Xendit Invoice payment.
 *
 * Xendit's Invoice API creates a hosted payment page that supports
 * all local payment methods for the currency automatically.
 * The fan is redirected to invoice_url to complete payment.
 *
 * @param {object} params
 * @param {object} params.creator
 * @param {string} params.tipAmount   - total charge amount (tip + network fee grossed up)
 * @param {string} params.currency    - ISO currency e.g. 'IDR', 'PHP'
 * @param {string} [params.payerEmail]
 * @param {string} [params.payerPhone]
 * @param {string} params.txId        - used as external_id (must be unique per request)
 * @param {string} [params.subMethod] - specific payment channel e.g. 'GCASH' (optional)
 * @returns {{ providerRef, status, redirectUrl, raw }}
 */
async function initiate({ creator, tipAmount, currency, payerEmail, payerPhone, txId, subMethod }) {
  const auth = buildAuthHeader();

  if (!auth) {
    throw new Error('XENDIT_SECRET_KEY is not configured. Southeast Asia tips cannot be processed until it is set in .env.');
  }

  const countryCode      = creator.country;
  const paymentMethods   = COUNTRY_PAYMENT_METHODS[countryCode] || ['CREDIT_CARD'];

  // If a specific sub-method was requested (e.g. GCASH), restrict to that only
  const methodsToSend = subMethod
    ? [subMethod]
    : paymentMethods;

  // Xendit Invoice amount must be a plain number — no string decimals.
  // VND and IDR are zero-decimal currencies (no cents).
  const isZeroDecimal = ['IDR', 'VND'].includes(currency.toUpperCase());
  const amount = isZeroDecimal
    ? new Decimal(tipAmount).toDecimalPlaces(0).toNumber()
    : new Decimal(tipAmount).toDecimalPlaces(2).toNumber();

  const payload = {
    external_id:      txId,
    amount,
    currency:         currency.toUpperCase(),
    description:      `Tip to @${creator.username} via BayaCash`,
    invoice_duration: 86400, // 24 hours for fan to complete payment
    success_redirect_url: `${process.env.APP_BASE_URL}/payment-success?txId=${txId}`,
    failure_redirect_url: `${process.env.APP_BASE_URL}/payment-failed?txId=${txId}`,
    payment_methods:  methodsToSend,
    // Pass payer details if provided — Xendit pre-fills the invoice form
    ...(payerEmail && { payer_email: payerEmail }),
    ...(payerPhone && { customer: { mobile_number: payerPhone } }),
    // Store creator + txId in metadata for easy webhook lookup
    metadata: {
      txId,
      creatorUsername: creator.username,
      bayacash:        true,
    },
  };

  const response = await axios.post(
    `${XENDIT_BASE_URL}/v2/invoices`,
    payload,
    {
      headers: {
        Authorization:  auth,
        'Content-Type': 'application/json',
      },
    }
  );

  const invoice = response.data;

  return {
    providerRef: invoice.id,          // Xendit's invoice ID (inv_xxx)
    status:      'pending',           // Always pending at initiation — confirmed via webhook
    redirectUrl: invoice.invoice_url, // Fan is redirected here to pay
    raw:         invoice,
  };
}

/**
 * Verify a Xendit Invoice by its invoice ID.
 * Used as a fallback if the webhook is missed or delayed.
 * Prefer webhook confirmation (POST /api/webhooks/xendit) for real-time updates.
 *
 * @param {string} invoiceId - Xendit invoice ID (inv_xxx)
 * @returns {{ status: 'success'|'pending'|'failed'|'expired', raw: object }}
 */
async function verify(invoiceId) {
  const auth = buildAuthHeader();

  if (!auth) {
    throw new Error('XENDIT_SECRET_KEY is not configured — cannot verify invoice.');
  }

  const response = await axios.get(
    `${XENDIT_BASE_URL}/v2/invoices/${invoiceId}`,
    {
      headers: { Authorization: auth },
    }
  );

  const invoice = response.data;

  // Xendit Invoice statuses:
  //   PENDING   → waiting for payment
  //   PAID      → payment confirmed
  //   SETTLED   → funds settled (same as PAID for our purposes)
  //   EXPIRED   → invoice expired without payment
  const statusMap = {
    PENDING:  'pending',
    PAID:     'success',
    SETTLED:  'success',
    EXPIRED:  'failed',
  };

  return {
    status: statusMap[invoice.status] || 'pending',
    raw:    invoice,
  };
}

/**
 * Disburse funds to a creator via Xendit Disbursement API.
 * Used by services/payouts.js for creator withdrawals.
 *
 * @param {string} disbursementId  - unique ID for this disbursement (wd_xxx)
 * @param {string} amount          - net amount to send (creatorReceives after fee)
 * @param {string} currency        - ISO currency
 * @param {string} bankCode        - Xendit bank/e-wallet code e.g. 'BCA', 'GCASH'
 * @param {string} accountNumber   - recipient account / wallet number
 * @param {string} accountName     - recipient full name
 * @returns {{ status: 'success'|'pending', reference: string }}
 */
async function disburse({ disbursementId, amount, currency, bankCode, accountNumber, accountName }) {
  const auth = buildAuthHeader();

  if (!auth) {
    throw new Error('XENDIT_SECRET_KEY is not configured. Cannot disburse funds — this would otherwise silently debit the creator without sending real money.');
  }

  // Zero-decimal currencies must not have cents
  const isZeroDecimal = ['IDR', 'VND'].includes(currency.toUpperCase());
  const disbAmount = isZeroDecimal
    ? new Decimal(amount).toDecimalPlaces(0).toNumber()
    : new Decimal(amount).toDecimalPlaces(2).toNumber();

  const response = await axios.post(
    `${XENDIT_BASE_URL}/disbursements`,
    {
      external_id:    disbursementId,
      bank_code:      bankCode,
      account_holder_name: accountName || 'Creator',
      account_number: accountNumber,
      description:    'BayaCash creator earnings withdrawal',
      amount:         disbAmount,
    },
    {
      headers: {
        Authorization:     auth,
        'Content-Type':    'application/json',
        'Idempotency-key': disbursementId,
      },
    }
  );

  const disb = response.data;

  // Xendit disbursement statuses:
  //   PENDING     → queued
  //   COMPLETED   → money sent
  //   FAILED      → failed (check disb.failure_code)
  const statusMap = {
    PENDING:   'pending',
    COMPLETED: 'success',
    FAILED:    'failed',
  };

  return {
    status:    statusMap[disb.status] || 'pending',
    reference: disb.id,
  };
}

/**
 * Refund a paid invoice via Xendit's Refunds API.
 * Docs: https://developers.xendit.co/api-reference/#create-refund
 *
 * NOTE: unlike Stripe/Paystack/Mercado Pago, Xendit's Refunds API sample
 * payloads shown in their public docs key off invoice_id for
 * Invoice-collected payments (which is how BayaCash always collects via
 * Xendit — see initiate() above). This has not been confirmed against a
 * real refund in the Xendit dashboard; before relying on this in
 * production, trigger a test-mode refund and confirm the response shape.
 * Until then, an unexpected response logs the raw payload rather than
 * silently reporting success.
 *
 * @param {string} providerRef - the Xendit invoice ID (transactions.provider_ref)
 * @param {string} amount - decimal string, fan-facing amount to refund
 * @param {string} currency
 * @returns {{ success: boolean, providerRefundId: string, raw: object }}
 */
async function refund(providerRef, amount, currency) {
  const auth = buildAuthHeader();
  const refundAmount = new Decimal(amount).toDecimalPlaces(2).toNumber();

  const response = await axios.post(
    `${XENDIT_BASE_URL}/refunds`,
    {
      invoice_id: providerRef,
      amount: refundAmount,
      currency: currency ? currency.toUpperCase() : undefined,
      reason: 'REQUESTED_BY_CUSTOMER',
    },
    { headers: { Authorization: auth, 'Content-Type': 'application/json' } }
  );

  const data = response.data || {};
  const success = !['FAILED', 'CANCELLED'].includes(data.status);
  if (!success) {
    console.warn(`[xendit] Refund did not succeed — raw response: ${JSON.stringify(data).slice(0, 500)}`);
  }

  return {
    success,
    providerRefundId: data.id || null,
    raw: data,
  };
}

module.exports = { initiate, verify, disburse, refund, CURRENCY_MAP, COUNTRY_PAYMENT_METHODS };
