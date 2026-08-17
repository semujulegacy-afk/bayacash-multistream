// services/providers/stripe.js
//
// Stripe — global card payments fallback for any country/currency.
// Docs: https://stripe.com/docs/api/payment_intents
//
// Real integration steps:
//   1. npm install stripe (already done)
//   2. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in .env
//   3. On your frontend, use Stripe Elements / PaymentElement with the
//      client_secret from the paymentIntent to confirm the payment.
//   4. Handle `payment_intent.succeeded` webhook in routes/webhooks.js
//      (already wired) — that's what actually credits the creator balance.

const Decimal = require('decimal.js');

// Initialize the Stripe client once at module load, not on every request.
// STRIPE_SECRET_KEY is required — there is no simulated/sandbox fallback.
// A missing key throws immediately on first use rather than silently
// faking a successful payment intent (which would leave a fan's checkout
// stuck forever waiting on a webhook that can never arrive).
let stripe = null;
try {
  const Stripe = require('stripe');
  if (process.env.STRIPE_SECRET_KEY) {
    stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  }
} catch (err) {
  console.error('[stripe] Failed to load stripe package:', err.message);
}

function requireStripe() {
  if (!stripe) {
    throw new Error(
      'STRIPE_SECRET_KEY is not configured. Card payments cannot be processed until it is set in .env.'
    );
  }
  return stripe;
}

// Stripe expects amounts in the smallest currency unit (e.g. cents for USD).
// BUT zero-decimal currencies (UGX, KES, JPY, etc.) must be passed as-is —
// multiplying by 100 would charge 100x the intended amount.
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG',
  'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
  // East Africa — directly relevant to BayaCash creators:
  'KES', 'TZS',
]);

function toStripeAmount(tipAmount, currency) {
  const d = new Decimal(tipAmount);
  if (ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase())) {
    // No subunits — pass the whole number as-is.
    return d.toDecimalPlaces(0).toNumber();
  }
  // Standard: multiply by 100, round to avoid float precision artifacts.
  return d.times(100).toDecimalPlaces(0).toNumber();
}

/**
 * Initiate a Stripe PaymentIntent.
 * @param {object} params
 * @param {object} params.creator
 * @param {string} params.tipAmount - gross amount as decimal string
 * @param {string} params.currency
 * @param {string} [params.payerEmail]
 * @param {string} params.txId
 * @returns {Promise<{ providerRef: string, status: string, redirectUrl: null, clientSecret: string, raw: any }>}
 */
async function initiate({ creator, tipAmount, currency, payerEmail, txId }) {
  const stripeClient = requireStripe();
  const amountInSubunits = toStripeAmount(tipAmount, currency);

  const paymentIntent = await stripeClient.paymentIntents.create({
    amount: amountInSubunits,
    currency: currency.toLowerCase(),
    receipt_email: payerEmail || undefined,
    metadata: { creatorUsername: creator.username, txId },
    automatic_payment_methods: { enabled: true },
  }, {
    // Mirrors services/payouts.js's stripePayout() — the app-level
    // Idempotency-Key header check in routes/checkout.js already prevents a
    // fan-triggered retry from reaching this point twice, but pinning the
    // Stripe-level idempotency key to our own txId is cheap defense in
    // depth: it guarantees a raw double-call to initiate() for the same
    // transaction (e.g. a bug elsewhere, a retried job) can never create
    // two PaymentIntents for one tip, without relying on that upstream
    // check being correct in every future call site.
    idempotencyKey: txId,
  });

  return {
    providerRef: paymentIntent.id,
    // PaymentIntents start as 'requires_payment_method' — actual confirmation
    // happens client-side via Stripe Elements, then webhook confirms success.
    status: paymentIntent.status === 'succeeded' ? 'success' : 'pending',
    redirectUrl: null,
    clientSecret: paymentIntent.client_secret, // Pass to frontend for Stripe Elements
    raw: paymentIntent,
  };
}

/**
 * Retrieve and check the status of a PaymentIntent.
 * Used as a fallback — prefer webhook confirmation for reliability.
 */
async function verify(paymentIntentId) {
  const stripeClient = requireStripe();
  const intent = await stripeClient.paymentIntents.retrieve(paymentIntentId);
  return {
    status: intent.status === 'succeeded' ? 'success' : intent.status,
    raw: intent,
  };
}

/**
 * Refund a completed charge. Used by services/refunds.js (fan-tip refunds),
 * NOT by the dispute clawback path — a dispute is the fan/bank initiating a
 * chargeback, which Stripe resolves on its own; this is for admin-initiated
 * refunds on a tip that was never disputed.
 *
 * @param {string} providerRef - the PaymentIntent ID (transactions.provider_ref)
 * @param {string} amount - decimal string, the amount to refund (fan-facing)
 * @param {string} currency
 * @returns {{ success: true, providerRefundId: string, raw: object }}
 */
async function refund(providerRef, amount, currency) {
  const stripeClient = requireStripe();
  const refundObj = await stripeClient.refunds.create({
    payment_intent: providerRef,
    amount: toStripeAmount(amount, currency),
  });
  return {
    success: refundObj.status === 'succeeded' || refundObj.status === 'pending',
    providerRefundId: refundObj.id,
    raw: refundObj,
  };
}

module.exports = { initiate, verify, refund, toStripeAmount };
