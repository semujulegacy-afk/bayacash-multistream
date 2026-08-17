// middleware/validate.js

const { isValidAmount } = require('../services/feeEngine');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;
const EMAIL_RE    = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE    = /^\+?[0-9]{7,15}$/;

// NOTE: 'WALLET' is intentionally not in this list. getSupportedMethods()
// (services/providerRouter.js) only ever produces 'LOCAL_WALLET' for
// Southeast Asia creators, and resolveProvider() only recognizes
// 'LOCAL_WALLET' — a request with paymentMethod:'WALLET' would pass this
// check but then always 400 at resolveProvider() with "Unsupported payment
// method". Keeping only the name that's actually wired end-to-end.
const ALLOWED_METHODS = ['MOBILE_MONEY', 'CARD', 'PIX', 'LOCAL_TRANSFER', 'LOCAL_WALLET', 'CRYPTO'];

// Max lengths for free-text fields to prevent oversized inputs reaching the DB.
const MAX_EMAIL_LEN       = 254; // RFC 5321 limit
const MAX_PHONE_LEN       = 16;  // E.164 max (+ up to 15 digits)
const MAX_PAYOUT_HANDLE   = 128;
const MAX_PAYOUT_BANK_CODE = 32;
const MAX_PAYER_NAME_LEN  = 40;  // display name shown on the public leaderboard — kept short by design

/**
 * Trims and enforces a max length on a string field.
 * Returns the sanitized value, or null if the input is empty/missing.
 */
function sanitizeString(value, maxLen) {
  if (!value || typeof value !== 'string') return null;
  return value.trim().slice(0, maxLen);
}

function validateUsername(req, res, next) {
  const username = req.params.username || req.body.username;
  if (!username || !USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, message: 'Invalid username.' });
  }
  next();
}

// Gift IDs are always 'gift-<n>' — kept as a shape check here, not a
// membership check against the catalog, since only services/giftCatalog.js
// should know what a valid gift actually is. A giftId that doesn't match a
// real gift is caught downstream in routes/checkout.js (giftCatalog.getGiftPrice
// returning null), which is also where the price gets overridden — this
// regex just stops obviously-malformed values from reaching that code.
const GIFT_ID_RE = /^gift-[a-zA-Z0-9_-]{1,20}$/;

/**
 * Sanitizes an optional giftId field shared by /quote and /process-tip.
 * Returns { ok: true, giftId } or { ok: false, message } — caller decides
 * how to respond so both routes can share this without duplicating the
 * regex/shape check.
 */
function sanitizeGiftId(rawGiftId) {
  if (rawGiftId === undefined || rawGiftId === null || rawGiftId === '') {
    return { ok: true, giftId: null };
  }
  const giftId = sanitizeString(rawGiftId, 30);
  if (!giftId || !GIFT_ID_RE.test(giftId)) {
    return { ok: false, message: 'Invalid giftId.' };
  }
  return { ok: true, giftId };
}

// prod_<uuidv4> — see routes/products.js createDigitalProduct(). Same
// shape-check-only philosophy as sanitizeGiftId above: a well-formed but
// unrecognized productId is caught downstream by
// services/digitalProducts.js resolvePurchaseAmount() returning an error,
// not here.
const PRODUCT_ID_RE = /^prod_[a-zA-Z0-9_-]{1,60}$/;

function sanitizeProductId(rawProductId) {
  if (rawProductId === undefined || rawProductId === null || rawProductId === '') {
    return { ok: true, productId: null };
  }
  const productId = sanitizeString(rawProductId, 70);
  if (!productId || !PRODUCT_ID_RE.test(productId)) {
    return { ok: false, message: 'Invalid productId.' };
  }
  return { ok: true, productId };
}

// ── Shipping address (PHYSICAL products only) ───────────────────────────────
// Captured at checkout for a PHYSICAL product purchase and carried on the
// transaction until routes/webhooks.js turns it into the creator's
// fulfillment record — see schema_digital_product_physical_migration.sql.
// Kept as a small flat shape (not full international address validation —
// BayaCash isn't the one shipping, so this is "enough for a creator to
// actually address a package," not a postal-service-grade check).
const MAX_SHIPPING_NAME_LEN    = 100;
const MAX_SHIPPING_LINE_LEN    = 200;
const MAX_SHIPPING_CITY_LEN    = 100;
const MAX_SHIPPING_STATE_LEN   = 100;
const MAX_SHIPPING_POSTAL_LEN  = 20;
const SHIPPING_COUNTRY_RE      = /^[A-Z]{2}$/; // ISO 3166-1 alpha-2

/**
 * Sanitizes+validates the { fullName, phone, line1, line2?, city, state?,
 * postalCode, country } shipping address a fan submits alongside a
 * PHYSICAL product checkout. Returns { ok: true, shippingAddress } or
 * { ok: false, message }. line2/state are optional (not every address
 * uses them); everything else is required — a creator can't ship a
 * package with half an address.
 */
function sanitizeShippingAddress(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, message: 'Shipping address is required for a physical product.' };
  }

  const fullName   = sanitizeString(raw.fullName, MAX_SHIPPING_NAME_LEN);
  const phone      = sanitizeString(raw.phone, MAX_PHONE_LEN);
  const line1      = sanitizeString(raw.line1, MAX_SHIPPING_LINE_LEN);
  const line2      = sanitizeString(raw.line2, MAX_SHIPPING_LINE_LEN); // optional
  const city       = sanitizeString(raw.city, MAX_SHIPPING_CITY_LEN);
  const state      = sanitizeString(raw.state, MAX_SHIPPING_STATE_LEN); // optional
  const postalCode = sanitizeString(raw.postalCode, MAX_SHIPPING_POSTAL_LEN);
  const country     = sanitizeString(raw.country, 2)?.toUpperCase() || null;

  if (!fullName)   return { ok: false, message: 'Shipping address: full name is required.' };
  if (!phone || !PHONE_RE.test(phone)) return { ok: false, message: 'Shipping address: a valid phone number is required.' };
  if (!line1)      return { ok: false, message: 'Shipping address: street address is required.' };
  if (!city)       return { ok: false, message: 'Shipping address: city is required.' };
  if (!postalCode) return { ok: false, message: 'Shipping address: postal/ZIP code is required.' };
  if (!country || !SHIPPING_COUNTRY_RE.test(country)) {
    return { ok: false, message: 'Shipping address: a valid 2-letter country code is required.' };
  }

  return {
    ok: true,
    shippingAddress: { fullName, phone, line1, line2, city, state, postalCode, country },
  };
}

// Used for /quote — same as tip but no phone requirement (no charge yet)
function validateQuoteRequest(req, res, next) {
  const { username, amount, paymentMethod } = req.body;

  if (!username || !USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, message: 'Invalid username.' });
  }

  const giftCheck = sanitizeGiftId(req.body.giftId);
  if (!giftCheck.ok) {
    return res.status(400).json({ success: false, message: giftCheck.message });
  }
  req.body.giftId = giftCheck.giftId;

  const productCheck = sanitizeProductId(req.body.productId);
  if (!productCheck.ok) {
    return res.status(400).json({ success: false, message: productCheck.message });
  }
  req.body.productId = productCheck.productId;

  // A gift's or a digital product's real price comes from
  // services/giftCatalog.js / services/digitalProducts.js, not from
  // `amount` (see resolveTipAmount() in routes/checkout.js) — checkout.html
  // and public/store.html send only { giftId } or { productId } for those
  // flows, with no `amount` field at all, so `amount` is only required for
  // the free-form custom-tip-amount flow.
  if (!giftCheck.giftId && !productCheck.productId && !isValidAmount(amount)) {
    return res.status(400).json({ success: false, message: 'Invalid tip amount.' });
  }
  if (!ALLOWED_METHODS.includes(paymentMethod)) {
    return res.status(400).json({ success: false, message: 'Invalid payment method.' });
  }

  next();
}

function validateTipRequest(req, res, next) {
  const { username, amount, paymentMethod } = req.body;
  let { payerPhone, payerEmail, payerName } = req.body;

  if (!username || !USERNAME_RE.test(username)) {
    return res.status(400).json({ success: false, message: 'Invalid username.' });
  }

  const giftCheck = sanitizeGiftId(req.body.giftId);
  if (!giftCheck.ok) {
    return res.status(400).json({ success: false, message: giftCheck.message });
  }

  const productCheck = sanitizeProductId(req.body.productId);
  if (!productCheck.ok) {
    return res.status(400).json({ success: false, message: productCheck.message });
  }

  // A gift's or a digital product's real price comes from
  // services/giftCatalog.js / services/digitalProducts.js, not from
  // `amount` (see resolveTipAmount() in routes/checkout.js) — checkout.html
  // sends only { giftId } for gift sends, with no `amount` field at all, so
  // `amount` is only required for the free-form custom-tip-amount flow.
  if (!giftCheck.giftId && !productCheck.productId && !isValidAmount(amount)) {
    return res.status(400).json({ success: false, message: 'Invalid tip amount.' });
  }
  if (!ALLOWED_METHODS.includes(paymentMethod)) {
    return res.status(400).json({ success: false, message: 'Invalid payment method.' });
  }

  // Sanitize and length-cap free-text fields before any regex check
  payerEmail = sanitizeString(payerEmail, MAX_EMAIL_LEN);
  payerPhone = sanitizeString(payerPhone, MAX_PHONE_LEN);
  // payerName is purely cosmetic (shown on the public leaderboard) — no
  // format check beyond length, unlike email/phone which gate an actual
  // payment rail. Empty/missing means "Anonymous" downstream.
  payerName = sanitizeString(payerName, MAX_PAYER_NAME_LEN);

  if (payerEmail && !EMAIL_RE.test(payerEmail)) {
    return res.status(400).json({ success: false, message: 'Invalid email address.' });
  }
  if (payerPhone && !PHONE_RE.test(payerPhone)) {
    return res.status(400).json({ success: false, message: 'Invalid phone number.' });
  }
  if (paymentMethod === 'MOBILE_MONEY' && !payerPhone) {
    return res.status(400).json({ success: false, message: 'payerPhone is required for mobile money.' });
  }
  // Note: LOCAL_WALLET (GCash/OVO/GoPay/etc. via Xendit) does NOT require
  // payerPhone — it's optional there, matching checkout.html's
  // needsPhone:false for this method and Xendit's own initiate() signature.

  // CRYPTO needs to know which coin the fan is paying with — NOWPayments
  // has no default; without this the payment can never be created.
  let payCurrency = null;
  if (paymentMethod === 'CRYPTO') {
    payCurrency = sanitizeString(req.body.payCurrency, 20);
    if (!payCurrency) {
      return res.status(400).json({
        success: false,
        message: 'payCurrency is required for crypto tips (e.g. "btc", "eth", "usdttrc20").',
      });
    }
    payCurrency = payCurrency.toLowerCase();
  }

  // Write sanitized values back onto req.body so downstream handlers use them
  req.body.payerEmail = payerEmail;
  req.body.payerPhone = payerPhone;
  req.body.payerName = payerName;
  req.body.payCurrency = payCurrency;
  req.body.giftId = giftCheck.giftId;
  req.body.productId = productCheck.productId;

  next();
}

// Co-stream slugs are app-generated (routes/costream.js), lowercase
// hex/alnum — this is a shape check, not a membership check; an
// unrecognized-but-well-formed slug is caught downstream by
// db.getCoStreamBySlug() returning null.
const SLUG_RE = /^[a-z0-9-]{6,64}$/;

function validateCoStreamSlug(req, res, next) {
  const slug = req.params.slug;
  if (!slug || !SLUG_RE.test(slug)) {
    return res.status(400).json({ success: false, message: 'Invalid co-stream link.' });
  }
  next();
}

/**
 * Validates POST /api/costream's body — { partnerUsername }.
 */
function validateCoStreamInvite(req, res, next) {
  const partnerUsername = req.body.partnerUsername;
  if (!partnerUsername || !USERNAME_RE.test(partnerUsername)) {
    return res.status(400).json({ success: false, message: 'Invalid partnerUsername.' });
  }
  req.body.partnerUsername = partnerUsername;
  next();
}

// Kept strictly inside (0, 100) — a split of 0 or 100 isn't a split, it's a
// regular single-creator tip sent through the wrong endpoint, and letting
// either edge through would create a transaction row with a $0.00 share
// (see splitInboundQuote's own rounding note in services/feeEngine.js).
const MIN_SPLIT_PERCENT = 5;
const MAX_SPLIT_PERCENT = 95;

/**
 * Validates and normalizes `splitPercent` (creator A's share) on the
 * co-stream checkout routes — POST /api/checkout/co/:slug/quote and
 * .../process-tip. Chained BEFORE validateQuoteRequest/validateTipRequest,
 * which validate everything else about the same body untouched.
 */
function validateSplitPercent(req, res, next) {
  const raw = req.body.splitPercent;
  const pct = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(pct)) {
    return res.status(400).json({ success: false, message: 'splitPercent is required.' });
  }
  if (pct < MIN_SPLIT_PERCENT || pct > MAX_SPLIT_PERCENT) {
    return res.status(400).json({
      success: false,
      message: `splitPercent must be between ${MIN_SPLIT_PERCENT} and ${MAX_SPLIT_PERCENT}.`,
    });
  }
  req.body.splitPercent = pct;
  next();
}

const ALLOWED_PAYOUT_METHODS = ['MOBILE_MONEY', 'BANK_TRANSFER'];

/**
 * Validates the body of POST /api/payouts/configure — { method, destination,
 * bankCode }. This previously existed as validatePayoutHandle() but checked
 * for fields (payoutHandle/payoutBankCode) that no route ever sent — the
 * actual route sanitized method/destination/bankCode inline instead, so this
 * middleware was dead code. Renamed to match what's actually sent, and the
 * route now attaches it instead of duplicating the same checks inline.
 */
function validatePayoutDestination(req, res, next) {
  let { method, destination, bankCode } = req.body;

  if (!method || !ALLOWED_PAYOUT_METHODS.includes(method)) {
    return res.status(400).json({ success: false, message: 'method must be MOBILE_MONEY or BANK_TRANSFER.' });
  }

  destination = sanitizeString(destination, MAX_PAYOUT_HANDLE);
  bankCode    = sanitizeString(bankCode, MAX_PAYOUT_BANK_CODE);

  if (!destination) {
    return res.status(400).json({ success: false, message: 'destination is required.' });
  }

  req.body.method      = method;
  req.body.destination = destination;
  req.body.bankCode    = bankCode ? bankCode.toUpperCase() : null;

  next();
}

module.exports = {
  validateUsername,
  validateQuoteRequest,
  validateTipRequest,
  validatePayoutDestination,
  validateCoStreamSlug,
  validateCoStreamInvite,
  validateSplitPercent,
  sanitizeString,
  sanitizeGiftId,
  sanitizeShippingAddress,
  MAX_PAYOUT_HANDLE,
  MAX_PAYOUT_BANK_CODE,
  MIN_SPLIT_PERCENT,
  MAX_SPLIT_PERCENT,
};
