// routes/assets.js
//
// Three PNG asset endpoints for stream overlay and link unfurling:
//
// GET /api/assets/payment-box/:username
//   Compact ~480x500 corner payment box with provider logos + QR code.
//   Creator adds this as an OBS/Prism Image Source in their stream corner.
//   Works as a static always-visible overlay — no browser source needed.
//
// GET /api/assets/bottom-bar/:username
//   Full-width 1920x100 dark instruction bar:
//   "TAP PROFILE PIC → CLICK LINK IN BIO TO TIP | TikTok · Instagram..."
//   Creator adds as an OBS Image Source pinned to the bottom of the frame.
//
// GET /api/assets/og-banner/:username?platform=kick|youtube|tiktok|instagram
//   Standard 1200x630 Open Graph image used as og:image on checkout.html.
//   When the creator's checkout link is pasted anywhere that unfurls links
//   (Kick chat, YouTube description, Discord, WhatsApp, Twitter/X) this
//   image appears automatically as the preview card.
//   Creators also download this for TikTok/Instagram manual posting.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const { getSupportedMethods } = require('../services/providerRouter');
const { generatePaymentBox, generateBottomBar, generateOGBanner, generateOverlayPng, generateProductOverlayPng, generateProductsStripPng } = require('../services/bannerGenerator');
const digitalProducts = require('../services/digitalProducts');
const { validateUsername } = require('../middleware/validate');

// Mirrors PRODUCT_ID_RE in middleware/validate.js / routes/productLink.js —
// this is a URL param here, not a body field those validators touch.
const PRODUCT_ID_RE = /^prod_[a-zA-Z0-9_-]{1,60}$/;

const VALID_PLATFORMS = new Set(['kick', 'youtube', 'tiktok', 'instagram', 'twitch', 'facebook']);
const CACHE = 'public, max-age=3600';

// Mirrors ALL_PROVIDERS + getProviderChips in routes/overlay.js exactly —
// keep these two in sync so the PNG overlay and the live HTML overlay
// always look identical.
const ALL_PROVIDERS = [
  { key: 'pawapay',     label: 'PawaPay',      color: '#00A86B', text: '#fff' },
  { key: 'paystack',    label: 'Paystack',      color: '#00C3F7', text: '#000' },
  { key: 'xendit',      label: 'Xendit',        color: '#003DF5', text: '#fff' },
  { key: 'mercadopago', label: 'Mercado Pago',  color: '#009EE3', text: '#fff' },
  { key: 'stripe',      label: 'Card',          color: '#635BFF', text: '#fff' },
  { key: 'tap',         label: 'Tap Payments',  color: '#E8282B', text: '#fff' },
];

function getProviderChips(creator) {
  const methods = creator.supportedMethods || ['CARD'];
  const methodToProvider = {
    MOBILE_MONEY:   ['pawapay', 'paystack'],
    CARD:           ['stripe'],
    PIX:            ['mercadopago'],
    LOCAL_TRANSFER: ['paystack'],
    // getSupportedMethods() (services/providerRouter.js) produces
    // 'LOCAL_WALLET' for Southeast Asia creators — that's the key that
    // actually appears in creator.supportedMethods. 'WALLET' never does,
    // so keying on it here meant SEA creators fell through to the
    // ['stripe'] default below and showed a Card chip instead of Xendit.
    LOCAL_WALLET:   ['xendit'],
    XENDIT:         ['xendit'],
  };

  const providerKeys = new Set();
  methods.forEach(m => {
    const keys = methodToProvider[m] || ['stripe'];
    keys.forEach(k => providerKeys.add(k));
  });

  return ALL_PROVIDERS.filter(p => providerKeys.has(p.key));
}

async function getCreatorOrFail(username, res) {
  const creator = await db.getCreator(username);
  if (!creator) {
    res.status(404).json({ success: false, message: 'Creator not found.' });
    return null;
  }
  return creator;
}

function getCheckoutUrl(username) {
  return `${process.env.APP_BASE_URL || ''}/checkout.html?user=${encodeURIComponent(username)}`;
}

function getTipUrl(username) {
  return `${process.env.APP_BASE_URL || 'http://localhost:5000'}/tip/${encodeURIComponent(username)}`;
}

function getBuyUrl(username, productId) {
  return `${process.env.APP_BASE_URL || 'http://localhost:5000'}/buy/${encodeURIComponent(username)}/${encodeURIComponent(productId)}`;
}

// ── Stream overlay PNG (static twin of the live /tip overlay widget) ─────
//
// Used by routes/overlay.js when a creator's app can't load a live browser
// source (TikTok LIVE and most native mobile streaming apps) and the fan
// taps ?download=png instead. Visually matches the HTML version exactly —
// same brand bar, INSTANT SUPPORT bar, provider chips, QR + link.
router.get('/overlay-png/:username', validateUsername, async (req, res) => {
  const creator = await getCreatorOrFail(req.params.username, res);
  if (!creator) return;

  try {
    const providers = getProviderChips(creator);
    const buf = await generateOverlayPng({
      username:  creator.username,
      currency:  creator.currency,
      providers,
      tipUrl:    getTipUrl(creator.username),
    });
    res.set({
      'Content-Type':        'image/png',
      'Cache-Control':       CACHE,
      'Content-Disposition': `inline; filename="${creator.username}-bayacash-overlay.png"`,
    });
    return res.send(buf);
  } catch (err) {
    console.error('[assets/overlay-png]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate overlay PNG.' });
  }
});

// ── Product overlay PNG (static twin of the live /buy overlay widget) ────
//
// Used by routes/productLink.js when a creator's app can't load a live
// browser source (TikTok LIVE and most native mobile streaming apps) and
// the fan taps ?download=png instead. Visually matches the HTML overlay
// widget exactly — same brand bar, "Now Selling" bar, cover art, QR + link.
router.get('/product-overlay-png/:username/:productId', validateUsername, async (req, res) => {
  const { username, productId } = req.params;
  if (!PRODUCT_ID_RE.test(productId)) {
    return res.status(404).json({ success: false, message: 'Invalid product.' });
  }

  const creator = await getCreatorOrFail(username, res);
  if (!creator) return;

  const product = await db.getDigitalProduct(productId);
  if (!product || product.creator !== username || product.status !== 'active') {
    return res.status(404).json({ success: false, message: 'This product is no longer available.' });
  }

  try {
    const buf = await generateProductOverlayPng({
      product,
      buyUrl: getBuyUrl(username, productId),
    });
    res.set({
      'Content-Type':        'image/png',
      'Cache-Control':       CACHE,
      'Content-Disposition': `inline; filename="${creator.username}-${product.productId}-bayacash-product.png"`,
    });
    return res.send(buf);
  } catch (err) {
    console.error('[assets/product-overlay-png]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate product overlay PNG.' });
  }
});

// ── Products strip PNG (static twin of the live /tip/:username/products
// dashboard bar) ───────────────────────────────────────────────────────
//
// Used by routes/overlay.js when a creator's app can't load a live
// browser source (TikTok LIVE and most native mobile streaming apps) and
// they tap ?download=png instead. Pulls the creator's current active
// catalog fresh on every request — nothing to manually regenerate after
// adding, editing, or archiving a product.
router.get('/products-strip-png/:username', validateUsername, async (req, res) => {
  const creator = await getCreatorOrFail(req.params.username, res);
  if (!creator) return;

  try {
    const products = await digitalProducts.listStorefront(creator.username);
    const baseUrl = process.env.APP_BASE_URL || 'http://localhost:5000';
    const storeUrl = `${baseUrl}/store.html?user=${encodeURIComponent(creator.username)}`.replace(/^https?:\/\//, '');

    const buf = await generateProductsStripPng({ products, storeUrl });
    res.set({
      'Content-Type':        'image/png',
      'Cache-Control':       CACHE,
      'Content-Disposition': `inline; filename="${creator.username}-bayacash-products.png"`,
    });
    return res.send(buf);
  } catch (err) {
    console.error('[assets/products-strip-png]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate products strip PNG.' });
  }
});

// ── Corner payment box (OBS image overlay) ────────────────────────────────
router.get('/payment-box/:username', validateUsername, async (req, res) => {
  const creator = await getCreatorOrFail(req.params.username, res);
  if (!creator) return;

  try {
    const methods = getSupportedMethods(creator.country);
    const buf = await generatePaymentBox({
      username: creator.username,
      currency: creator.currency,
      methods,
      checkoutUrl: getCheckoutUrl(creator.username),
    });
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': CACHE });
    return res.send(buf);
  } catch (err) {
    console.error('[assets/payment-box]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate payment box.' });
  }
});

// ── Bottom instruction bar (OBS image overlay) ────────────────────────────
router.get('/bottom-bar/:username', validateUsername, async (req, res) => {
  const creator = await getCreatorOrFail(req.params.username, res);
  if (!creator) return;

  try {
    const buf = await generateBottomBar({ username: creator.username });
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': CACHE });
    return res.send(buf);
  } catch (err) {
    console.error('[assets/bottom-bar]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate bottom bar.' });
  }
});

// ── OG banner (link unfurl + downloadable PNG) ────────────────────────────
router.get('/og-banner/:username', validateUsername, async (req, res) => {
  const creator = await getCreatorOrFail(req.params.username, res);
  if (!creator) return;

  const platform = VALID_PLATFORMS.has(req.query.platform) ? req.query.platform : 'kick';

  try {
    const methods = getSupportedMethods(creator.country);
    const buf = await generateOGBanner({
      username: creator.username,
      currency: creator.currency,
      methods,
      checkoutUrl: getCheckoutUrl(creator.username),
      platform,
    });
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': CACHE });
    return res.send(buf);
  } catch (err) {
    console.error('[assets/og-banner]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to generate OG banner.' });
  }
});

module.exports = router;
