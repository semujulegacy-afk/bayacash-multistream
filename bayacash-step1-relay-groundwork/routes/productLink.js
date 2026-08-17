// routes/productLink.js
//
// ONE URL — same three jobs /tip/:username already does, but for a single
// digital product instead of a tip:
//   /buy/:username/:productId
//     → OBS/browser source (User-Agent has OBS/CEF/QtWebEngine, or ?source=obs)
//       → transparent HTML overlay widget, pinned on stream — "now selling"
//         card for this one product, stays up permanently (not a toast)
//     → ?download=png
//       → downloadable PNG twin for native app streamers (TikTok LIVE etc.)
//       → everything else (fan tap from bio/description/comments, or a
//       →  scan of the QR shown on either overlay above)
//       → 45% bottom-sheet buy page for this one product, stream plays behind
//
// Mirrors routes/overlay.js's /tip pattern deliberately — same brand bar,
// same OBS-detection, same escaping discipline — so a creator who already
// has a tip overlay pinned to their stream can drop a product link in
// right next to it and it looks like part of the same product family.

const express = require('express');
const QRCode  = require('qrcode');
const router  = express.Router();
const db      = require('../services/db');
const { validateUsername } = require('../middleware/validate');
const { escapeHtml, escapeJsString, isOBS } = require('./overlay');

// Public product ids look like "prod_xxxxx" — see PRODUCT_ID_RE in
// middleware/validate.js (sanitizeProductId). Kept in sync with that here
// since this is a URL param, not a body field validateTipRequest can touch.
const PRODUCT_ID_RE = /^prod_[a-zA-Z0-9_-]{1,60}$/;

const METHOD_LABELS = {
  MOBILE_MONEY:   '📱 Mobile Money',
  CARD:           '💳 Card',
  PIX:            '⚡ Pix',
  LOCAL_TRANSFER: '🏦 Bank Transfer',
  LOCAL_WALLET:   '📲 Wallet',
};
const METHOD_NEEDS_PHONE = new Set(['MOBILE_MONEY']);

// Looks up the creator + product and confirms the product actually
// belongs to that creator and is still for sale. Shared by every mode
// below so a stale/deleted/paused product 404s consistently everywhere
// (overlay, PNG, and buy page) instead of only on the checkout call.
async function loadCreatorAndProduct(username, productId) {
  const creator = await db.getCreator(username);
  if (!creator) return { error: 'creator' };

  const product = await db.getDigitalProduct(productId);
  if (!product || product.creator !== username || product.status !== 'active') {
    return { error: 'product' };
  }

  return { creator, product };
}

function notFoundPage(message) {
  return (
    '<body style="background:#000;color:#ff5c5c;font-family:sans-serif;padding:20px">' +
    '<h2>' + escapeHtml(message) + '</h2></body>'
  );
}

// ── Main route ────────────────────────────────────────────────────────────────
router.get('/:username/:productId', validateUsername, async (req, res) => {
  const { username, productId } = req.params;

  if (!PRODUCT_ID_RE.test(productId)) {
    return res.status(404).send(notFoundPage('Product not found.'));
  }

  const { creator, product, error } = await loadCreatorAndProduct(username, productId);
  if (error === 'creator') {
    return res.status(404).send(notFoundPage(`Creator @${username} not found`));
  }
  if (error === 'product') {
    return res.status(404).send(notFoundPage('This product is no longer available.'));
  }

  const baseUrl = process.env.APP_BASE_URL || 'http://localhost:5000';
  const buyUrl  = `${baseUrl}/buy/${encodeURIComponent(username)}/${encodeURIComponent(productId)}`;
  const shortUrl = buyUrl.replace(/^https?:\/\//, '');

  // QR code — dark on white, fan scans this off the stream to buy
  const qrDataUrl = await QRCode.toDataURL(buyUrl, {
    width: 180, margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
  });

  // ── PNG download for native app streamers (TikTok LIVE etc.) ──────────────
  if (req.query.download === 'png') {
    return res.redirect(`/api/assets/product-overlay-png/${encodeURIComponent(username)}/${encodeURIComponent(productId)}`);
  }

  // ── OBS browser source → transparent overlay widget, pinned on stream ─────
  if (isOBS(req)) {
    return res.send(buildProductOverlayWidget({ creator, product, buyUrl, shortUrl, qrDataUrl }));
  }

  // ── Fan tap → bottom-sheet buy page for this one product ──────────────────
  return res.send(buildProductBuySheet({ creator, product, buyUrl, shortUrl, qrDataUrl }));
});

// ══════════════════════════════════════════════════════════════════════════════
// OBS OVERLAY WIDGET — transparent 1920×1080 page, widget pinned bottom-left
// (the /tip widget already owns bottom-right — see routes/overlay.js — so a
// creator running both at once doesn't get overlapping boxes). Stays visible
// permanently, same as the tip widget: this is a "now selling" card, not a
// one-off alert toast.
// ══════════════════════════════════════════════════════════════════════════════
function buildProductOverlayWidget({ creator, product, buyUrl, shortUrl, qrDataUrl }) {
  const coverBlock = product.coverImageUrl
    ? `<img class="cover" src="${escapeHtml(product.coverImageUrl)}" alt="">`
    : `<div class="cover placeholder">${product.type === 'MUSIC' ? '\u266A' : product.type === 'VIDEO' ? '\uD83C\uDFAC' : '\uD83D\uDED2'}</div>`;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }

  html, body {
    background: transparent !important;
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    font-family: 'Arial Black', Arial, sans-serif;
  }

  /* Widget — bottom-left corner, permanently visible */
  .widget {
    position: absolute;
    bottom: 32px;
    left: 32px;
    width: 296px;
    background: rgba(6, 6, 6, 0.92);
    border: 2px solid #00FF88;
    border-radius: 14px;
    overflow: hidden;
    box-shadow: 0 0 40px rgba(0,255,136,0.2), 0 8px 32px rgba(0,0,0,0.7);
    animation: borderPulse 3s ease-in-out infinite;
  }

  @keyframes borderPulse {
    0%,100% { border-color: #00FF88; box-shadow: 0 0 20px rgba(0,255,136,0.2); }
    50%      { border-color: #00ffaa; box-shadow: 0 0 44px rgba(0,255,136,0.45); }
  }

  .brand-bar {
    background: #000;
    padding: 8px 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid rgba(0,255,136,0.18);
  }
  .brand-name { font-size: 17px; font-weight: 900; color: #00FF88; letter-spacing: 0.1em; text-transform: uppercase; line-height: 1; }
  .brand-sub  { font-size: 7px; color: #3a3a3a; letter-spacing: 0.12em; text-transform: uppercase; margin-top: 2px; }

  .selling-bar {
    background: #00FF88;
    padding: 6px 12px;
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .selling-bar .icon { font-size: 12px; }
  .selling-bar .label { font-size: 10px; font-weight: 900; color: #000; letter-spacing: 0.13em; text-transform: uppercase; }

  .product-row {
    display: flex;
    gap: 10px;
    padding: 10px 12px;
    align-items: center;
  }
  .cover {
    width: 58px; height: 58px;
    border-radius: 8px;
    object-fit: cover;
    flex-shrink: 0;
  }
  .cover.placeholder {
    display: flex; align-items: center; justify-content: center;
    background: #111;
    color: #00FF88;
    font-size: 24px;
  }
  .product-info { flex: 1; overflow: hidden; }
  .product-title {
    font-size: 12px; font-weight: 900; color: #fff;
    line-height: 1.3;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .product-price {
    margin-top: 4px;
    font-size: 12px; font-weight: 900; color: #00FF88;
  }

  .bottom-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px 10px;
    border-top: 1px solid rgba(255,255,255,0.06);
  }
  .qr-wrap { background: #fff; border-radius: 8px; padding: 5px; flex-shrink: 0; }
  .qr-wrap img { width: 78px; height: 78px; display: block; }
  .right-col { flex: 1; overflow: hidden; }
  .scan-label { font-size: 8px; color: #666; text-transform: uppercase; letter-spacing: 0.09em; margin-bottom: 3px; }
  .link-text { font-size: 9px; font-weight: 700; color: #00FF88; word-break: break-all; line-height: 1.35; margin-bottom: 5px; }
  .tap-label { font-size: 8.5px; font-weight: 900; color: #fff; text-transform: uppercase; letter-spacing: 0.07em; }
</style>
</head>
<body>
  <div class="widget">
    <div class="brand-bar">
      <div>
        <div class="brand-name">BayaCash</div>
        <div class="brand-sub">Creator Payments</div>
      </div>
    </div>
    <div class="selling-bar">
      <span class="icon">🛒</span>
      <span class="label">Now Selling</span>
    </div>
    <div class="product-row">
      ${coverBlock}
      <div class="product-info">
        <div class="product-title">${escapeHtml(product.title)}</div>
        <div class="product-price">${escapeHtml(product.price)} ${escapeHtml(product.currency)}</div>
      </div>
    </div>
    <div class="bottom-row">
      <div class="qr-wrap"><img src="${qrDataUrl}" alt=""></div>
      <div class="right-col">
        <div class="scan-label">Scan QR or tap link ↓</div>
        <div class="link-text">${escapeHtml(shortUrl)}</div>
        <div class="tap-label">📲 Buy Instantly</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

// ══════════════════════════════════════════════════════════════════════════════
// FAN BUY SHEET — bottom-sheet purchase page for one product. Same shape as
// routes/overlay.js's tip bottom sheet (scrim + drag pill + brand bar), but
// the form sells this one product instead of taking a free-form tip amount:
// price is fixed and shown, not editable — real price is still resolved
// server-side from productId (see services/digitalProducts.js
// resolvePurchaseAmount()), this page never sends its own amount.
// ══════════════════════════════════════════════════════════════════════════════
function buildProductBuySheet({ creator, product, buyUrl, shortUrl, qrDataUrl }) {
  const methodOptions = (creator.supportedMethods || ['CARD']).map(m =>
    `<option value="${m}">${METHOD_LABELS[m] || m}</option>`
  ).join('');

  const coverBlock = product.coverImageUrl
    ? `<img class="cover" src="${escapeHtml(product.coverImageUrl)}" alt="">`
    : `<div class="cover placeholder">${product.type === 'MUSIC' ? '\u266A' : product.type === 'VIDEO' ? '\uD83C\uDFAC' : '\uD83D\uDED2'}</div>`;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="theme-color" content="#000000">
<title>${escapeHtml(product.title)} · @${escapeHtml(creator.username)} · BayaCash</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; -webkit-tap-highlight-color:transparent; }

  html, body { height: 100%; background: transparent; font-family: -apple-system, 'SF Pro Display', Arial, sans-serif; }
  body { display: flex; flex-direction: column; justify-content: flex-end; }

  .scrim { position: fixed; inset: 0; background: rgba(0,0,0,0.4); }

  .sheet {
    position: relative;
    background: #0a0a0a;
    border-top: 1px solid rgba(0,255,136,0.2);
    border-radius: 20px 20px 0 0;
    max-height: 50vh;
    overflow-y: auto;
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
  .pill { width: 36px; height: 4px; background: #333; border-radius: 2px; margin: 8px auto; }

  .product-header {
    display: flex; gap: 12px; align-items: center;
    padding: 4px 16px 12px;
  }
  .cover { width: 52px; height: 52px; border-radius: 8px; object-fit: cover; flex-shrink: 0; }
  .cover.placeholder { display: flex; align-items: center; justify-content: center; background: #111; color: #00FF88; font-size: 22px; }
  .product-title { font-size: 14px; font-weight: 800; color: #fff; line-height: 1.3; }
  .product-price { margin-top: 3px; font-size: 13px; font-weight: 900; color: #00FF88; }

  .form-body { padding: 4px 16px 16px; display: flex; flex-direction: column; gap: 10px; }
  input, select {
    width: 100%;
    background: #111;
    border: 1px solid #222;
    border-radius: 10px;
    padding: 13px 12px;
    font-size: 14px;
    color: #fff;
    outline: none;
    -webkit-appearance: none;
  }
  input:focus, select:focus { border-color: #00FF88; }
  input::placeholder { color: #3a3a3a; }
  label { font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 2px; display: block; }
  #phone-row { display: none; }

  .btn-pay {
    width: 100%;
    padding: 16px;
    background: #00FF88;
    color: #000;
    font-size: 16px;
    font-weight: 900;
    border: none;
    border-radius: 12px;
    cursor: pointer;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    transition: opacity 0.15s, transform 0.1s;
    -webkit-appearance: none;
  }
  .btn-pay:active { transform: scale(0.98); }
  .btn-pay:disabled { opacity: 0.4; }

  .fee-note { text-align: center; font-size: 10px; color: #3a3a3a; }

  .status { margin: 0 16px; padding: 10px 14px; border-radius: 8px; font-size: 12px; font-weight: 600; display: none; line-height: 1.4; }
  .status.err  { background: rgba(255,60,60,0.1);  color: #ff5c5c; display:block; border-left: 3px solid #ff5c5c; }
  .status.ok   { background: rgba(0,255,136,0.08); color: #00FF88; display:block; border-left: 3px solid #00FF88; }
  .status.info { background: rgba(255,255,255,0.04); color: #888; display:block; }

  .done { text-align: center; padding: 24px 16px 20px; display: none; }
  .done-icon { font-size: 44px; color: #00FF88; margin-bottom: 10px; line-height:1; }
  .done-title { font-size: 17px; font-weight: 800; color: #fff; margin-bottom: 6px; }
  .done-ref   { font-size: 11px; color: #555; line-height: 1.6; white-space: pre-line; }
  .done-close { font-size: 11px; color: #333; margin-top: 10px; }
</style>
</head>
<body>

<div class="scrim" onclick="tryClose()"></div>

<div class="sheet">
  <div class="pill"></div>

  <div style="background:#000;padding:8px 16px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(0,255,136,0.15)">
    <div>
      <div style="font-size:16px;font-weight:900;color:#00FF88;letter-spacing:0.1em;text-transform:uppercase;line-height:1">BayaCash</div>
      <div style="font-size:7px;color:#333;letter-spacing:0.1em;text-transform:uppercase;margin-top:2px">Creator Store</div>
    </div>
    <div style="font-size:10px;color:#444;letter-spacing:0.06em">🛒 Instant Download</div>
  </div>

  <div class="product-header">
    ${coverBlock}
    <div>
      <div class="product-title">${escapeHtml(product.title)}</div>
      <div class="product-price">${escapeHtml(product.price)} ${escapeHtml(product.currency)}</div>
    </div>
  </div>

  <div id="main-form">
    <div class="form-body">
      <div>
        <label>Payment method</label>
        <select id="method" onchange="togglePhone()">${methodOptions}</select>
      </div>

      <div id="phone-row">
        <label>Mobile money number</label>
        <input type="tel" id="phone" placeholder="e.g. +256700000000" inputmode="tel">
      </div>

      <div>
        <label>Email (for your receipt + download link)</label>
        <input type="email" id="email" placeholder="you@example.com" inputmode="email">
      </div>

      <button class="btn-pay" id="btn-pay" onclick="buy()">🛒 Buy — ${escapeHtml(product.price)} ${escapeHtml(product.currency)}</button>
      <div class="fee-note">Instant download link sent to your email after payment</div>
    </div>

    <div class="status" id="status"></div>
  </div>

  <div class="done" id="done">
    <div class="done-icon">✓</div>
    <div class="done-title" id="done-title"></div>
    <div class="done-ref" id="done-ref"></div>
    <div class="done-close">Closing in 4 seconds…</div>
  </div>
</div>

<script>
const username  = '${escapeJsString(creator.username)}';
const productId = '${escapeJsString(product.productId)}';
const price     = '${escapeJsString(product.price)}';
const currency  = '${escapeJsString(product.currency)}';

function tryClose() {
  if (window.history.length > 1) window.history.back();
  else window.close();
}

function togglePhone() {
  const m = document.getElementById('method').value;
  document.getElementById('phone-row').style.display = m === 'MOBILE_MONEY' ? 'block' : 'none';
}

function showStatus(msg, type) {
  const s = document.getElementById('status');
  s.textContent = msg;
  s.className = 'status ' + type;
}

async function buy() {
  const method = document.getElementById('method').value;
  const phone  = document.getElementById('phone').value.trim();
  const email  = document.getElementById('email').value.trim();
  const btn    = document.getElementById('btn-pay');

  if (!email) return showStatus('Enter your email so we can send the download link.', 'err');
  if (method === 'MOBILE_MONEY' && !phone) return showStatus('Enter your mobile number.', 'err');

  btn.disabled = true;
  btn.textContent = 'Connecting…';
  showStatus('Connecting to payment network…', 'info');

  try {
    const res = await fetch('/api/checkout/process-tip', {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({
        username,
        productId,
        paymentMethod: method,
        payerEmail:    email,
        payerPhone:    phone || undefined,
      }),
    });

    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message);

    // Provider needs redirect (Paystack, Mercado Pago, Xendit)
    if (data.redirectUrl) {
      showStatus('Redirecting to payment page…', 'info');
      setTimeout(() => { window.location.href = data.redirectUrl; }, 500);
      return;
    }

    document.getElementById('main-form').style.display = 'none';
    document.getElementById('status').style.display    = 'none';
    const done = document.getElementById('done');
    done.style.display = 'block';
    document.getElementById('done-title').textContent = 'Purchase confirmed!';
    document.getElementById('done-ref').textContent =
      'Ref: ' + data.transactionId + '\\n' + price + ' ' + currency + '\\nDownload link sent to ' + email;

    setTimeout(tryClose, 4000);

  } catch(err) {
    showStatus(err.message || 'Something went wrong. Please try again.', 'err');
    btn.disabled = false;
    btn.textContent = '🛒 Buy — ' + price + ' ' + currency;
  }
}

togglePhone();
</script>
</body>
</html>`;
}

module.exports = router;
