// routes/overlay.js
//
// ONE URL — three jobs:
//   /tip/:username
//     → OBS/browser source (User-Agent has OBS/CEF/QtWebEngine, or ?source=obs)
//       → transparent HTML overlay widget for stream
//     → ?download=png
//       → downloadable PNG overlay for native app streamers (TikTok LIVE etc.)
//     → everything else (fan tap from description/bio/comments)
//       → 40% bottom-sheet tip page, stream plays behind
//
//   /tip/:username/products — second, separate link, opt-in (see below).
//     → OBS/browser source → transparent horizontal dashboard-bar widget
//     → ?download=png → downloadable PNG twin, same as the tip link, for
//       native app streamers whose apps can't load a live browser source

const express = require('express');
const QRCode  = require('qrcode');
const Decimal = require('decimal.js');
const router  = express.Router();
const db      = require('../services/db');
const alertBus = require('../services/alertBus');
const digitalProducts = require('../services/digitalProducts');
const { validateUsername } = require('../middleware/validate');

// ── HTML / JS escaping helpers ────────────────────────────────────────────────
//
// Any creator-controlled field interpolated into this file's HTML/JS templates
// (currency, country, or anything else that isn't already locked down by a
// strict regex like USERNAME_RE) MUST go through one of these first. Do not
// assume a field is "safe" just because it looks like a short code — validate
// at the source (routes/auth.js) AND escape at the point of interpolation, so
// a single missed validation elsewhere in the app can't turn into stored XSS
// on this public, unauthenticated page.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// For interpolating into a single-quoted JS string literal inside a <script>
// block. Escapes HTML-significant characters too, so the value is also safe
// if that same string is ever echoed back into the DOM.
function escapeJsString(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/</g, '\\u003C')
    .replace(/>/g, '\\u003E')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

// ── Provider display config ───────────────────────────────────────────────────
const ALL_PROVIDERS = [
  { key: 'pawapay',     label: 'PawaPay',      color: '#00A86B', text: '#fff' },
  { key: 'paystack',    label: 'Paystack',      color: '#00C3F7', text: '#000' },
  { key: 'xendit',      label: 'Xendit',        color: '#003DF5', text: '#fff' },
  { key: 'mercadopago', label: 'Mercado Pago',  color: '#009EE3', text: '#fff' },
  { key: 'stripe',      label: 'Card',          color: '#635BFF', text: '#fff' },
  { key: 'tap',         label: 'Tap Payments',  color: '#E8282B', text: '#fff' },
];

function getProviderChips(creator) {
  // Use creator's supportedMethods to pick relevant providers
  const methods = creator.supportedMethods || ['CARD'];
  const methodToProvider = {
    MOBILE_MONEY:   ['pawapay', 'paystack'],
    CARD:           ['stripe'],
    PIX:            ['mercadopago'],
    LOCAL_TRANSFER: ['paystack'],
    // 'LOCAL_WALLET' is the key that actually appears in
    // creator.supportedMethods for Southeast Asia (see providerRouter.js /
    // assets.js) — 'WALLET' never does. Keeping both here defensively.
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

// ── OBS detection ─────────────────────────────────────────────────────────────
function isOBS(req) {
  const ua = (req.headers['user-agent'] || '').toLowerCase();
  return (
    req.query.source === 'obs' ||
    ua.includes('obs')             ||
    ua.includes('streamlabs')      ||
    ua.includes('streamelements')  ||
    ua.includes('qtwebengine')     ||
    ua.includes('cef/')
  );
}

// ── Digital products strip (music/beats + digital merch) ───────────────────
// GET /overlay/:username/products
// A SECOND, separate OBS browser source from the main tip overlay above —
// this is by design two links, not one: BayaCash is a tipping platform by
// default, digital products are opt-in, so a creator only ever gets/uses
// this second link once they've actually added a product. It never merges
// into /tip's widget. Sized like a real horizontal dashboard bar (1300x150)
// so it's readable at a glance on stream, but the page itself is exactly
// that box — not a 1920x1080 canvas — so as an OBS/Streamlabs source sized
// to match, it only ever occupies that bar's footprint, same restraint as
// the tip widget, never the whole stream. Auto-scrolling ticker through the
// creator's active products (services/digitalProducts.js listStorefront),
// cover art + title + price, plus a QR/link block (same anatomy as the tip
// widget's bottom row) pointing at the full storefront (public/store.html).
router.get('/:username/products', validateUsername, async (req, res) => {
  const { username } = req.params;
  const creator = await db.getCreator(username);

  if (!creator) {
    const safeUsername = escapeHtml(username);
    return res.status(404).send(
      '<body style="background:#000;color:#ff5c5c;font-family:sans-serif;padding:20px">' +
      '<h2>Creator @' + safeUsername + ' not found</h2></body>'
    );
  }

  const products = await digitalProducts.listStorefront(username);
  const baseUrl = process.env.APP_BASE_URL || 'http://localhost:5000';
  const storeUrl = `${baseUrl}/store.html?user=${encodeURIComponent(username)}`;
  const shortStoreUrl = storeUrl.replace(/^https?:\/\//, '');

  const qrDataUrl = await QRCode.toDataURL(storeUrl, {
    width: 160, margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
  });

  // ── PNG download for native app streamers (TikTok LIVE etc.) ──────────────
  // Same idea as the tip link's ?download=png — an app that can't load a
  // live browser source gets a static image instead, auto-regenerated from
  // whatever's currently listed each time it's fetched.
  if (req.query.download === 'png') {
    return res.redirect(`/api/assets/products-strip-png/${username}`);
  }

  return res.send(buildProductsStrip({ creator, products, storeUrl: shortStoreUrl, qrDataUrl }));
});

// ══════════════════════════════════════════════════════════════════════════════
// PRODUCTS STRIP — 1300×150 horizontal dashboard-bar OBS overlay. Not a
// storefront, not a checkout — a ticker advertising what's for sale plus a
// QR/link block, driving fans to the storeUrl to actually buy. Bigger and
// more legible than a tiny ticker, but still a fraction of a 1920x1080
// stream canvas — same restrained footprint idea as the tip widget.
// ══════════════════════════════════════════════════════════════════════════════
function buildProductsStrip({ creator, products, storeUrl, qrDataUrl }) {
  const cur = escapeHtml((creator.currency || '').toUpperCase());

  const cards = products.length
    ? products.map(p => `
        <div class="card">
          ${p.coverImageUrl ? `<img class="cover" src="${escapeHtml(p.coverImageUrl)}" alt="">` : `<div class="cover placeholder">${p.type === 'MUSIC' ? '\u266A' : p.type === 'VIDEO' ? '\uD83C\uDFAC' : '\uD83D\uDED2'}</div>`}
          <div class="meta">
            <span class="title">${escapeHtml(p.title)}</span>
            <span class="price">${escapeHtml(p.price)} ${cur}</span>
          </div>
        </div>`).join('')
    : `<div class="card empty"><span class="title">No products listed yet</span></div>`;

  // Duplicate the card list once so the CSS marquee loop is seamless
  // (scrolls the first copy fully off before the identical second copy
  // catches up — standard ticker technique, no JS needed).
  const track = cards + cards;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  html, body {
    background: transparent !important;
    width: 1300px;
    height: 150px;
    overflow: hidden;
    font-family: Arial, sans-serif;
  }
  .strip {
    width: 1300px;
    height: 150px;
    background: rgba(6,6,6,0.88);
    border: 2px solid #00FF88;
    border-radius: 12px;
    display: flex;
    align-items: center;
    overflow: hidden;
    position: relative;
  }
  .label {
    flex: 0 0 auto;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 0 16px;
    background: #000;
    color: #00FF88;
    border-right: 1px solid rgba(0,255,136,0.25);
  }
  .label .icon { font-size: 20px; margin-bottom: 4px; }
  .label .text {
    font-size: 13px;
    font-weight: 900;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .track-wrap {
    flex: 1 1 auto;
    height: 100%;
    overflow: hidden;
    position: relative;
  }
  .track {
    display: flex;
    align-items: center;
    height: 100%;
    width: max-content;
    animation: scroll 28s linear infinite;
  }
  @keyframes scroll {
    from { transform: translateX(0); }
    to   { transform: translateX(-50%); }
  }
  .card {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 20px;
    height: 100%;
    border-right: 1px solid rgba(255,255,255,0.08);
  }
  .card.empty { color: #888; font-size: 13px; }
  .cover {
    width: 92px; height: 92px;
    border-radius: 8px;
    object-fit: cover;
    flex: 0 0 auto;
  }
  .cover.placeholder {
    display: flex; align-items: center; justify-content: center;
    background: #111;
    color: #00FF88;
    font-size: 30px;
  }
  .meta { display: flex; flex-direction: column; gap: 3px; }
  .title {
    color: #fff;
    font-size: 16px;
    font-weight: 700;
    max-width: 240px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .price {
    color: #00FF88;
    font-size: 14px;
    font-weight: 700;
  }
  .qr-block {
    flex: 0 0 auto;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 16px;
    background: #000;
    border-left: 1px solid rgba(0,255,136,0.25);
  }
  .qr-block img { width: 88px; height: 88px; border-radius: 6px; display: block; background: #fff; padding: 4px; }
  .qr-meta { display: flex; flex-direction: column; gap: 4px; max-width: 130px; }
  .qr-meta .scan { font-size: 9px; color: #666; text-transform: uppercase; letter-spacing: 0.08em; }
  .qr-meta .link { font-size: 10px; font-weight: 700; color: #00FF88; word-break: break-all; line-height: 1.35; }
</style>
</head>
<body>
  <div class="strip">
    <div class="label"><span class="icon">🛒</span><span class="text">Shop</span></div>
    <div class="track-wrap">
      <div class="track">${track}</div>
    </div>
    <div class="qr-block">
      <img src="${qrDataUrl}" alt="">
      <div class="qr-meta">
        <div class="scan">Scan to shop</div>
        <div class="link">${escapeHtml(storeUrl)}</div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

// ── Live tip alerts (SSE) ──────────────────────────────────────────────────
// The OBS overlay widget (buildOverlayWidget below) opens a persistent
// connection here and shows an animated "New Tip!" popup + sound the moment
// a tip is credited — see alertBus.publish() calls in routes/webhooks.js.
router.get('/:username/events', validateUsername, async (req, res) => {
  const { username } = req.params;
  const creator = await db.getCreator(username);
  if (!creator) return res.status(404).end();

  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection:      'keep-alive',
    // Disable response buffering on nginx/other reverse proxies so alerts
    // arrive immediately instead of sitting in a proxy buffer.
    'X-Accel-Buffering': 'no',
  });
  res.write('\n');

  const unsubscribe = alertBus.subscribe(username, res);

  // Heartbeat comment every 20s — keeps the connection alive through
  // proxies/load balancers that close idle connections, without triggering
  // the overlay's onmessage handler (SSE comment lines start with ':').
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* connection already gone */ }
  }, 20_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

// ── Main route ────────────────────────────────────────────────────────────────
router.get('/:username', validateUsername, async (req, res) => {
  const { username } = req.params;
  const creator = await db.getCreator(username);

  if (!creator) {
    // validateUsername (above) already guarantees `username` is
    // [a-zA-Z0-9_]{3,32} by this point, but escape anyway as
    // defense-in-depth — this string is otherwise concatenated
    // directly into an HTML response.
    const safeUsername = String(username).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
    return res.status(404).send(
      '<body style="background:#000;color:#ff5c5c;font-family:sans-serif;padding:20px">' +
      '<h2>Creator @' + safeUsername + ' not found</h2></body>'
    );
  }

  const baseUrl = process.env.APP_BASE_URL || 'http://localhost:5000';
  const tipUrl  = `${baseUrl}/tip/${username}`;
  const shortUrl = tipUrl.replace(/^https?:\/\//, ''); // strip https:// for display

  // QR code — dark on white, fan scans this on stream
  const qrDataUrl = await QRCode.toDataURL(tipUrl, {
    width: 180, margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
  });

  const providers = getProviderChips(creator);
  const goal = await db.getActiveGoal(username);
  // 'today' as the closest available proxy for "this stream" — BayaCash has
  // no concept of stream sessions, only tip timestamps. See getLeaderboard()
  // in services/db.js for the period options and their meaning.
  const leaderboard = await db.getLeaderboard(username, 'today', 5);

  // ── PNG download for native app streamers (TikTok LIVE etc.) ──────────────
  if (req.query.download === 'png') {
    // Redirect to the assets route which generates the PNG server-side
    return res.redirect(`/api/assets/overlay-png/${username}`);
  }

  // ── OBS browser source → transparent overlay widget ───────────────────────
  if (isOBS(req)) {
    return res.send(buildOverlayWidget({ creator, tipUrl, shortUrl, qrDataUrl, providers, goal, leaderboard }));
  }

  // ── Fan tap → 40% bottom-sheet tip page ───────────────────────────────────
  return res.send(buildBottomSheet({ creator, tipUrl, shortUrl, qrDataUrl, providers, goal, leaderboard }));
});

// ══════════════════════════════════════════════════════════════════════════════
// OBS OVERLAY WIDGET
// Transparent 1920×1080 page — widget sits bottom-right corner permanently
// Shows: INSTANT SUPPORT header, provider names, QR code, link, username
// ══════════════════════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════════════
// OBS OVERLAY WIDGET
// Transparent 1920×1080 — widget sits bottom-right corner permanently.
// Layout (top to bottom):
//   1. BAYACASH brand bar  ← people know the platform
//   2. ⚡ INSTANT SUPPORT green bar
//   3. @username
//   4. Provider name chips (Paystack · Xendit · PawaPay · Card etc.)
//   5. QR code + tip link text + currency
// ══════════════════════════════════════════════════════════════════════════════
// Renders the goal progress bar markup shared by both the OBS overlay and
// the fan-facing bottom sheet — same CSS classes both places (.goal-section
// etc.), so a single helper keeps the two in sync. Returns '' when there's
// no active goal, so callers can splice this in unconditionally.
// Renders the "Top Supporters" leaderboard panel — shared markup between
// the OBS overlay and the bottom sheet, same as renderGoalSection. Returns
// '' when there are no entries yet (nobody's tipped today), so the panel
// simply doesn't take up space rather than showing an empty box.
function renderLeaderboardSection(leaderboard) {
  if (!leaderboard || !leaderboard.entries || leaderboard.entries.length === 0) return '';

  const rows = leaderboard.entries.map(e => `
    <div class="lb-row">
      <span class="lb-rank">#${e.rank}</span>
      <span class="lb-name">${escapeHtml(e.name)}</span>
      <span class="lb-amount">${escapeHtml(leaderboard.currency)} ${e.total}</span>
    </div>`).join('');

  return `
  <div class="leaderboard-section" id="leaderboard-section">
    <div class="lb-title">🏆 Top Supporters Today</div>
    <div id="lb-rows">${rows}</div>
  </div>`;
}

function renderGoalSection(goal) {
  if (!goal) return '';

  const target  = new Decimal(goal.targetAmount);
  const current = new Decimal(goal.currentAmount);
  // Clamp to 100 — a goal can be over-funded (current > target) once the
  // last tip that completes it lands, and the bar shouldn't overflow.
  const pct = target.gt(0)
    ? Decimal.min(current.div(target).times(100), 100).toFixed(1)
    : '0';
  const completedClass = goal.status === 'completed' ? ' completed' : '';

  return `
  <div class="goal-section${completedClass}" id="goal-section" data-goal-id="${escapeHtml(goal.goalId)}">
    <div class="goal-label" id="goal-label">${goal.status === 'completed' ? '🎉 ' : ''}${escapeHtml(goal.label)}</div>
    <div class="goal-track">
      <div class="goal-fill" id="goal-fill" style="width:${pct}%"></div>
    </div>
    <div class="goal-amounts">
      <span id="goal-current">${escapeHtml(goal.currency)} ${current.toFixed(2)}</span>
      <span id="goal-target">of ${escapeHtml(goal.currency)} ${target.toFixed(2)}</span>
    </div>
  </div>`;
}

function buildOverlayWidget({ creator, tipUrl, shortUrl, qrDataUrl, providers, goal, leaderboard }) {
  const providerChips = providers.map(p =>
    `<span class="chip" style="background:${p.color};color:${p.text}">${p.label}</span>`
  ).join('');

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

  /* Widget — bottom-right corner, permanently visible */
  .widget {
    position: absolute;
    bottom: 32px;
    right: 32px;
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

  /* ── 1. BAYACASH brand bar ── */
  .brand-bar {
    background: #000;
    padding: 8px 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid rgba(0,255,136,0.18);
  }

  .brand-name {
    font-size: 17px;
    font-weight: 900;
    color: #00FF88;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    line-height: 1;
  }

  .brand-sub {
    font-size: 7px;
    color: #3a3a3a;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    margin-top: 2px;
  }

  .live-pill {
    display: flex;
    align-items: center;
    gap: 4px;
    background: rgba(255,59,48,0.12);
    border: 1px solid rgba(255,59,48,0.35);
    border-radius: 10px;
    padding: 3px 8px;
  }

  .live-dot {
    width: 6px; height: 6px;
    background: #FF3B30;
    border-radius: 50%;
    animation: blink 1s step-start infinite;
  }

  @keyframes blink { 50% { opacity: 0; } }

  .live-text {
    font-size: 8px;
    font-weight: 900;
    color: #FF3B30;
    letter-spacing: 0.1em;
  }

  /* ── 2. ⚡ INSTANT SUPPORT bar ── */
  .instant-bar {
    background: #00FF88;
    padding: 6px 12px;
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .instant-bar .bolt { font-size: 12px; }

  .instant-bar .label {
    font-size: 10px;
    font-weight: 900;
    color: #000;
    letter-spacing: 0.13em;
    text-transform: uppercase;
  }

  /* ── 3. @username ── */
  .username {
    padding: 7px 12px 3px;
    font-size: 13px;
    font-weight: 900;
    color: #fff;
    letter-spacing: 0.03em;
  }

  /* ── 4. Provider chips ── */
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 2px 12px 8px;
  }

  .chip {
    font-size: 8.5px;
    font-weight: 800;
    padding: 3px 7px;
    border-radius: 20px;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    white-space: nowrap;
  }

  /* ── 5. QR + link row ── */
  .bottom-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px 10px;
    border-top: 1px solid rgba(255,255,255,0.06);
  }

  .qr-wrap {
    background: #fff;
    border-radius: 8px;
    padding: 5px;
    flex-shrink: 0;
  }

  .qr-wrap img { width: 78px; height: 78px; display: block; }

  .right-col { flex: 1; overflow: hidden; }

  .scan-label {
    font-size: 8px;
    color: #666;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    margin-bottom: 3px;
  }

  .link-text {
    font-size: 9px;
    font-weight: 700;
    color: #00FF88;
    word-break: break-all;
    line-height: 1.35;
    margin-bottom: 5px;
  }

  .tap-label {
    font-size: 8.5px;
    font-weight: 900;
    color: #fff;
    text-transform: uppercase;
    letter-spacing: 0.07em;
  }

  .currency-badge {
    display: inline-block;
    margin-top: 5px;
    background: rgba(0,255,136,0.1);
    border: 1px solid rgba(0,255,136,0.25);
    color: #00FF88;
    font-size: 8px;
    font-weight: 800;
    padding: 2px 7px;
    border-radius: 10px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  /* ── 6. Goal progress bar — only rendered when a goal is active ── */
  .goal-section {
    padding: 8px 12px 10px;
    border-top: 1px solid rgba(255,255,255,0.06);
  }

  .goal-label {
    font-size: 9px;
    font-weight: 800;
    color: #fff;
    letter-spacing: 0.03em;
    margin-bottom: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .goal-track {
    position: relative;
    height: 10px;
    background: rgba(255,255,255,0.08);
    border-radius: 6px;
    overflow: hidden;
  }

  .goal-fill {
    position: absolute;
    top: 0; left: 0; bottom: 0;
    width: 0%; /* set inline by the client script / initial render */
    background: linear-gradient(90deg, #00FF88, #00ffaa);
    border-radius: 6px;
    transition: width 0.6s ease;
  }

  .goal-amounts {
    display: flex;
    justify-content: space-between;
    margin-top: 5px;
    font-size: 8px;
    font-weight: 800;
    color: #00FF88;
    letter-spacing: 0.04em;
  }

  .goal-section.completed .goal-label { color: #00FF88; }
  .goal-section.completed .goal-fill  { background: linear-gradient(90deg, #FFD700, #FFA500); }

  /* ── 7. Top supporters leaderboard — only rendered when there's data ── */
  .leaderboard-section {
    padding: 8px 12px 10px;
    border-top: 1px solid rgba(255,255,255,0.06);
  }

  .lb-title {
    font-size: 9px;
    font-weight: 800;
    color: #fff;
    letter-spacing: 0.03em;
    margin-bottom: 5px;
  }

  .lb-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 0;
    font-size: 9px;
    font-weight: 700;
  }

  .lb-rank {
    color: #666;
    width: 16px;
    flex-shrink: 0;
  }

  .lb-row:first-child .lb-rank { color: #FFD700; }

  .lb-name {
    color: #fff;
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .lb-amount {
    color: #00FF88;
    flex-shrink: 0;
  }

  /* ── Live tip alert — pops up top-center when a tip is credited ── */
  .tip-alert {
    position: absolute;
    top: 90px;
    left: 50%;
    transform: translateX(-50%) translateY(-24px) scale(0.92);
    opacity: 0;
    background: linear-gradient(135deg, #00FF88, #00cc6a);
    color: #000;
    padding: 22px 44px;
    border-radius: 18px;
    text-align: center;
    box-shadow: 0 16px 56px rgba(0,255,136,0.45), 0 4px 16px rgba(0,0,0,0.5);
    transition: opacity 0.4s ease, transform 0.4s ease;
    pointer-events: none;
  }

  .tip-alert.show {
    opacity: 1;
    transform: translateX(-50%) translateY(0) scale(1);
  }

  .tip-alert .alert-label {
    font-size: 13px;
    font-weight: 900;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    opacity: 0.72;
    margin-bottom: 5px;
  }

  .tip-alert .alert-amount {
    font-size: 38px;
    font-weight: 900;
    letter-spacing: 0.01em;
    line-height: 1;
  }
</style>
</head>
<body>
<div class="widget">

  <!-- 1. BayaCash brand — people know the platform -->
  <div class="brand-bar">
    <div>
      <div class="brand-name">BayaCash</div>
      <div class="brand-sub">Creator Payments</div>
    </div>
    <div class="live-pill">
      <span class="live-dot"></span>
      <span class="live-text">LIVE</span>
    </div>
  </div>

  <!-- 2. INSTANT SUPPORT action bar -->
  <div class="instant-bar">
    <span class="bolt">⚡</span>
    <span class="label">Instant Support</span>
  </div>

  <!-- 3. Creator username -->
  <div class="username">@${escapeHtml(creator.username)}</div>

  <!-- 4. Payment provider names -->
  <div class="chips">${providerChips}</div>

  <!-- 5. QR code + link -->
  <div class="bottom-row">
    <div class="qr-wrap">
      <img src="${qrDataUrl}" alt="Scan to tip">
    </div>
    <div class="right-col">
      <div class="scan-label">Scan QR or tap link ↓</div>
      <div class="link-text">${shortUrl}</div>
      <div class="tap-label">📲 Tip instantly</div>
      <div class="currency-badge">💱 ${escapeHtml(creator.currency)}</div>
    </div>
  </div>
${renderGoalSection(goal)}
${renderLeaderboardSection(leaderboard)}
</div>

<!-- Live tip alert — hidden until a tip lands, see script below -->
<div class="tip-alert" id="tip-alert">
  <div class="alert-label" id="tip-alert-label">⚡ New Tip!</div>
  <div class="alert-amount" id="tip-alert-amount"></div>
</div>

<script>
// ── Live tip alerts ─────────────────────────────────────────────────────────
// Connects to the SSE stream in routes/overlay.js. When a tip is credited
// (routes/webhooks.js calls alertBus.publish), a JSON payload arrives here
// and triggers a popup + chime. Multiple near-simultaneous tips queue and
// show one at a time rather than overlapping.
(function () {
  const alertQueue = [];
  let alertShowing = false;

  function playChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const now = ctx.currentTime;
      // Two-note ascending chime, synthesized — no audio file to host or license.
      [[0, 880], [0.12, 1318.5]].forEach(([offset, freq]) => {
        const osc  = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, now + offset);
        gain.gain.linearRampToValueAtTime(0.35, now + offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.5);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.5);
      });
    } catch (err) {
      // Web Audio unavailable — extremely rare in OBS's Chromium browser
      // source. The visual alert still shows; it's just silent.
    }
  }

  function showNextAlert() {
    if (alertShowing || alertQueue.length === 0) return;
    alertShowing = true;
    const tip = alertQueue.shift();

    const box = document.getElementById('tip-alert');
    // giftName is only present when the fan sent a catalog gift (see
    // services/giftCatalog.js) rather than a free-form custom amount —
    // show "sent the Phoenix!" instead of a generic tip line when we have it.
    document.getElementById('tip-alert-label').textContent =
      tip.giftName ? ('🎁 Sent ' + tip.giftName + '!') : '⚡ New Tip!';
    document.getElementById('tip-alert-amount').textContent =
      (tip.currency || '') + ' ' + (tip.amount || '');
    box.classList.add('show');
    playChime();

    setTimeout(function () {
      box.classList.remove('show');
      setTimeout(function () {
        alertShowing = false;
        showNextAlert();
      }, 450); // matches the CSS fade-out transition duration
    }, 5000);
  }

  // ── Live goal progress bar ────────────────────────────────────────────────
  // Handles three cases: (1) a tip lands and increments an existing bar,
  // (2) a creator sets a NEW goal while this overlay is already open — no
  // markup exists yet, so it's built here; (3) a creator resets/cancels
  // their goal — the bar is removed rather than left showing stale progress.
  function updateGoalUI(goal) {
    var section = document.getElementById('goal-section');

    if (!goal || goal.status === 'cancelled') {
      if (section) section.remove();
      return;
    }

    var target = parseFloat(goal.targetAmount) || 0;
    var current = parseFloat(goal.currentAmount) || 0;
    var pct = target > 0 ? Math.min((current / target) * 100, 100).toFixed(1) : '0';
    var isCompleted = goal.status === 'completed';

    if (!section) {
      section = document.createElement('div');
      section.id = 'goal-section';
      section.className = 'goal-section';
      section.innerHTML =
        '<div class="goal-label" id="goal-label"></div>' +
        '<div class="goal-track"><div class="goal-fill" id="goal-fill"></div></div>' +
        '<div class="goal-amounts"><span id="goal-current"></span><span id="goal-target"></span></div>';
      var widget = document.querySelector('.widget');
      if (widget) widget.appendChild(section);
    }

    section.classList.toggle('completed', isCompleted);
    // textContent, not innerHTML — goal.label/currency come from the server
    // over SSE, so this is the client-side equivalent of the escapeHtml()
    // used for the initial server-rendered markup.
    document.getElementById('goal-label').textContent = (isCompleted ? '🎉 ' : '') + (goal.label || '');
    document.getElementById('goal-fill').style.width = pct + '%';
    document.getElementById('goal-current').textContent = (goal.currency || '') + ' ' + current.toFixed(2);
    document.getElementById('goal-target').textContent = 'of ' + (goal.currency || '') + ' ' + target.toFixed(2);

    if (isCompleted) playChime(); // same chime as a tip alert — goal completion deserves a sound too
  }

  // ── Leaderboard refresh ──────────────────────────────────────────────────
  // Unlike the goal bar, ranking changes aren't pushed over SSE (a rank
  // shuffle needs the full sorted list re-fetched, not a single delta) — so
  // this polls instead. 60s keeps well within adminLimiter's 30-req/15min
  // budget on /api/leaderboard (server.js) alongside any other calls this
  // same IP might make.
  function refreshLeaderboard() {
    fetch('/api/leaderboard/${escapeJsString(creator.username)}?period=today&limit=5')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !data.success || !data.entries) return;

        let section = document.getElementById('leaderboard-section');

        if (data.entries.length === 0) {
          if (section) section.remove();
          return;
        }

        if (!section) {
          section = document.createElement('div');
          section.id = 'leaderboard-section';
          section.className = 'leaderboard-section';
          section.innerHTML = '<div class="lb-title">🏆 Top Supporters Today</div><div id="lb-rows"></div>';
          const widget = document.querySelector('.widget');
          if (widget) widget.appendChild(section);
        }

        const rowsEl = document.getElementById('lb-rows');
        rowsEl.innerHTML = ''; // rebuilt below via textContent, not string concat — no injection risk from fan-typed names
        data.entries.forEach(function (entry) {
          const row = document.createElement('div');
          row.className = 'lb-row';

          const rank = document.createElement('span');
          rank.className = 'lb-rank';
          rank.textContent = '#' + entry.rank;

          const name = document.createElement('span');
          name.className = 'lb-name';
          name.textContent = entry.name;

          const amount = document.createElement('span');
          amount.className = 'lb-amount';
          amount.textContent = data.currency + ' ' + entry.total;

          row.appendChild(rank);
          row.appendChild(name);
          row.appendChild(amount);
          rowsEl.appendChild(row);
        });
      })
      .catch(function () { /* transient network error — next 60s poll retries */ });
  }
  setInterval(refreshLeaderboard, 60000);

  try {
    const es = new EventSource('/tip/${escapeJsString(creator.username)}/events');
    es.onmessage = function (e) {
      try {
        const payload = JSON.parse(e.data);
        if (payload.type === 'goal_progress') {
          updateGoalUI(payload.status === 'cancelled' ? null : payload);
          return;
        }
        alertQueue.push(payload);
        showNextAlert();
      } catch (err) {
        // Malformed payload — skip it, don't break the connection.
      }
    };
    // EventSource reconnects automatically on error/drop; nothing to do here.
  } catch (err) {
    // EventSource unsupported — extremely unlikely in OBS's browser source.
  }
})();
</script>
</body>
</html>`;
}

// ══════════════════════════════════════════════════════════════════════════════
// FAN BOTTOM SHEET
// Opens when fan taps link in description/bio/comments.
// 40% of screen, stream plays behind, fan pays, auto-closes.
// ══════════════════════════════════════════════════════════════════════════════
function buildBottomSheet({ creator, tipUrl, shortUrl, qrDataUrl, providers, goal, leaderboard }) {
  const providerChips = providers.map(p =>
    `<span class="chip" style="background:${p.color};color:${p.text}">${p.label}</span>`
  ).join('');

  const methodOptions = (creator.supportedMethods || ['CARD']).map(m => {
    const labels = {
      MOBILE_MONEY:   '📱 Mobile Money',
      CARD:           '💳 Card',
      PIX:            '⚡ Pix',
      LOCAL_TRANSFER: '🏦 Bank Transfer',
      LOCAL_WALLET:   '📲 Wallet',
    };
    return `<option value="${m}">${labels[m] || m}</option>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="theme-color" content="#000000">
<title>Tip @${escapeHtml(creator.username)} · BayaCash</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; -webkit-tap-highlight-color:transparent; }

  html, body {
    height: 100%;
    background: transparent;
    font-family: -apple-system, 'SF Pro Display', Arial, sans-serif;
  }

  body {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
  }

  /* Semi-transparent scrim — stream shows through on in-app browsers */
  .scrim {
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.5);
    z-index: 0;
  }

  /* Bottom sheet — slides up, covers ~40% */
  .sheet {
    position: relative;
    z-index: 1;
    background: #0c0c0c;
    border-radius: 20px 20px 0 0;
    border-top: 2px solid #00FF88;
    max-height: 62vh;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    padding-bottom: env(safe-area-inset-bottom, 16px);
    box-shadow: 0 -4px 40px rgba(0,255,136,0.15);
    animation: slideUp 0.3s cubic-bezier(0.32,0.72,0,1);
  }

  @keyframes slideUp {
    from { transform: translateY(100%); opacity: 0; }
    to   { transform: translateY(0);    opacity: 1; }
  }

  /* Drag pill */
  .pill {
    width: 40px; height: 4px;
    background: #2a2a2a;
    border-radius: 2px;
    margin: 10px auto 0;
  }

  /* Header: INSTANT SUPPORT bar */
  .instant-bar {
    background: #00FF88;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 16px;
    margin-top: 10px;
  }

  .instant-bar .bolt { font-size: 13px; }

  .instant-bar .label {
    font-size: 11px;
    font-weight: 900;
    color: #000;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .instant-bar .username {
    margin-left: auto;
    font-size: 12px;
    font-weight: 800;
    color: #000;
  }

  /* Provider chips */
  .chips-row {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid #1a1a1a;
  }

  .chip {
    font-size: 9px;
    font-weight: 700;
    color: #fff;
    padding: 3px 8px;
    border-radius: 20px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  /* Goal progress bar — compact version of the OBS overlay's, same classes,
     re-themed for the sheet's white background rather than the stream's
     transparent dark widget. */
  .goal-section {
    padding: 8px 16px 10px;
    border-bottom: 1px solid #1a1a1a;
  }

  .goal-label {
    font-size: 10px;
    font-weight: 800;
    color: #000;
    margin-bottom: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .goal-track {
    position: relative;
    height: 8px;
    background: #eee;
    border-radius: 5px;
    overflow: hidden;
  }

  .goal-fill {
    position: absolute;
    top: 0; left: 0; bottom: 0;
    width: 0%;
    background: linear-gradient(90deg, #00c46e, #00e080);
    border-radius: 5px;
    transition: width 0.6s ease;
  }

  .goal-amounts {
    display: flex;
    justify-content: space-between;
    margin-top: 4px;
    font-size: 9px;
    font-weight: 800;
    color: #00a35c;
  }

  .goal-section.completed .goal-label { color: #00a35c; }
  .goal-section.completed .goal-fill  { background: linear-gradient(90deg, #FFB800, #FF8A00); }

  /* Top supporters leaderboard — light-theme counterpart of the OBS widget's */
  .leaderboard-section {
    padding: 8px 16px 10px;
    border-bottom: 1px solid #1a1a1a;
  }

  .lb-title {
    font-size: 10px;
    font-weight: 800;
    color: #000;
    margin-bottom: 5px;
  }

  .lb-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 0;
    font-size: 10px;
    font-weight: 700;
  }

  .lb-rank {
    color: #999;
    width: 16px;
    flex-shrink: 0;
  }

  .lb-row:first-child .lb-rank { color: #d4a800; }

  .lb-name {
    color: #000;
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .lb-amount {
    color: #00a35c;
    flex-shrink: 0;
  }

  /* Form */
  .form-body {
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .row { display: flex; gap: 8px; }

  input, select {
    width: 100%;
    padding: 13px 14px;
    background: #1a1a1a;
    border: 1px solid #2a2a2a;
    border-radius: 10px;
    color: #fff;
    font-size: 16px;
    outline: none;
    -webkit-appearance: none;
    transition: border-color 0.15s;
  }

  input:focus, select:focus { border-color: #00FF88; }
  input::placeholder { color: #3a3a3a; }

  .amount-wrap { position: relative; flex: 1; }
  .cur-tag {
    position: absolute;
    right: 12px; top: 50%;
    transform: translateY(-50%);
    font-size: 11px; font-weight: 800;
    color: #00FF88;
    pointer-events: none;
  }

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

  .btn-pay:active  { transform: scale(0.98); }
  .btn-pay:disabled { opacity: 0.4; }

  .fee-note {
    text-align: center;
    font-size: 10px;
    color: #3a3a3a;
  }

  .status {
    margin: 0 16px;
    padding: 10px 14px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 600;
    display: none;
    line-height: 1.4;
  }
  .status.err  { background: rgba(255,60,60,0.1);  color: #ff5c5c; display:block; border-left: 3px solid #ff5c5c; }
  .status.ok   { background: rgba(0,255,136,0.08); color: #00FF88; display:block; border-left: 3px solid #00FF88; }
  .status.info { background: rgba(255,255,255,0.04); color: #888; display:block; }

  /* Success done state */
  .done {
    text-align: center;
    padding: 24px 16px 20px;
    display: none;
  }
  .done-icon { font-size: 44px; color: #00FF88; margin-bottom: 10px; line-height:1; }
  .done-title { font-size: 17px; font-weight: 800; color: #fff; margin-bottom: 6px; }
  .done-ref   { font-size: 11px; color: #555; line-height: 1.6; }
  .done-close { font-size: 11px; color: #333; margin-top: 10px; }
</style>
</head>
<body>

<div class="scrim" onclick="tryClose()"></div>

<div class="sheet">
  <div class="pill"></div>

  <!-- BayaCash brand + INSTANT SUPPORT — matches stream overlay so fan recognises it -->
  <!-- BayaCash brand bar — fan recognises the platform from the stream widget -->
  <div style="background:#000;padding:8px 16px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(0,255,136,0.15)">
    <div>
      <div style="font-size:16px;font-weight:900;color:#00FF88;letter-spacing:0.1em;text-transform:uppercase;line-height:1">BayaCash</div>
      <div style="font-size:7px;color:#333;letter-spacing:0.1em;text-transform:uppercase;margin-top:2px">Creator Payments</div>
    </div>
    <div style="font-size:10px;color:#444;letter-spacing:0.06em">⚡ Instant Support</div>
  </div>

  <!-- @username + provider chips -->
  <div style="padding:8px 16px 4px;font-size:13px;font-weight:900;color:#fff">@${escapeHtml(creator.username)}</div>

  <!-- Provider chips — fan sees the same providers shown on stream -->
  <div class="chips-row">${providerChips}</div>
${renderGoalSection(goal)}
${renderLeaderboardSection(leaderboard)}
  <!-- Payment form -->
  <div id="main-form">
    <div class="form-body">

      <div class="row">
        <div class="amount-wrap">
          <input type="number" id="amount" placeholder="Amount" min="1" step="any" inputmode="decimal">
          <span class="cur-tag">${escapeHtml(creator.currency)}</span>
        </div>
        <select id="method" style="flex:1.3" onchange="togglePhone()">${methodOptions}</select>
      </div>

      <div id="phone-row">
        <input type="tel" id="phone" placeholder="Mobile number e.g. +256700000000" inputmode="tel">
      </div>

      <input type="email" id="email" placeholder="Email for receipt (optional)" inputmode="email">

      <button class="btn-pay" id="btn-pay" onclick="pay()">⚡ Pay</button>
      <div class="fee-note">Network fee shown before charge · No hidden costs</div>
    </div>

    <div class="status" id="status"></div>
  </div>

  <!-- Success state — auto-closes after 3s so fan returns to stream -->
  <div class="done" id="done">
    <div class="done-icon">✓</div>
    <div class="done-title" id="done-title"></div>
    <div class="done-ref" id="done-ref"></div>
    <div class="done-close">Closing in 3 seconds…</div>
  </div>
</div>

<script>
const username = '${escapeJsString(creator.username)}';
const currency = '${escapeJsString(creator.currency)}';

function tryClose() {
  // Works in TikTok/YouTube/Instagram in-app browser
  if (window.history.length > 1) window.history.back();
  else window.close();
}

function togglePhone() {
  const m = document.getElementById('method').value;
  document.getElementById('phone-row').style.display =
    m === 'MOBILE_MONEY' ? 'block' : 'none';
}

function showStatus(msg, type) {
  const s = document.getElementById('status');
  s.textContent = msg;
  s.className = 'status ' + type;
}

async function pay() {
  const amount = document.getElementById('amount').value.trim();
  const method = document.getElementById('method').value;
  const phone  = document.getElementById('phone').value.trim();
  const email  = document.getElementById('email').value.trim();
  const btn    = document.getElementById('btn-pay');

  if (!amount || parseFloat(amount) <= 0) return showStatus('Enter a tip amount.', 'err');
  if (method === 'MOBILE_MONEY' && !phone) {
    return showStatus('Enter your mobile number.', 'err');
  }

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
        amount,
        paymentMethod: method,
        payerEmail:    email   || undefined,
        payerPhone:    phone   || undefined,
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

    // Instant success — show done state then close
    document.getElementById('main-form').style.display = 'none';
    document.getElementById('status').style.display    = 'none';
    const done = document.getElementById('done');
    done.style.display = 'block';
    document.getElementById('done-title').textContent =
      'Tip sent to @' + username + '!';
    document.getElementById('done-ref').textContent =
      'Ref: ' + data.transactionId + '\\n' + currency + ' ' + amount;

    // Auto-close after 3s — fan returns to stream
    setTimeout(tryClose, 3000);

  } catch(err) {
    showStatus(err.message || 'Something went wrong. Please try again.', 'err');
    btn.disabled = false;
    btn.textContent = '⚡ Pay';
  }
}

togglePhone();
</script>
</body>
</html>`;
}

module.exports = router;
// Exposed for tests (tests/overlayHelpers.test.js, tests/overlayRoutes.test.js)
// — same convention as routes/webhooks.js's creditCreatorIfNeeded and
// routes/payouts.js's kycBlockReason: router.js still exports the plain
// Express router as the default (unchanged for server.js's
// app.use('/tip', overlayRoutes)); these are just extra properties on that
// same function/object, which Express and every existing caller ignore.
module.exports.escapeHtml = escapeHtml;
module.exports.escapeJsString = escapeJsString;
module.exports.getProviderChips = getProviderChips;
module.exports.isOBS = isOBS;
module.exports.renderGoalSection = renderGoalSection;
module.exports.renderLeaderboardSection = renderLeaderboardSection;
