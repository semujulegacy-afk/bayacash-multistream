// tests/subscriptions.test.js
//
// Covers services/subscriptions.js — the Stripe Checkout (subscription mode)
// wrapper behind recurring/monthly tips (schema_subscriptions_migration.sql).
//
// This project has no DB-mocking harness and no real Stripe credentials in
// CI, so the raw 'stripe' package is substituted via require.cache before
// services/subscriptions.js is loaded — same convention as
// tests/reconciliation.test.js substituting provider modules. No real
// network call is ever made.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const stripePkgPath = require.resolve('stripe');
const subscriptionsPath = require.resolve('../services/subscriptions');
const stripeProviderPath = require.resolve('../services/providers/stripe');

/**
 * Loads services/subscriptions.js fresh with the 'stripe' package replaced
 * by a fake constructor, and STRIPE_SECRET_KEY temporarily set (or removed).
 * Also busts services/providers/stripe.js's cache since it independently
 * requires 'stripe' at module load and services/subscriptions.js imports
 * toStripeAmount from it.
 */
function withStubbedStripe({ apiKey, fakeStripeInstance }, fn) {
  const savedKey = process.env.STRIPE_SECRET_KEY;
  const savedStripePkg = require.cache[stripePkgPath];
  const savedSubscriptions = require.cache[subscriptionsPath];
  const savedProvider = require.cache[stripeProviderPath];

  if (apiKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = apiKey;

  delete require.cache[subscriptionsPath];
  delete require.cache[stripeProviderPath];

  const FakeStripeConstructor = function () { return fakeStripeInstance; };
  require.cache[stripePkgPath] = {
    id: stripePkgPath, filename: stripePkgPath, loaded: true,
    exports: FakeStripeConstructor,
  };

  return Promise.resolve()
    .then(() => fn(require(subscriptionsPath)))
    .finally(() => {
      if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = savedKey;

      if (savedStripePkg) require.cache[stripePkgPath] = savedStripePkg;
      else delete require.cache[stripePkgPath];

      delete require.cache[subscriptionsPath];
      delete require.cache[stripeProviderPath];
      if (savedSubscriptions) require.cache[subscriptionsPath] = savedSubscriptions;
      if (savedProvider) require.cache[stripeProviderPath] = savedProvider;
    });
}

describe('createCheckoutSession()', () => {
  test('missing STRIPE_SECRET_KEY throws a clear config error, not a raw SDK error', async () => {
    await withStubbedStripe({ apiKey: undefined, fakeStripeInstance: {} }, async (subs) => {
      await assert.rejects(
        () => subs.createCheckoutSession({
          creatorUsername: 'alice', totalCharge: '10.00', currency: 'USD',
          fanEmail: 'fan@example.com', subscriptionId: 'sub_123',
          successUrl: 'https://x.test/ok', cancelUrl: 'https://x.test/no',
        }),
        /STRIPE_SECRET_KEY is not configured/
      );
    });
  });

  test('sends mode:subscription, monthly recurring, and a fixed price_data amount', async () => {
    let capturedArgs = null;
    let capturedOpts = null;
    const fake = {
      checkout: {
        sessions: {
          create: async (args, opts) => {
            capturedArgs = args;
            capturedOpts = opts;
            return { id: 'cs_test_123', url: 'https://checkout.stripe.com/cs_test_123' };
          },
        },
      },
    };

    await withStubbedStripe({ apiKey: 'sk_test_fake', fakeStripeInstance: fake }, async (subs) => {
      const result = await subs.createCheckoutSession({
        creatorUsername: 'alice', totalCharge: '10.00', currency: 'USD',
        fanEmail: 'fan@example.com', subscriptionId: 'sub_abc',
        successUrl: 'https://x.test/ok', cancelUrl: 'https://x.test/no',
      });

      assert.equal(result.checkoutSessionId, 'cs_test_123');
      assert.equal(result.checkoutUrl, 'https://checkout.stripe.com/cs_test_123');

      assert.equal(capturedArgs.mode, 'subscription');
      assert.equal(capturedArgs.client_reference_id, 'sub_abc');
      assert.equal(capturedArgs.customer_email, 'fan@example.com');
      assert.equal(capturedArgs.line_items[0].price_data.recurring.interval, 'month');
      assert.equal(capturedArgs.line_items[0].price_data.currency, 'usd');
      // USD is not zero-decimal — 10.00 → 1000 cents
      assert.equal(capturedArgs.line_items[0].price_data.unit_amount, 1000);
      assert.equal(capturedArgs.subscription_data.metadata.subscriptionId, 'sub_abc');
      // Idempotency pinned to our own subscription ID, not left to the SDK default
      assert.equal(capturedOpts.idempotencyKey, 'sub-checkout-sub_abc');
    });
  });

  test('zero-decimal currency (e.g. UGX) is passed as a whole number, not ×100', async () => {
    let capturedArgs = null;
    const fake = {
      checkout: {
        sessions: {
          create: async (args) => {
            capturedArgs = args;
            return { id: 'cs_test_ugx', url: 'https://checkout.stripe.com/cs_test_ugx' };
          },
        },
      },
    };

    await withStubbedStripe({ apiKey: 'sk_test_fake', fakeStripeInstance: fake }, async (subs) => {
      await subs.createCheckoutSession({
        creatorUsername: 'bob', totalCharge: '25000', currency: 'UGX',
        fanEmail: 'fan@example.com', subscriptionId: 'sub_ugx',
        successUrl: 'https://x.test/ok', cancelUrl: 'https://x.test/no',
      });
      assert.equal(capturedArgs.line_items[0].price_data.unit_amount, 25000);
      assert.equal(capturedArgs.line_items[0].price_data.currency, 'ugx');
    });
  });
});

describe('cancelSubscription()', () => {
  test('atPeriodEnd:true calls subscriptions.update with cancel_at_period_end, not an immediate cancel', async () => {
    let updateCalledWith = null;
    let cancelCalled = false;
    const fake = {
      subscriptions: {
        update: async (id, body) => { updateCalledWith = { id, body }; return { id }; },
        cancel: async () => { cancelCalled = true; },
      },
    };

    await withStubbedStripe({ apiKey: 'sk_test_fake', fakeStripeInstance: fake }, async (subs) => {
      await subs.cancelSubscription('sub_stripe_123', true);
      assert.deepEqual(updateCalledWith, { id: 'sub_stripe_123', body: { cancel_at_period_end: true } });
      assert.equal(cancelCalled, false);
    });
  });

  test('atPeriodEnd:false (default) cancels immediately via subscriptions.cancel', async () => {
    let cancelCalledWith = null;
    let updateCalled = false;
    const fake = {
      subscriptions: {
        update: async () => { updateCalled = true; },
        cancel: async (id) => { cancelCalledWith = id; return { id }; },
      },
    };

    await withStubbedStripe({ apiKey: 'sk_test_fake', fakeStripeInstance: fake }, async (subs) => {
      await subs.cancelSubscription('sub_stripe_456');
      assert.equal(cancelCalledWith, 'sub_stripe_456');
      assert.equal(updateCalled, false);
    });
  });
});
