// routes/checkout.js

const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();

const db = require('../services/db');
const { resolveProvider, getSupportedMethods } = require('../services/providerRouter');
const { quoteInbound, splitInboundQuote, isValidAmount } = require('../services/feeEngine');
const {
  validateUsername, validateTipRequest, validateQuoteRequest,
  validateCoStreamSlug, validateSplitPercent, sanitizeShippingAddress,
} = require('../middleware/validate');
const verifyToken = require('../middleware/auth');
const { optionalFanAuth } = require('../middleware/fanAuth');
const nowpaymentsProvider = require('../services/providers/nowpayments');
const giftCatalog = require('../services/giftCatalog');
const digitalProducts = require('../services/digitalProducts');
const fraudCheck = require('../services/fraudCheck');
const fx = require('../services/fx');
const { currencyForCountry } = require('../services/countryCurrency');
const fanCredit = require('../services/fanCredit');
const { creditCreatorIfNeeded } = require('./webhooks');

/**
 * Resolves the authoritative tip amount for a request that may include a
 * giftId OR a productId (never both — validateTipRequest should reject
 * that combination upstream, but this function checks giftId first
 * defensively). If either is present, the server-computed price ALWAYS
 * wins — whatever `amount` the client sent is ignored for pricing
 * purposes.
 *
 * Digital product purchases (services/digitalProducts.js) reuse this same
 * function and the same downstream feeEngine/providerRouter pipeline as
 * gifts and plain tips — a purchase is just a "tip" row carrying
 * product_id/product_name/product_type instead of gift_id/gift_name (see
 * schema_digital_products_migration.sql). Unlike gifts, a product's price
 * is NOT re-priced into the creator's ledger currency here — it's already
 * stored in whatever currency the creator listed it in, and that IS the
 * creator's ledger currency by convention (routes/products.js enforces
 * this isn't a second currency to reconcile).
 *
 * @returns {Promise<{ amount: string, giftId: string|null, giftName: string|null, productId: string|null, productName: string|null, productType: string|null } | { error: string }>}
 */
async function resolveTipAmount({ giftId, productId, amount, currency }) {
  if (giftId) {
    const gift = giftCatalog.getGiftDefinition(giftId);
    if (!gift) {
      return { error: `Unknown gift: ${giftId}` };
    }
    const price = await giftCatalog.getGiftPrice(giftId, currency);
    return { amount: price, giftId, giftName: gift.name, productId: null, productName: null, productType: null };
  }
  if (productId) {
    const resolved = await digitalProducts.resolvePurchaseAmount(productId);
    if (resolved.error) {
      return { error: resolved.error };
    }
    return {
      amount: resolved.amount,
      giftId: null, giftName: null,
      productId: resolved.productDbId,
      productName: resolved.productName,
      productType: resolved.productType,
      requiresShipping: resolved.requiresShipping,
      shippingFee: resolved.shippingFee,
    };
  }
  return { amount, giftId: null, giftName: null, productId: null, productName: null, productType: null, requiresShipping: false, shippingFee: null };
}

/**
 * Determines the fan's currency for this checkout, from an explicit
 * `country` the fan selected on the checkout page (see countryCurrency.js).
 * Falls back to the creator's own currency — the original, pre-fan-currency
 * behavior — whenever no country was sent or it isn't one we have a
 * currency mapping for, so older clients/integrations that don't send
 * `country` keep working exactly as before.
 */
function resolveFanCurrency({ country, creatorCurrency }) {
  return currencyForCountry(country) || creatorCurrency;
}

/**
 * Converts a creator-currency quote into what the fan is actually charged.
 * The ledger (tipAmount/networkFee/platformFee/creatorReceives) stays in
 * the creator's currency exactly as before — every downstream consumer
 * (webhooks, holdRelease, notifier, admin) keeps working unmodified. Only
 * the fan-facing display/charge numbers returned here are converted.
 *
 * If live FX conversion isn't available (API down, unsupported currency
 * pair), falls back to charging in the creator's currency rather than
 * failing the tip outright — same fail-open philosophy as giftCatalog's
 * own FX fallback.
 *
 * @returns {Promise<{ fanCurrency: string, fanTipAmount: string, fanNetworkFee: string, fanTotalCharge: string, fxFallback: boolean }>}
 */
async function resolveFanCharge({ quote, creatorCurrency, fanCurrency }) {
  if (fanCurrency === creatorCurrency) {
    return {
      fanCurrency:    creatorCurrency,
      fanTipAmount:   quote.tipAmount,
      fanNetworkFee:  quote.networkFee,
      fanTotalCharge: quote.totalCharge,
      fxFallback: false,
    };
  }
  try {
    const [tipAmount, networkFee, totalCharge] = await Promise.all([
      fx.convert(Number(quote.tipAmount), creatorCurrency, fanCurrency),
      fx.convert(Number(quote.networkFee), creatorCurrency, fanCurrency),
      fx.convert(Number(quote.totalCharge), creatorCurrency, fanCurrency),
    ]);
    return {
      fanCurrency,
      fanTipAmount:   tipAmount.toFixed(2),
      fanNetworkFee:  networkFee.toFixed(2),
      fanTotalCharge: totalCharge.toFixed(2),
      fxFallback: false,
    };
  } catch (err) {
    console.error(`[checkout] FX conversion failed for ${creatorCurrency}→${fanCurrency} (${err.message}) — charging in creator's currency instead`);
    return {
      fanCurrency:    creatorCurrency,
      fanTipAmount:   quote.tipAmount,
      fanNetworkFee:  quote.networkFee,
      fanTotalCharge: quote.totalCharge,
      fxFallback: true,
    };
  }
}

// Wraps async route handlers so thrown errors reach the global error handler.
// Without this, an unhandled promise rejection in Express 5 may or may not
// propagate correctly depending on the version — this makes it explicit.
const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 1: Creator profile + supported payment methods
// GET /api/checkout/config/:username
// ─────────────────────────────────────────────────────────────────────────────
router.get('/config/:username', validateUsername, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.params.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator profile not found.' });
  }

  // ?country=GH recomputes supportedMethods for the FAN's country instead
  // of the creator's — the fan is the one paying, so they need to see the
  // rails that actually work for them (e.g. PIX for a Brazilian fan tipping
  // a Ugandan creator, not Uganda's mobile money options). Falls back to
  // the creator's own country — the original behavior — when no country is
  // given, which is exactly right for the initial page load before the fan
  // has picked anything.
  const methodsCountry = req.query.country || creator.country;

  res.status(200).json({
    success: true,
    username: creator.username,
    region: creator.region,
    currency: creator.currency,
    country: creator.country,
    // Public profile (schema_creator_profile_migration.sql) — all
    // nullable, checkout.html falls back to @username and the
    // letter-avatar when unset.
    displayName: creator.displayName,
    bio: creator.bio,
    avatarUrl: creator.avatarUrl,
    supportedMethods: getSupportedMethods(methodsCountry),
    // Publishable key only — safe to expose client-side by design. Used by
    // checkout.html to initialize Stripe.js and mount a real card Element
    // when the fan picks CARD, instead of only creating a PaymentIntent
    // server-side with nothing on the frontend to actually confirm it.
    stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 1a: Gift catalog, priced for this creator's currency
// GET /api/checkout/gifts/:username
//
// checkout.html fetches this in boot() and uses g.price straight from the
// response — it does NOT maintain its own copy of the catalog client-side.
// This is what closes the gap that used to let a tampered price reach
// /process-tip: the price a fan sees is the exact price the server will
// enforce, computed by the same services/giftCatalog.js code /quote and
// /process-tip use.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/gifts/:username', validateUsername, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.params.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator profile not found.' });
  }

  // ?country=GH lets the fan see gift prices in their own currency before
  // they've picked a payment method — falls back to the creator's currency
  // (the original behavior) if no country is given or it's unrecognized.
  const displayCurrency = resolveFanCurrency({ country: req.query.country, creatorCurrency: creator.currency });

  res.status(200).json({
    success:  true,
    currency: displayCurrency,
    gifts:    await giftCatalog.listGifts(displayCurrency),
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 1b: Supported crypto coins — populates the coin picker on checkout.html
// GET /api/checkout/crypto-currencies
// ─────────────────────────────────────────────────────────────────────────────
router.get('/crypto-currencies', asyncHandler(async (req, res) => {
  try {
    const coins = await nowpaymentsProvider.listCurrencies();
    res.status(200).json({ success: true, coins });
  } catch (err) {
    console.error('[checkout/crypto-currencies] Error:', err.message);
    res.status(502).json({ success: false, message: 'Could not load supported coins right now.' });
  }
}));

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 2: Fee quote — call this BEFORE /process-tip
// POST /api/checkout/quote
// Body: { username, amount, paymentMethod }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/quote', validateQuoteRequest, asyncHandler(async (req, res) => {
  const { username, amount, paymentMethod, giftId, productId, country } = req.body;

  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator profile not found.' });
  }

  // If a giftId or productId was sent, the real price comes from
  // services/giftCatalog.js or services/digitalProducts.js, not from
  // `amount` — see resolveTipAmount() above.
  const resolved = await resolveTipAmount({ giftId, productId, amount, currency: creator.currency });
  if (resolved.error) {
    return res.status(400).json({ success: false, message: resolved.error });
  }

  // Route by the FAN's country when they've selected one (they're the one
  // paying, so they need a rail that works for them) — falls back to the
  // creator's country, the original behavior, if no country was sent.
  const providerCountry = country || creator.country;

  let provider;
  try {
    provider = resolveProvider({ country: providerCountry, paymentMethod });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  let quote;
  try {
    quote = quoteInbound(resolved.amount, provider.name, creator.currency);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const fanCurrency = resolveFanCurrency({ country, creatorCurrency: creator.currency });
  const fanCharge = await resolveFanCharge({ quote, creatorCurrency: creator.currency, fanCurrency });

  return res.status(200).json({
    success: true,
    currency: creator.currency,
    paymentMethod,
    providerName: provider.name,
    giftId:          resolved.giftId,
    giftName:        resolved.giftName,
    productId:       resolved.productId,
    productName:     resolved.productName,
    productType:     resolved.productType,
    // PHYSICAL only — null for every other purchase. shippingFee is
    // already folded into tipAmount/quote above (see resolveTipAmount);
    // this is purely so checkout.html can show "$20.00 + $5.00 shipping"
    // as two lines instead of one opaque total.
    requiresShipping: resolved.requiresShipping || false,
    shippingFee:      resolved.shippingFee || null,
    tipAmount:       quote.tipAmount,
    networkFee:      quote.networkFee,
    totalCharge:     quote.totalCharge,
    platformFee:     quote.platformFee,
    creatorReceives: quote.creatorReceives,
    feeDescription:  quote.feeDescription,
    // What the fan actually pays, in their own currency — same numbers as
    // above when no country was sent or FX wasn't available.
    fanCurrency:     fanCharge.fanCurrency,
    fanTipAmount:    fanCharge.fanTipAmount,
    fanNetworkFee:   fanCharge.fanNetworkFee,
    fanTotalCharge:  fanCharge.fanTotalCharge,
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 3: Process tip — charge the fan
// POST /api/checkout/process-tip
// Body: { username, amount, paymentMethod, payerPhone?, payerEmail? }
// Header: Idempotency-Key (REQUIRED — see note below)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/process-tip', optionalFanAuth, validateTipRequest, asyncHandler(async (req, res) => {
  const { username, amount, paymentMethod, payerPhone, payerEmail, payerName, payCurrency, giftId, productId, country } = req.body;
  const idempotencyKey = req.header('Idempotency-Key') || null;

  // Idempotency-Key used to be optional, which meant a double-tap or a
  // client-side retry without a stable key could create two separate
  // pending transactions — and, if the fan actually completed both payment
  // flows, a real double charge. It's now mandatory: the client (e.g.
  // checkout.html) must generate one stable UUID per checkout attempt and
  // resend the same value on any retry of that attempt.
  if (!idempotencyKey) {
    return res.status(400).json({
      success: false,
      message: 'Missing required Idempotency-Key header.',
    });
  }

  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Invalid creator.' });
  }

  const existing = await db.getTransactionByIdempotencyKey(idempotencyKey);
  if (existing) {
    return res.status(200).json({
      success: true,
      transactionId: existing.transactionId,
      status: existing.status,
      message: 'Duplicate request — returning existing transaction.',
    });
  }

  // SECURITY: if a giftId or productId was sent, the amount actually
  // charged comes from services/giftCatalog.js or
  // services/digitalProducts.js — the client's `amount` field is NEVER
  // trusted for pricing here, even though validateTipRequest already
  // confirmed it looks like a valid number. Without this, a tampered
  // `amount` would let a fan pay less than the real price while still
  // triggering the gift animation / receiving a purchase confirmation.
  // See schema_gift_catalog_migration.sql and
  // schema_digital_products_migration.sql for the full writeup.
  const resolved = await resolveTipAmount({ giftId, productId, amount, currency: creator.currency });
  if (resolved.error) {
    return res.status(400).json({ success: false, message: resolved.error });
  }

  // PHYSICAL product purchase — a shipping address is mandatory (nowhere
  // else in this flow ever collects one), validated the same way
  // payerEmail/payerPhone are below. This has to happen server-side, not
  // just left to the frontend form: without it, a fan could pay for a
  // physical item and leave the creator with money and no address to ship
  // to. See middleware/validate.js sanitizeShippingAddress().
  let shippingAddress = null;
  if (resolved.requiresShipping) {
    // A PHYSICAL purchase requires a logged-in fan account — unlike every
    // other purchase type, this route stops being guest-friendly here.
    // Reason: if a creator later cancels the order, the refund goes back
    // as BayaCash platform credit (see services/fanCredit.js), not a real
    // charge reversal — and a guest checkout has no account for that
    // credit to live on. Requiring the account up front avoids a stuck
    // "cancelled order, nowhere to put the money" state later.
    if (!req.fan) {
      return res.status(401).json({
        success: false,
        requiresFanAccount: true,
        message: 'Create a free account to buy physical merch — it\'s how we can credit you back if an order ever gets cancelled.',
      });
    }
    const shippingCheck = sanitizeShippingAddress(req.body.shippingAddress);
    if (!shippingCheck.ok) {
      return res.status(400).json({ success: false, message: shippingCheck.message });
    }
    shippingAddress = shippingCheck.shippingAddress;
  }

  // If a fan is logged in (optionalFanAuth above set req.fan when a valid
  // fan token was sent — never required, a missing/invalid token just
  // means "guest" and falls through unchanged), attach the tip to their
  // account and default payerEmail/payerName to the account's own values.
  // Anything the fan explicitly typed in the checkout form still wins —
  // e.g. a fan tipping on someone else's behalf can still type a
  // different payerEmail without it fighting their own account.
  let effectivePayerEmail = payerEmail || null;
  let effectivePayerName  = payerName || null;
  const fanId = req.fan ? req.fan.id : null;
  if (req.fan) {
    if (!effectivePayerEmail) effectivePayerEmail = req.fan.email;
    if (!effectivePayerName) {
      const fanRecord = await db.getFanById(req.fan.id);
      if (fanRecord && fanRecord.displayName) effectivePayerName = fanRecord.displayName;
    }
  }

  // FRAUD / VELOCITY CHECK — runs on the server-resolved amount above, not
  // the client-sent `amount` (same reason gift pricing does: never trust
  // client input for anything that gates money movement). This is checked
  // BEFORE the transaction row is created and BEFORE any provider is
  // called — a hard block here means nothing else in this route runs.
  // See services/fraudCheck.js for the actual rules; the fan only ever
  // sees a generic rate-limit-style message, never which rule fired, so a
  // real attacker can't use the error response to tune around it.
  const velocity = await fraudCheck.checkVelocity({
    ip:              req.ip,
    payerEmail:      effectivePayerEmail,
    payerPhone:      payerPhone || null,
    creatorUsername: username,
    amount:          resolved.amount,
    currency:        creator.currency,
    paymentMethod,
  });
  if (!velocity.allow) {
    console.warn(`[fraud] Blocked process-tip for @${username} from ${req.ip}: ${velocity.reason}`);
    return res.status(429).json({
      success: false,
      message: 'This request could not be processed right now. Please try again later.',
    });
  }
  if (velocity.flagged) {
    console.warn(`[fraud] Flagged (allowed) process-tip for @${username} from ${req.ip}: ${velocity.reason}`);
  }

  // Route by the FAN's country when given — they're the one paying, so
  // they need a rail that actually works for them (e.g. a Ghana fan on
  // Mobile Money needs Paystack/PawaPay-GH, regardless of where the
  // creator is). Falls back to the creator's country, the original
  // behavior, when no country is sent.
  const providerCountry = country || creator.country;

  let provider;
  try {
    provider = resolveProvider({ country: providerCountry, paymentMethod });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  // quote is computed and stored in the CREATOR's currency, unchanged from
  // before — this is the ledger: tipAmount, platformFee, creatorReceives,
  // and the hold/credit logic in routes/webhooks.js all keep working on
  // exactly the numbers they always have. Only the actual charge sent to
  // the provider is converted into the fan's currency, below.
  let quote;
  try {
    quote = quoteInbound(resolved.amount, provider.name, creator.currency);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const fanCharge = await resolveFanCharge({
    quote,
    creatorCurrency: creator.currency,
    fanCurrency: resolveFanCurrency({ country, creatorCurrency: creator.currency }),
  });

  // ── Pay with BayaCash platform credit ───────────────────────────────────
  // A logged-in fan can pay from their own balance (see
  // services/fanCredit.js — that balance can only ever have come from a
  // cancelled physical order, never a direct top-up) instead of a real
  // charge. MVP: the balance must cover the FULL charge — there's no
  // split "credit + card for the rest" path yet, so a fan whose balance
  // falls short just isn't offered this option client-side. This is a
  // read-only advisory check; the real, lock-guarded check happens in
  // fanCredit.debitForPurchase() below, after the transaction row exists.
  let payWithCredit = false;
  if (req.fan && req.body.useCredit === true) {
    const coverage = await fanCredit.checkCoverage({
      fanId: req.fan.id,
      amount: fanCharge.fanTotalCharge,
      currency: fanCharge.fanCurrency,
    });
    if (!coverage.covers) {
      return res.status(400).json({
        success: false,
        message: `Your BayaCash balance doesn't fully cover this yet — you have ${coverage.balanceInCurrency} ${fanCharge.fanCurrency} available.`,
        creditBalance: coverage.balanceInCurrency,
      });
    }
    payWithCredit = true;
  }

  const txId = `tx_${uuidv4()}`;

  try {
    await db.addTransaction({
      transactionId:   txId,
      type:            'tip',
      idempotencyKey,
      creator:         username,
      currency:        creator.currency,   // stored on tx for webhook logs/receipts
      tipAmount:       quote.tipAmount,
      networkFee:      quote.networkFee,
      totalCharged:    quote.totalCharge,
      platformFee:     quote.platformFee,
      creatorReceives: quote.creatorReceives,
      payerEmail:      effectivePayerEmail,
      payerName:       effectivePayerName, // null = shown as "Anonymous" on the leaderboard, never inferred from email
      fanId,
      paymentMethod:   paymentMethod,
      // 'platform_credit' is not a real payment rail — no provider is ever
      // called for it, see the payWithCredit branch right after this
      // insert. getHoldType() in routes/webhooks.js falls back to its
      // 'LOCAL' (7-day) default for any provider name it doesn't
      // recognize, which is what this gets — a safe, conservative choice
      // even though the money itself carries no new chargeback risk.
      provider:        payWithCredit ? 'platform_credit' : provider.name,
      providerRef:     null,
      status:          payWithCredit ? 'success' : 'pending',
      credited:        false,
      giftId:          resolved.giftId,
      giftName:        resolved.giftName,
      productId:       resolved.productId,
      productName:     resolved.productName,
      productType:     resolved.productType,
      shippingAddress,
      fanCurrency:      fanCharge.fanCurrency,
      fanTotalCharged:  fanCharge.fanTotalCharge,
    });
  } catch (err) {
    // Another request carrying the exact same Idempotency-Key header won
    // the insert race between the pre-check above and this INSERT (both
    // requests can pass the pre-check if they land close enough together
    // that neither has committed yet). db.addTransaction() tags this case
    // rather than letting the raw unique-violation reach the fan as a 500
    // — return the same "duplicate request" response the pre-check path
    // above already returns, instead of a spurious failure for a tip that
    // is, from the fan's perspective, already in flight.
    if (err.isIdempotencyConflict) {
      const winner = await db.getTransactionByIdempotencyKey(idempotencyKey);
      if (winner) {
        return res.status(200).json({
          success: true,
          transactionId: winner.transactionId,
          status: winner.status,
          message: 'Duplicate request — returning existing transaction.',
        });
      }
    }
    throw err;
  }

  if (payWithCredit) {
    const debit = await fanCredit.debitForPurchase({
      fanId: req.fan.id,
      amount: fanCharge.fanTotalCharge,
      currency: fanCharge.fanCurrency,
      reason: resolved.productId ? `product:${resolved.productId}` : `tip:@${username}`,
      sourceTransactionId: txId,
    });
    if (!debit.ok) {
      await db.updateTransaction(txId, { status: 'failed' });
      return res.status(409).json({
        success: false,
        message: 'Your balance changed before this could complete — please try again.',
      });
    }

    await creditCreatorIfNeeded(txId);

    return res.status(200).json({
      success:          true,
      transactionId:    txId,
      status:           'success',
      paidWithCredit:   true,
      remainingCreditBalance: debit.newBalanceUgx,
      giftId:           resolved.giftId,
      giftName:         resolved.giftName,
      productId:        resolved.productId,
      productName:      resolved.productName,
      productType:      resolved.productType,
      tipAmount:        quote.tipAmount,
      networkFee:       quote.networkFee,
      totalCharged:     quote.totalCharge,
      platformFee:      quote.platformFee,
      creatorReceives:  quote.creatorReceives,
      currency:         creator.currency,
      fanCurrency:      fanCharge.fanCurrency,
      fanTotalCharged:  fanCharge.fanTotalCharge,
      message: resolved.productId
        ? (resolved.requiresShipping
            ? `Order confirmed — paid from your BayaCash balance! @${username} will ship it to the address you provided.`
            : `Purchase confirmed — paid from your BayaCash balance! Your download is available under "My purchases".`)
        : `Successfully tipped @${username} from your BayaCash balance! They receive ${quote.creatorReceives} ${creator.currency}.`,
    });
  }

  try {
    const result = await provider.module.initiate({
      creator,
      // Fan is charged in THEIR currency (falls back to the creator's if
      // no country was sent or FX conversion wasn't available) — every
      // provider module here already accepts `currency` generically, so
      // no per-provider changes are needed for this.
      tipAmount: fanCharge.fanTotalCharge,
      currency:  fanCharge.fanCurrency,
      payerPhone,
      payerEmail: effectivePayerEmail,
      txId,
      subMethod: provider.subMethod || null,
      // Only meaningful for CRYPTO — which coin the fan is paying with.
      // Ignored by every other provider module.
      payCurrency: paymentMethod === 'CRYPTO' ? payCurrency : undefined,
    });

    const updated = await db.updateTransaction(txId, {
      providerRef: result.providerRef,
      status:      result.status,
    });

    // NOTE: even when the provider reports 'success' synchronously here, we
    // deliberately do NOT credit the creator's balance in this response path.
    // Crediting directly would skip the mandatory hold period (CARD: 15 days,
    // LOCAL: 7 days — see routes/webhooks.js creditCreatorIfNeeded) that every
    // other tip goes through for chargeback protection. The provider's webhook
    // (routes/webhooks.js) is the single source of truth for crediting — it
    // will still fire for this transaction and apply the correct hold there.
    if (updated.status === 'success') {
      console.log(`[checkout] @${creator.username}'s tip confirmed synchronously by ${provider.name} — awaiting webhook to credit with hold protection.`);
    }

    const isCrypto = paymentMethod === 'CRYPTO';

    return res.status(200).json({
      success:       true,
      transactionId: txId,
      status:        updated.status,
      redirectUrl:   result.redirectUrl || null,
      clientSecret:  result.clientSecret || null,
      giftId:          resolved.giftId,
      giftName:        resolved.giftName,
      productId:       resolved.productId,
      productName:     resolved.productName,
      productType:     resolved.productType,
      tipAmount:       quote.tipAmount,
      networkFee:      quote.networkFee,
      totalCharged:    quote.totalCharge,
      platformFee:     quote.platformFee,
      creatorReceives: quote.creatorReceives,
      currency:        creator.currency,
      // What the fan actually paid, in their own currency.
      fanCurrency:     fanCharge.fanCurrency,
      fanTotalCharged: fanCharge.fanTotalCharge,
      // ── Crypto-only fields — the fan needs an address, exact amount, and
      // coin to send. Null for every other payment method.
      payAddress:    isCrypto ? result.payAddress  || null : null,
      payAmount:     isCrypto ? result.payAmount    || null : null,
      payCurrency:   isCrypto ? result.payCurrency  || null : null,
      message: isCrypto
        ? `Send exactly ${result.payAmount} ${(result.payCurrency || '').toUpperCase()} to the address shown. The network fee is included, so the creator still receives ${quote.creatorReceives} ${creator.currency} worth of crypto.`
        : updated.status === 'success'
          ? (resolved.productId
              ? (resolved.requiresShipping
                  ? `Order confirmed! @${username} will ship it to the address you provided — you'll get tracking info once it's on its way.`
                  : `Purchase confirmed! Your download link will be emailed and available under "My purchases".`)
              : `Successfully tipped @${username}! They receive ${quote.creatorReceives} ${creator.currency}.`)
          : `Payment initiated. You will be charged ${fanCharge.fanTotalCharge} ${fanCharge.fanCurrency}.`,
    });
  } catch (err) {
    await db.updateTransaction(txId, { status: 'failed' });
    console.error(`[checkout] process-tip failed for ${txId}:`, err.message);
    // Don't echo err.message to the fan — it can carry raw provider/API
    // detail (account config, upstream error bodies) that has no business
    // leaving our server. The full error is already logged above for support.
    return res.status(502).json({
      success:       false,
      transactionId: txId,
      message:       'Payment could not be processed right now. Please try again, or try a different payment method.',
    });
  }
}));

// ─────────────────────────────────────────────────────────────────────────────
// CO-STREAM SPLIT TIPS — fan tips two creators on the same stream at once.
// Mirrors ROUTE 1/1a/2/3 above but keyed by a co-stream `slug`
// (routes/costream.js) instead of a single `username`, and every quote/
// charge is split between the two creators by a fan-adjustable
// `splitPercent` (creator A's share). See services/feeEngine.js
// splitInboundQuote() and schema_costream_split_tip_migration.sql for how
// the split itself is computed and stored.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Loads an ACTIVE co-stream by slug, or returns a { error, status } pair
 * the caller can respond with directly. Centralizes the "does this link
 * exist and is it actually usable right now" check shared by all four
 * /co/:slug/... routes below.
 */
async function resolveActiveCoStream(slug) {
  const coStream = await db.getCoStreamBySlug(slug);
  if (!coStream) {
    return { error: 'This co-stream link was not found.', status: 404 };
  }
  if (coStream.status !== 'active') {
    return { error: 'This co-stream is not currently active.', status: 409 };
  }
  const [creatorA, creatorB] = await Promise.all([
    db.getCreator(coStream.creatorA),
    db.getCreator(coStream.creatorB),
  ]);
  if (!creatorA || !creatorB) {
    return { error: 'One of the co-streaming creator profiles was not found.', status: 404 };
  }
  return { coStream, creatorA, creatorB };
}

// GET /api/checkout/co/:slug/config
router.get('/co/:slug/config', validateCoStreamSlug, asyncHandler(async (req, res) => {
  const resolved = await resolveActiveCoStream(req.params.slug);
  if (resolved.error) return res.status(resolved.status).json({ success: false, message: resolved.error });
  const { creatorA, creatorB } = resolved;

  const methodsCountry = req.query.country || creatorA.country;

  res.status(200).json({
    success: true,
    slug: req.params.slug,
    creatorA: { username: creatorA.username, region: creatorA.region },
    creatorB: { username: creatorB.username, region: creatorB.region },
    // Both creators share one currency — enforced at invite time
    // (routes/costream.js POST /) — so there is exactly one currency and
    // one set of supported payment methods for the whole split checkout.
    currency: creatorA.currency,
    country: creatorA.country,
    supportedMethods: getSupportedMethods(methodsCountry),
    stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
    minSplitPercent: 5,
    maxSplitPercent: 95,
    defaultSplitPercent: 50,
  });
}));

// GET /api/checkout/co/:slug/gifts
router.get('/co/:slug/gifts', validateCoStreamSlug, asyncHandler(async (req, res) => {
  const resolved = await resolveActiveCoStream(req.params.slug);
  if (resolved.error) return res.status(resolved.status).json({ success: false, message: resolved.error });
  const { creatorA } = resolved;

  const displayCurrency = resolveFanCurrency({ country: req.query.country, creatorCurrency: creatorA.currency });
  res.status(200).json({
    success:  true,
    currency: displayCurrency,
    gifts:    await giftCatalog.listGifts(displayCurrency),
  });
}));

// POST /api/checkout/co/:slug/quote
// Body: { amount, paymentMethod, splitPercent, giftId?, country? }
router.post('/co/:slug/quote', validateCoStreamSlug, validateSplitPercent, validateQuoteRequest, asyncHandler(async (req, res) => {
  const resolved = await resolveActiveCoStream(req.params.slug);
  if (resolved.error) return res.status(resolved.status).json({ success: false, message: resolved.error });
  const { creatorA, creatorB } = resolved;
  const { amount, paymentMethod, splitPercent, giftId, country } = req.body;

  const tipResolved = await resolveTipAmount({ giftId, amount, currency: creatorA.currency });
  if (tipResolved.error) {
    return res.status(400).json({ success: false, message: tipResolved.error });
  }

  const providerCountry = country || creatorA.country;
  let provider;
  try {
    provider = resolveProvider({ country: providerCountry, paymentMethod });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  let quote;
  try {
    quote = splitInboundQuote(tipResolved.amount, provider.name, creatorA.currency, splitPercent);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const fanCurrency = resolveFanCurrency({ country, creatorCurrency: creatorA.currency });
  const fanCharge = await resolveFanCharge({ quote, creatorCurrency: creatorA.currency, fanCurrency });

  return res.status(200).json({
    success: true,
    currency: creatorA.currency,
    paymentMethod,
    providerName: provider.name,
    giftId:          tipResolved.giftId,
    giftName:        tipResolved.giftName,
    splitPercent:    quote.splitPercent,
    tipAmount:       quote.tipAmount,
    networkFee:      quote.networkFee,
    totalCharge:     quote.totalCharge,
    feeDescription:  quote.feeDescription,
    creatorA: { username: creatorA.username, tipAmount: quote.tipAmountA, platformFee: quote.platformFeeA, receives: quote.creatorAReceives },
    creatorB: { username: creatorB.username, tipAmount: quote.tipAmountB, platformFee: quote.platformFeeB, receives: quote.creatorBReceives },
    fanCurrency:     fanCharge.fanCurrency,
    fanTipAmount:    fanCharge.fanTipAmount,
    fanNetworkFee:   fanCharge.fanNetworkFee,
    fanTotalCharge:  fanCharge.fanTotalCharge,
  });
}));

// POST /api/checkout/co/:slug/process-tip
// Body: { amount, paymentMethod, splitPercent, payerPhone?, payerEmail?, payerName?, payCurrency?, giftId?, country? }
// Header: Idempotency-Key (REQUIRED)
//
// Charges the fan EXACTLY ONCE, against creator A's provider account, then
// writes TWO transaction rows sharing one split_group_id — see
// schema_costream_split_tip_migration.sql for why that's enough for every
// other part of the ledger (holds, crediting, leaderboard, payouts,
// overlay) to need zero changes. Row B never talks to a provider directly;
// routes/webhooks.js creditCreatorIfNeeded() mirrors row A's real webhook
// confirmation onto it.
router.post('/co/:slug/process-tip', optionalFanAuth, validateCoStreamSlug, validateSplitPercent, validateTipRequest, asyncHandler(async (req, res) => {
  const { amount, paymentMethod, splitPercent, payerPhone, payerEmail, payerName, payCurrency, giftId, country } = req.body;
  const idempotencyKey = req.header('Idempotency-Key') || null;
  if (!idempotencyKey) {
    return res.status(400).json({ success: false, message: 'Missing required Idempotency-Key header.' });
  }

  const resolved = await resolveActiveCoStream(req.params.slug);
  if (resolved.error) return res.status(resolved.status).json({ success: false, message: resolved.error });
  const { creatorA, creatorB } = resolved;

  const existing = await db.getTransactionByIdempotencyKey(idempotencyKey);
  if (existing) {
    return res.status(200).json({
      success: true,
      transactionId: existing.transactionId,
      status: existing.status,
      message: 'Duplicate request — returning existing transaction.',
    });
  }

  const tipResolved = await resolveTipAmount({ giftId, amount, currency: creatorA.currency });
  if (tipResolved.error) {
    return res.status(400).json({ success: false, message: tipResolved.error });
  }

  // Same fan-account resolution as the single-creator route above — a
  // logged-in fan gets fan_id attached on both split rows and their
  // account email/display name are used as defaults, never overriding
  // whatever they explicitly typed at checkout.
  let effectivePayerEmail = payerEmail || null;
  let effectivePayerName  = payerName || null;
  const fanId = req.fan ? req.fan.id : null;
  if (req.fan) {
    if (!effectivePayerEmail) effectivePayerEmail = req.fan.email;
    if (!effectivePayerName) {
      const fanRecord = await db.getFanById(req.fan.id);
      if (fanRecord && fanRecord.displayName) effectivePayerName = fanRecord.displayName;
    }
  }

  // Velocity-checked against creator A — the account that's actually
  // charged. Same rules, same fail-closed behavior as the single-creator
  // flow above.
  const velocity = await fraudCheck.checkVelocity({
    ip:              req.ip,
    payerEmail:      effectivePayerEmail,
    payerPhone:      payerPhone || null,
    creatorUsername: creatorA.username,
    amount:          tipResolved.amount,
    currency:        creatorA.currency,
    paymentMethod,
  });
  if (!velocity.allow) {
    console.warn(`[fraud] Blocked co-stream process-tip for ${req.params.slug} from ${req.ip}: ${velocity.reason}`);
    return res.status(429).json({ success: false, message: 'This request could not be processed right now. Please try again later.' });
  }
  if (velocity.flagged) {
    console.warn(`[fraud] Flagged (allowed) co-stream process-tip for ${req.params.slug} from ${req.ip}: ${velocity.reason}`);
  }

  const providerCountry = country || creatorA.country;
  let provider;
  try {
    provider = resolveProvider({ country: providerCountry, paymentMethod });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  let quote;
  try {
    quote = splitInboundQuote(tipResolved.amount, provider.name, creatorA.currency, splitPercent);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const fanCharge = await resolveFanCharge({
    quote,
    creatorCurrency: creatorA.currency,
    fanCurrency: resolveFanCurrency({ country, creatorCurrency: creatorA.currency }),
  });

  const splitGroupId = uuidv4();
  const txIdA = `tx_${uuidv4()}`;
  const txIdB = `tx_${uuidv4()}`;

  try {
    // Row A carries the real idempotency key — the actual charge. Row B is
    // a bookkeeping mirror of the same fan payment and deliberately has NO
    // idempotency_key of its own (the UNIQUE constraint is per-key, one
    // real charge, one key).
    await db.addTransaction({
      transactionId:   txIdA,
      type:            'tip',
      idempotencyKey,
      creator:         creatorA.username,
      currency:        creatorA.currency,
      tipAmount:       quote.tipAmountA,
      networkFee:      quote.networkFee,     // fan-facing — recorded once, on row A
      totalCharged:    quote.totalCharge,    // fan-facing — recorded once, on row A
      platformFee:     quote.platformFeeA,
      creatorReceives: quote.creatorAReceives,
      payerEmail:      effectivePayerEmail,
      payerName:       effectivePayerName,
      fanId,
      paymentMethod,
      provider:        provider.name,
      providerRef:     null,
      status:          'pending',
      credited:        false,
      giftId:          tipResolved.giftId,
      giftName:        tipResolved.giftName,
      fanCurrency:     fanCharge.fanCurrency,
      fanTotalCharged: fanCharge.fanTotalCharge,
      splitGroupId,
      splitRole:              'A',
      splitPercent:           quote.splitPercent,
      splitPartnerUsername:   creatorB.username,
    });

    await db.addTransaction({
      transactionId:   txIdB,
      type:            'tip',
      idempotencyKey:  null,
      creator:         creatorB.username,
      currency:        creatorB.currency,
      tipAmount:       quote.tipAmountB,
      networkFee:      null,
      totalCharged:    null,
      platformFee:     quote.platformFeeB,
      creatorReceives: quote.creatorBReceives,
      payerEmail:      effectivePayerEmail,
      payerName:       effectivePayerName,
      fanId,
      paymentMethod,
      provider:        provider.name,
      providerRef:     null,
      status:          'pending',
      credited:        false,
      giftId:          tipResolved.giftId,
      giftName:        tipResolved.giftName,
      fanCurrency:     fanCharge.fanCurrency,
      fanTotalCharged: null,
      splitGroupId,
      splitRole:              'B',
      splitPercent:           (100 - Number(quote.splitPercent)).toFixed(2),
      splitPartnerUsername:   creatorA.username,
    });
  } catch (err) {
    if (err.isIdempotencyConflict) {
      const winner = await db.getTransactionByIdempotencyKey(idempotencyKey);
      if (winner) {
        return res.status(200).json({
          success: true,
          transactionId: winner.transactionId,
          status: winner.status,
          message: 'Duplicate request — returning existing transaction.',
        });
      }
    }
    throw err;
  }

  try {
    const result = await provider.module.initiate({
      creator: creatorA,
      tipAmount: fanCharge.fanTotalCharge,
      currency:  fanCharge.fanCurrency,
      payerPhone,
      payerEmail: effectivePayerEmail,
      txId: txIdA,
      subMethod: provider.subMethod || null,
      payCurrency: paymentMethod === 'CRYPTO' ? payCurrency : undefined,
    });

    const updated = await db.updateTransaction(txIdA, {
      providerRef: result.providerRef,
      status:      result.status,
    });

    // Same deliberate non-credit here as the single-creator flow: the real
    // webhook (routes/webhooks.js) is the only thing that ever credits a
    // balance, so both rows go through their full hold period regardless
    // of what the provider reports synchronously.
    if (updated.status === 'success') {
      console.log(`[checkout] co-stream ${req.params.slug} tip confirmed synchronously by ${provider.name} — awaiting webhook to credit both creators.`);
    }

    const isCrypto = paymentMethod === 'CRYPTO';

    return res.status(200).json({
      success:       true,
      transactionId: txIdA,
      status:        updated.status,
      redirectUrl:   result.redirectUrl || null,
      clientSecret:  result.clientSecret || null,
      giftId:          tipResolved.giftId,
      giftName:        tipResolved.giftName,
      splitPercent:    quote.splitPercent,
      tipAmount:       quote.tipAmount,
      totalCharged:    quote.totalCharge,
      currency:        creatorA.currency,
      creatorA: { username: creatorA.username, receives: quote.creatorAReceives },
      creatorB: { username: creatorB.username, receives: quote.creatorBReceives },
      fanCurrency:     fanCharge.fanCurrency,
      fanTotalCharged: fanCharge.fanTotalCharge,
      payAddress:    isCrypto ? result.payAddress  || null : null,
      payAmount:     isCrypto ? result.payAmount    || null : null,
      payCurrency:   isCrypto ? result.payCurrency  || null : null,
      message: isCrypto
        ? `Send exactly ${result.payAmount} ${(result.payCurrency || '').toUpperCase()} to the address shown. @${creatorA.username} gets ${quote.creatorAReceives} and @${creatorB.username} gets ${quote.creatorBReceives} ${creatorA.currency}.`
        : updated.status === 'success'
          ? `Successfully split-tipped @${creatorA.username} and @${creatorB.username}!`
          : `Payment initiated. You will be charged ${fanCharge.fanTotalCharge} ${fanCharge.fanCurrency}.`,
    });
  } catch (err) {
    await Promise.all([
      db.updateTransaction(txIdA, { status: 'failed' }),
      db.updateTransaction(txIdB, { status: 'failed' }),
    ]);
    console.error(`[checkout] co-stream process-tip failed for ${txIdA}/${txIdB}:`, err.message);
    return res.status(502).json({
      success:       false,
      transactionId: txIdA,
      message:       'Payment could not be processed right now. Please try again, or try a different payment method.',
    });
  }
}));

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 4: Creator transaction history
// GET /api/checkout/transactions/:username
//
// REQUIRES AUTH — returns payer emails, amounts, provider refs.
// Token username must match the requested username.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/transactions/:username', verifyToken, validateUsername, asyncHandler(async (req, res) => {
  // Prevent a creator from reading another creator's transaction history
  if (req.user.username !== req.params.username) {
    return res.status(403).json({ success: false, message: 'Access denied.' });
  }

  const creator = await db.getCreator(req.params.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator profile not found.' });
  }

  const transactions = await db.listTransactionsForCreator(req.params.username);
  res.status(200).json({
    success:      true,
    balance:      creator.balance,
    currency:     creator.currency,
    transactions,
  });
}));

module.exports = router;
