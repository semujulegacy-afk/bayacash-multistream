// routes/subscriptions.js
//
// Recurring/monthly tips. Card-only in v1 (Stripe) — see
// services/subscriptions.js for why. A fan starts a subscription here, is
// redirected to Stripe Checkout to enter card details, and everything after
// that (activation, recurring charges, failures, cancellation from Stripe's
// side) arrives as webhooks — see the '/stripe' handler in routes/webhooks.js.
//
// The public subscription_id (sub_xxx) doubles as the fan's cancel-link
// secret, same pattern as creators.widget_token — it's emailed/shown to the
// fan once at checkout success and isn't guessable, but isn't a JWT either;
// don't treat it as an auth token for anything beyond "cancel this one
// subscription".

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();

const db = require('../services/db');
const subscriptionsService = require('../services/subscriptions');
const fraudCheck = require('../services/fraudCheck');
const { quoteInbound, isValidAmount } = require('../services/feeEngine');
const { sanitizeString, validateUsername } = require('../middleware/validate');
const verifyToken = require('../middleware/auth');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LEN = 254;
const MAX_NAME_LEN = 60;

const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/subscriptions — fan starts a new monthly subscription
// Body: { username, amount, fanEmail, fanName?, successUrl, cancelUrl }
//
// `amount` is what the creator is meant to receive per period *before* the
// platform cut — same semantics as a one-off tip's `amount` field — not the
// card price. The actual Stripe subscription price (total_charge) is the
// grossed-up figure from feeEngine.quoteInbound(), same math as one-off tips,
// computed once here and then fixed for the life of the subscription.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/', asyncHandler(async (req, res) => {
  const { username, amount, successUrl, cancelUrl } = req.body;
  let { fanEmail, fanName } = req.body;

  if (!username) {
    return res.status(400).json({ success: false, message: 'username is required.' });
  }
  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Invalid creator.' });
  }

  if (!isValidAmount(amount)) {
    return res.status(400).json({ success: false, message: 'Invalid amount.' });
  }

  fanEmail = sanitizeString(fanEmail, MAX_EMAIL_LEN);
  if (!fanEmail || !EMAIL_RE.test(fanEmail)) {
    return res.status(400).json({ success: false, message: 'A valid fanEmail is required — Stripe needs it to bill the subscription.' });
  }
  fanName = sanitizeString(fanName, MAX_NAME_LEN);

  if (!successUrl || !cancelUrl || !/^https?:\/\//.test(successUrl) || !/^https?:\/\//.test(cancelUrl)) {
    return res.status(400).json({
      success: false,
      message: 'successUrl and cancelUrl are required and must be full http(s) URLs — Stripe Checkout redirects the fan there.',
    });
  }

  // Same velocity/fraud gate one-off tips run through (services/fraudCheck.js)
  // — a recurring subscription is still money moving on a fan's say-so, and
  // the same abuse patterns (card testing, rapid-fire fake signups) apply.
  const velocity = await fraudCheck.checkVelocity({
    ip: req.ip,
    payerEmail: fanEmail,
    payerPhone: null,
    creatorUsername: username,
    amount,
    currency: creator.currency,
    paymentMethod: 'CARD',
  });
  if (!velocity.allow) {
    console.warn(`[fraud] Blocked subscription create for @${username} from ${req.ip}: ${velocity.reason}`);
    return res.status(429).json({
      success: false,
      message: 'This request could not be processed right now. Please try again later.',
    });
  }

  let quote;
  try {
    quote = quoteInbound(amount, 'stripe', creator.currency);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const subscriptionId = `sub_${uuidv4()}`;

  await db.createSubscription(username, {
    subscriptionId,
    fanEmail,
    fanName,
    currency: creator.currency,
    tipAmount: quote.tipAmount,
    networkFee: quote.networkFee,
    totalCharge: quote.totalCharge,
    platformFee: quote.platformFee,
    creatorReceives: quote.creatorReceives,
  });

  let session;
  try {
    session = await subscriptionsService.createCheckoutSession({
      creatorUsername: username,
      totalCharge: quote.totalCharge,
      currency: creator.currency,
      fanEmail,
      subscriptionId,
      successUrl,
      cancelUrl,
    });
  } catch (err) {
    console.error(`[subscriptions] Failed to create Checkout Session for ${subscriptionId}:`, err.message);
    return res.status(502).json({ success: false, message: 'Could not start checkout with the payment provider. Please try again.' });
  }

  await db.setSubscriptionCheckoutSession(subscriptionId, session.checkoutSessionId);

  return res.status(200).json({
    success: true,
    subscriptionId,
    checkoutUrl: session.checkoutUrl,
    monthlyCharge: quote.totalCharge,
    currency: creator.currency,
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/subscriptions/:username — creator dashboard: active subscribers
// Requires the creator's own JWT — this is earnings/subscriber data, not
// public like a tip goal or leaderboard.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:username', verifyToken, validateUsername, asyncHandler(async (req, res) => {
  if (req.user.username !== req.params.username) {
    return res.status(403).json({ success: false, message: 'You can only view your own subscribers.' });
  }

  const subs = await db.listActiveSubscriptionsForCreator(req.params.username);
  const mrr = subs
    .filter(s => s.status === 'active')
    .reduce((sum, s) => sum + Number(s.creatorReceives), 0);

  return res.status(200).json({
    success: true,
    count: subs.length,
    monthlyRecurringRevenue: mrr.toFixed(2),
    subscribers: subs.map(s => ({
      subscriptionId: s.subscriptionId,
      fanEmail: s.fanEmail,
      fanName: s.fanName,
      status: s.status,
      currency: s.currency,
      creatorReceives: s.creatorReceives,
      currentPeriodEnd: s.currentPeriodEnd,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
      createdAt: s.createdAt,
    })),
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/subscriptions/:username/:subscriptionId/charges — creator dashboard detail view
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:username/:subscriptionId/charges', verifyToken, validateUsername, asyncHandler(async (req, res) => {
  if (req.user.username !== req.params.username) {
    return res.status(403).json({ success: false, message: 'You can only view your own subscribers.' });
  }
  const sub = await db.getSubscriptionById(req.params.subscriptionId);
  if (!sub || sub.creatorUsername !== req.params.username) {
    return res.status(404).json({ success: false, message: 'Subscription not found.' });
  }
  const charges = await db.listChargesForSubscription(sub.id);
  return res.status(200).json({ success: true, charges });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/subscriptions/:subscriptionId/cancel — fan-facing cancel link
// Body: { atPeriodEnd?: boolean } — defaults to false (cancel immediately).
// No JWT required by design: the subscriptionId itself is the unguessable
// secret (see file header) — this mirrors how a Stripe customer portal link
// or an unsubscribe link works, not a general-purpose authenticated endpoint.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/:subscriptionId/cancel', asyncHandler(async (req, res) => {
  const { subscriptionId } = req.params;
  const atPeriodEnd = req.body?.atPeriodEnd === true;

  const sub = await db.getSubscriptionById(subscriptionId);
  if (!sub) {
    return res.status(404).json({ success: false, message: 'Subscription not found.' });
  }
  if (sub.status === 'cancelled') {
    return res.status(200).json({ success: true, message: 'Already cancelled.' });
  }
  if (!sub.providerSubscriptionId) {
    return res.status(409).json({ success: false, message: 'This subscription never finished checkout — nothing to cancel.' });
  }

  try {
    await subscriptionsService.cancelSubscription(sub.providerSubscriptionId, atPeriodEnd);
  } catch (err) {
    console.error(`[subscriptions] Failed to cancel ${subscriptionId} with Stripe:`, err.message);
    return res.status(502).json({ success: false, message: 'Could not reach the payment provider to cancel. Please try again.' });
  }

  if (atPeriodEnd) {
    await db.setSubscriptionCancelAtPeriodEnd(subscriptionId, true);
    return res.status(200).json({
      success: true,
      message: `Cancelled — you won't be charged again. Access continues until ${sub.currentPeriodEnd || 'the end of the current period'}.`,
    });
  }

  // Immediate cancellation still gets confirmed for real by
  // customer.subscription.deleted (routes/webhooks.js) — that's the
  // authoritative status flip to 'cancelled'. This response is just the
  // fan-facing confirmation that the request was accepted.
  return res.status(200).json({ success: true, message: 'Cancelled immediately — you will not be charged again.' });
}));

module.exports = router;
