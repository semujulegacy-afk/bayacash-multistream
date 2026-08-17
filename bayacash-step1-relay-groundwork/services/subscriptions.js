// services/subscriptions.js
//
// Recurring/monthly tips — Stripe only. Card rails are the only ones with a
// stored-auth mechanism (a Stripe Customer + attached payment method) that
// lets us charge a fan again next month without them present again; mobile
// money, Pix, and crypto have no equivalent here, so they stay one-off-only
// for now.
//
// Uses Stripe Checkout in `mode: 'subscription'` rather than hand-rolling
// PaymentIntents + a recurring-charge scheduler ourselves — Stripe owns the
// billing cycle, retry logic (Smart Retries), proration, and PCI scope; we
// just react to its webhooks (see routes/webhooks.js).
//
// REQUIRED env var: STRIPE_SECRET_KEY (same as services/providers/stripe.js).

const { toStripeAmount } = require('./providers/stripe');

let stripe = null;
try {
  const Stripe = require('stripe');
  if (process.env.STRIPE_SECRET_KEY) {
    stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  }
} catch (err) {
  console.error('[subscriptions] Failed to load stripe package:', err.message);
}

function requireStripe() {
  if (!stripe) {
    throw new Error(
      'STRIPE_SECRET_KEY is not configured. Recurring tips cannot be processed until it is set in .env.'
    );
  }
  return stripe;
}

/**
 * Creates a Stripe Checkout Session in subscription mode for a fixed
 * recurring price (price_data — no pre-created Stripe Price object needed,
 * since the amount is set per-creator per-subscription, not from a fixed
 * catalog).
 *
 * @param {object} params
 * @param {string} params.creatorUsername
 * @param {string} params.totalCharge - fixed monthly price, in the creator's own ledger currency (decimal string)
 * @param {string} params.currency
 * @param {string} params.fanEmail
 * @param {string} params.subscriptionId - our own sub_xxx public ID, passed through as metadata/client_reference_id so webhooks can link back
 * @param {string} params.successUrl
 * @param {string} params.cancelUrl
 * @returns {Promise<{ checkoutSessionId: string, checkoutUrl: string }>}
 */
async function createCheckoutSession({
  creatorUsername, totalCharge, currency, fanEmail, subscriptionId, successUrl, cancelUrl,
}) {
  const stripeClient = requireStripe();
  const amountInSubunits = toStripeAmount(totalCharge, currency);

  const session = await stripeClient.checkout.sessions.create({
    mode: 'subscription',
    customer_email: fanEmail,
    client_reference_id: subscriptionId,
    line_items: [{
      price_data: {
        currency: currency.toLowerCase(),
        unit_amount: amountInSubunits,
        recurring: { interval: 'month' },
        product_data: {
          name: `Monthly support for @${creatorUsername}`,
        },
      },
      quantity: 1,
    }],
    subscription_data: {
      metadata: { subscriptionId, creatorUsername },
    },
    metadata: { subscriptionId, creatorUsername },
    success_url: successUrl,
    cancel_url: cancelUrl,
  }, {
    // Pins the Stripe-level idempotency key to our own subscriptionId so a
    // retried request from the frontend (double-tap, client retry after a
    // dropped response) can never create two Checkout Sessions — and
    // therefore never two live Stripe subscriptions — for one sub_xxx row.
    idempotencyKey: `sub-checkout-${subscriptionId}`,
  });

  return { checkoutSessionId: session.id, checkoutUrl: session.url };
}

/**
 * Cancels a Stripe subscription.
 * @param {string} providerSubscriptionId
 * @param {boolean} atPeriodEnd - true: let the current paid period run out (fan keeps access until then); false: cancel immediately, no further charges or access
 */
async function cancelSubscription(providerSubscriptionId, atPeriodEnd = false) {
  const stripeClient = requireStripe();
  if (atPeriodEnd) {
    return stripeClient.subscriptions.update(providerSubscriptionId, { cancel_at_period_end: true });
  }
  return stripeClient.subscriptions.cancel(providerSubscriptionId);
}

module.exports = { createCheckoutSession, cancelSubscription };
