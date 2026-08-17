// services/platformSubscriptions.js
//
// Creator-to-BayaCash billing for the multistream relay's paid tier — NOT
// fan-to-creator money (that's services/subscriptions.js). A creator pays
// BayaCash $17/month (flat, USD, same price for every creator regardless
// of their own ledger currency — this is a platform feature fee, not a
// tip) for access to the multistream relay. See
// schema_relay_destinations_migration.sql for why this is a separate
// table from `subscriptions`.
//
// Uses Stripe Checkout in `mode: 'subscription'`, same reasoning as
// services/subscriptions.js: Stripe owns the billing cycle, retry logic,
// and PCI scope; we just react to its webhooks (routes/webhooks.js).
// Cancellation reuses services/subscriptions.js's cancelSubscription() —
// cancelling a Stripe subscription is identical regardless of which of our
// own tables the row lives in.
//
// REQUIRED env var: STRIPE_SECRET_KEY (same as services/providers/stripe.js).

const { toStripeAmount } = require('./providers/stripe');
const { cancelSubscription } = require('./subscriptions');

let stripe = null;
try {
  const Stripe = require('stripe');
  if (process.env.STRIPE_SECRET_KEY) {
    stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  }
} catch (err) {
  console.error('[platformSubscriptions] Failed to load stripe package:', err.message);
}

function requireStripe() {
  if (!stripe) {
    throw new Error(
      'STRIPE_SECRET_KEY is not configured. The multistream subscription cannot be processed until it is set in .env.'
    );
  }
  return stripe;
}

// Flat USD price for the multistream tier. Overridable via env for
// pricing experiments/regional adjustments without a code change — falls
// back to the $17/mo the blueprint specifies.
const MULTISTREAM_PRICE_USD = process.env.MULTISTREAM_TIER_PRICE_USD || '17.00';

/**
 * Creates a Stripe Checkout Session in subscription mode for the flat
 * multistream tier price.
 *
 * @param {object} params
 * @param {string} params.creatorUsername
 * @param {string} params.creatorEmail
 * @param {string} params.successUrl
 * @param {string} params.cancelUrl
 * @returns {Promise<{ checkoutSessionId: string, checkoutUrl: string }>}
 */
async function createCheckoutSession({ creatorUsername, creatorEmail, successUrl, cancelUrl }) {
  const stripeClient = requireStripe();
  const amountInSubunits = toStripeAmount(MULTISTREAM_PRICE_USD, 'USD');

  const session = await stripeClient.checkout.sessions.create({
    mode: 'subscription',
    customer_email: creatorEmail,
    client_reference_id: creatorUsername,
    line_items: [{
      price_data: {
        currency: 'usd',
        unit_amount: amountInSubunits,
        recurring: { interval: 'month' },
        product_data: {
          name: 'BayaCash Multistream',
          description: 'Relay your stream to unlimited destinations at once.',
        },
      },
      quantity: 1,
    }],
    subscription_data: {
      metadata: { type: 'platform_subscription', tier: 'multistream', creatorUsername },
    },
    metadata: { type: 'platform_subscription', tier: 'multistream', creatorUsername },
    success_url: successUrl,
    cancel_url: cancelUrl,
  }, {
    // Pins the Stripe-level idempotency key to the creator's own username
    // so a retried request from the frontend can never create two live
    // Stripe subscriptions for one creator — same reasoning as
    // services/subscriptions.js's per-subscriptionId idempotency key.
    idempotencyKey: `platform-sub-checkout-${creatorUsername}`,
  });

  return { checkoutSessionId: session.id, checkoutUrl: session.url };
}

module.exports = { createCheckoutSession, cancelSubscription, MULTISTREAM_PRICE_USD };
