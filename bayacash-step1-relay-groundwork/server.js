// server.js

const express    = require('express');
const bodyParser = require('body-parser');
const helmet     = require('helmet');
const cors       = require('cors');
const { createLimiter } = require('./services/rateLimitStore');
const path       = require('path');
require('dotenv').config();

// Initialized as early as possible — before other services are required —
// so any error thrown during the rest of boot is still captured. No-op if
// SENTRY_DSN isn't set; see services/errorMonitor.js.
const errorMonitor = require('./services/errorMonitor');
errorMonitor.init();

// ── Startup env var check ──────────────────────────────────────────────────
// Fail immediately at boot rather than silently at the first request that
// hits a code path needing the missing value.
const REQUIRED_ENV = ['DATABASE_URL', 'JWT_SECRET', 'ADMIN_SECRET_TOKEN'];
if (process.env.NODE_ENV === 'production') {
  REQUIRED_ENV.push(
    'ALLOWED_ORIGINS',
    // APP_BASE_URL is string-concatenated directly into redirect/callback
    // URLs across three provider modules (Xendit's success/failure
    // redirects, NOWPayments' ipn_callback_url/success_url/cancel_url,
    // PawaPay's returnUrl) — none of them validate it first. Missing, it
    // silently produces broken URLs like "undefined/api/webhooks/nowpayments",
    // which for NOWPayments means their IPN callback can never reach us —
    // every crypto tip would silently get stuck pending forever with no
    // error anywhere. Failing loudly at boot is far better than discovering
    // this the first time a real fan tries to tip in crypto.
    'APP_BASE_URL',
    // Every payment provider module now throws instead of silently
    // simulating a transaction when its key is missing — which is the
    // correct behavior at request time, but it means a missing key would
    // otherwise only surface the first time a fan or creator on that rail
    // hits it. Failing at boot catches a misconfigured deploy immediately
    // instead of after a real tip or withdrawal has already been attempted.
    'PAYSTACK_SECRET_KEY',
    'PAWAPAY_API_TOKEN',
    'PAWAPAY_WEBHOOK_SECRET',
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_PUBLISHABLE_KEY',
    'MERCADOPAGO_ACCESS_TOKEN',
    'MERCADOPAGO_WEBHOOK_SECRET',
    'XENDIT_SECRET_KEY',
    'XENDIT_WEBHOOK_TOKEN',
    'NOWPAYMENTS_API_KEY',
    'NOWPAYMENTS_PAYOUT_API_KEY',
    'NOWPAYMENTS_IPN_SECRET',
    // Multistream relay (routes/relay.js). Missing RELAY_ENCRYPTION_KEY
    // means every relay destination create/update/status-check throws at
    // request time instead of never having worked at all — same reasoning
    // as the payment provider keys above, fail at boot instead. Missing
    // RELAY_SERVER_SECRET means the relay server itself can never
    // authenticate, silently breaking every multistream fan-out.
    'RELAY_ENCRYPTION_KEY',
    'RELAY_SERVER_SECRET',
  );
}
const missingEnv = REQUIRED_ENV.filter(k => !process.env[k]);
if (missingEnv.length > 0) {
  console.error(`[startup] Missing required environment variables: ${missingEnv.join(', ')}`);
  process.exit(1);
}

// APP_BASE_URL specifically needs shape validation, not just presence —
// a trailing slash or missing scheme would produce malformed double-slash
// or scheme-less URLs in every provider callback built from it.
if (process.env.APP_BASE_URL) {
  const base = process.env.APP_BASE_URL;
  if (!/^https?:\/\//.test(base)) {
    console.error(`[startup] APP_BASE_URL must start with http:// or https:// (got "${base}").`);
    process.exit(1);
  }
  if (base.endsWith('/')) {
    console.error(`[startup] APP_BASE_URL must not end with a trailing slash (got "${base}") — it's concatenated directly into paths like "\${APP_BASE_URL}/api/webhooks/nowpayments".`);
    process.exit(1);
  }
  if (process.env.NODE_ENV === 'production' && !base.startsWith('https://')) {
    console.error(`[startup] APP_BASE_URL must use https:// in production (got "${base}") — provider webhooks and redirects must not be served over plain http.`);
    process.exit(1);
  }
}

// ── PawaPay live/sandbox check ───────────────────────────────────────────────
// Every other provider (Stripe, MercadoPago, Paystack, NOWPayments, Xendit)
// hits a single fixed API URL — sandbox vs. live is controlled purely by
// which secret key you paste in, so there's no way to silently end up in
// test mode in production. PawaPay is the one exception: it switches base
// URL based on PAWAPAY_ENV, which DEFAULTS TO SANDBOX, and .env.example
// ships with PAWAPAY_ENV=sandbox as the template value — meaning it's
// entirely possible to deploy to production, have every other rail working
// with real money, and have PawaPay mobile-money tips silently hitting
// PawaPay's fake sandbox the whole time with no error and no crash. Fail
// loudly at boot instead.
if (process.env.NODE_ENV === 'production' && process.env.PAWAPAY_ENV !== 'production') {
  console.error(
    `[startup] PAWAPAY_ENV is "${process.env.PAWAPAY_ENV || '(unset)'}", not "production". ` +
    `Refusing to boot in production with PawaPay pointed at its sandbox — this would silently ` +
    `fake every mobile-money transaction. Set PAWAPAY_ENV=production in your host's environment variables.`
  );
  process.exit(1);
}

// ── Dojah live/sandbox check ──────────────────────────────────────────────
// Same shape of footgun as PAWAPAY_ENV above (DOJAH_ENV defaults to
// sandbox), but Dojah's automated KYC check is optional — unlike
// PawaPay, nothing moves real money here, and a misconfigured KYC check
// just falls back to the manual admin-review queue that existed before
// this integration. So this warns loudly instead of refusing to boot.
if (process.env.NODE_ENV === 'production' && process.env.DOJAH_APP_ID && process.env.DOJAH_ENV !== 'production') {
  console.warn(
    `[startup] DOJAH_APP_ID is set but DOJAH_ENV is "${process.env.DOJAH_ENV || '(unset)'}", not "production". ` +
    `Automated KYC checks will run against Dojah's sandbox and never actually verify a real ID. ` +
    `Set DOJAH_ENV=production once you're ready to go live.`
  );
}

const checkoutRoutes = require('./routes/checkout');
const webhookRoutes  = require('./routes/webhooks');
const payoutRoutes   = require('./routes/payouts');
const feesRoutes     = require('./routes/fees');
const adminRoutes    = require('./routes/admin');
const authRoutes     = require('./routes/auth');
const assetsRoutes   = require('./routes/assets');
const overlayRoutes  = require('./routes/overlay');
const productLinkRoutes = require('./routes/productLink');
const goalsRoutes    = require('./routes/goals');
const leaderboardRoutes = require('./routes/leaderboard');
const subscriptionsRoutes = require('./routes/subscriptions');
const costreamRoutes = require('./routes/costream');
const analyticsRoutes = require('./routes/analytics');
const fansRoutes     = require('./routes/fans');
const discoverRoutes = require('./routes/discover');
const creatorWebhookRoutes = require('./routes/creatorWebhooks');
const taxRoutes = require('./routes/tax');
const referralRoutes = require('./routes/referrals');
const pushRoutes = require('./routes/push');
const apiKeyRoutes = require('./routes/apiKeys');
const publicApiRoutes = require('./routes/publicApi');
const livestreamRoutes = require('./routes/livestream');
const teamRoutes = require('./routes/team');
const notificationsRoutes = require('./routes/notifications');
const messagesRoutes = require('./routes/messages');
const productsRoutes = require('./routes/products');
const relayRoutes = require('./routes/relay');
const { startReleaseScheduler } = require('./services/holdRelease');
const { startRetryScheduler, stopRetryScheduler } = require('./services/payoutRetryQueue');
const { startReconciliationScheduler, stopReconciliationScheduler } = require('./services/reconciliation');
const { startScheduledPayoutsScheduler, stopScheduledPayoutsScheduler } = require('./services/scheduledPayouts');
const { startWebhookDeliveryScheduler, stopWebhookDeliveryScheduler } = require('./services/webhookDeliveryQueue');
const { startReferralRewardScheduler, stopReferralRewardScheduler } = require('./services/referrals');
const { startEarningsDigestScheduler, stopEarningsDigestScheduler } = require('./services/earningsDigest');
const { startYoutubeLivestreamPoller, stopYoutubeLivestreamPoller } = require('./services/livestream');
const { startKycQueueMonitor, stopKycQueueMonitor } = require('./services/kycQueueMonitor');
const { startWidgetKycExpiryMonitor, stopWidgetKycExpiryMonitor } = require('./services/widgetKycExpiryMonitor');
const { startPayoutOtpExpiryMonitor, stopPayoutOtpExpiryMonitor } = require('./services/payoutOtpExpiryMonitor');
const { startWithdrawalSlaMonitor, stopWithdrawalSlaMonitor } = require('./services/withdrawalSlaMonitor');
const { startDisputeQueueMonitor, stopDisputeQueueMonitor } = require('./services/disputeQueueMonitor');
const { startCryptoPayoutQueueMonitor, stopCryptoPayoutQueueMonitor } = require('./services/cryptoPayoutQueueMonitor');
const { startRefundQueueMonitor, stopRefundQueueMonitor } = require('./services/refundQueueMonitor');
const { startFraudSpikeMonitor, stopFraudSpikeMonitor } = require('./services/fraudSpikeMonitor');
const { startAutoConfirmScheduler, stopAutoConfirmScheduler } = require('./services/physicalOrderAutoConfirm');
const alertBus = require('./services/alertBus');
const messageBus = require('./services/messageBus');
const db = require('./services/db');

const app    = express();
const isProd = process.env.NODE_ENV === 'production';

// --- Trust proxy ---
// This app is deployed behind Railway's reverse proxy. Without this, Express
// reads req.ip from the socket (the proxy's own IP), not the X-Forwarded-For
// client IP — which silently breaks every IP-keyed rate limiter below
// (checkoutLimiter, payoutLimiter, authLimiter would all see one "client").
// `1` trusts exactly one hop (the platform's edge proxy), which is the
// correct, safest setting for a single reverse-proxy deployment — trusting
// `true`/all hops would let a client spoof X-Forwarded-For to bypass limits.
app.set('trust proxy', 1);

// --- Request logging ---
// Assigns req.id and logs one structured JSON line per request to stdout —
// see services/requestLogger.js for why this exists and why it's not
// morgan/pino. Mounted this early (before CORS/helmet) so every request
// gets logged and gets an X-Request-Id, including ones that end up
// rejected by CORS or blocked by a rate limiter further down the chain.
const { requestLogger } = require('./services/requestLogger');
app.use(requestLogger());

// --- CORS ---
// ALLOWED_ORIGINS must always be set. In production this is enforced by the
// startup check below. Locally, set it to your dev origin (e.g. http://localhost:3000).
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : [];

// Methods list includes DELETE (used by DELETE /api/payouts/crypto-address/:coin)
// and PATCH/PUT for any future partial-update endpoints — GET/POST-only was
// silently breaking cross-origin calls to the crypto-address removal endpoint.
app.use(cors({ origin: allowedOrigins, methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] }));

// --- Security headers ---
//
// Four tiers:
//  1. /tip (overlay widget) — CSP fully off. It's embedded in YouTube/TikTok/
//     Kick in-app browsers with layouts we don't control; a strict policy
//     breaks there in ways that are impractical to enumerate per-platform.
//  2. checkout.html / dashboard.html — these ship one large inline <script>
//     each (by design, no build step). Helmet's DEFAULT csp sets
//     script-src 'self' with no 'unsafe-inline', which would silently block
//     that inline script from ever running — the page would render but do
//     nothing. Rather than disable CSP outright on the pages that actually
//     handle card details and payout PINs, they get a real policy scoped to
//     what they need: their own inline code, plus Stripe.js/Stripe's iframe
//     and API origins for checkout.html's card entry flow.
//  3. api-docs.html — loads swagger-ui-dist from jsdelivr to render
//     public/openapi.yaml (see routes/publicApi.js for the API it
//     documents). No card data or PINs touch this page, but it still gets
//     its own scoped policy rather than a blanket CSP exemption, same
//     reasoning as tier 2: only the one CDN origin it actually needs.
//  4. Everything else — full default helmet().
const scopedCsp = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'", 'https://js.stripe.com'],
      styleSrc:   ["'self'", "'unsafe-inline'"],
      imgSrc:     ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https://api.stripe.com'],
      frameSrc:   ['https://js.stripe.com', 'https://hooks.stripe.com'],
      fontSrc:    ["'self'", 'data:'],
    },
  },
});

const apiDocsCsp = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
      styleSrc:   ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
      imgSrc:     ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc:    ["'self'", 'data:'],
    },
  },
});

app.use((req, res, next) => {
  if (req.path.startsWith('/tip')) {
    return helmet({ contentSecurityPolicy: false })(req, res, next);
  }
  if (req.path === '/checkout.html' || req.path === '/dashboard.html' || req.path === '/costream.html' || req.path.startsWith('/co/')) {
    return scopedCsp(req, res, next);
  }
  if (req.path === '/api-docs.html') {
    return apiDocsCsp(req, res, next);
  }
  return helmet()(req, res, next);
});

// --- Raw body capture for webhook HMAC verification ---
//
// Webhook payloads (Stripe events with expanded fields, checkout sessions
// with many line items, etc.) can comfortably exceed 10KB. A single global
// 10kb limit meant body-parser could reject a legitimate large webhook with
// a 413 before req.rawBody was ever set — so signature verification never
// even ran, and the provider would see a failure and retry. /api/webhooks
// gets a much higher limit; everything else keeps the tight 10kb cap.
app.use('/api/webhooks', bodyParser.json({
  limit: '1mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf.toString();
  },
}));

// Twitch EventSub notifications are HMAC-signed over the raw body, exactly
// like the payment-provider webhooks above — needs the same raw capture.
app.use('/api/livestream', bodyParser.json({
  limit: '256kb',
  verify: (req, _res, buf) => {
    req.rawBody = buf.toString();
  },
}));

// POST /api/payouts/kyc/submit optionally carries idImageBase64 and/or
// selfieImageBase64 — photos of the creator's ID document and face for
// Dojah document analysis and the liveness/face-match check (see
// schema_dojah_document_analysis_migration.sql, schema_dojah_liveness_migration.sql,
// and services/providers/dojah.js) for creators in countries with no
// government-ID lookup coverage, or as an extra biometric signal anywhere.
// A single base64-encoded photo routinely runs several hundred KB to a few
// MB; this route can now carry two of them in the same request, so the
// limit is sized for that (5mb/file client-side cap in dashboard.html,
// ~6.7mb base64-inflated each, comfortably under 16mb combined) — same
// reasoning as the webhook/livestream overrides above, or every real
// two-photo submission gets a 413 before it ever reaches the route
// handler. No rawBody capture needed here — unlike the webhook paths,
// nothing on this route verifies an HMAC over the raw request body.
app.use('/api/payouts/kyc', bodyParser.json({ limit: '16mb' }));

// POST /api/messages/conversations/:id and /api/messages/fan/conversations/:id
// optionally carry attachmentBase64 — a chat image. services/messaging.js
// caps the decoded image at 5MB (MAX_ATTACHMENT_BYTES); base64 inflates
// that by ~1.37x, so 8mb comfortably covers one image plus JSON overhead —
// same reasoning as the KYC override just above (one request, one photo,
// most photos far smaller than the cap in practice).
app.use('/api/messages', bodyParser.json({ limit: '8mb' }));

app.use(bodyParser.json({ limit: '10kb' }));

// --- Rate limiting ---
// createLimiter() (services/rateLimitStore.js) transparently backs these
// with Redis when REDIS_URL is set, so limits are enforced across every
// BayaCash instance instead of being counted separately per-process. Falls
// back to express-rate-limit's normal in-memory store otherwise.
const checkoutLimiter = createLimiter('checkout', {
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

const payoutLimiter = createLimiter('payout', {
  windowMs: 60 * 1000, max: 5,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many withdrawal requests, please try again shortly.' },
});

// --- Static frontend ---
//
// /co/:slug — the fan-facing co-stream split-checkout link a creator shares
// (see routes/costream.js). It's just public/costream.html served under a
// pretty URL; the page reads the slug back out of window.location.pathname
// itself and calls GET /api/checkout/co/:slug/config from there. Registered
// ahead of express.static() so it isn't shadowed by static's own routing.
app.get('/co/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'costream.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

// Auth routes get their own strict limiter — prevent brute force
const authLimiter = createLimiter('auth', {
  windowMs: 15 * 60 * 1000, max: 10, // 10 attempts per 15 minutes
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many auth attempts, please try again later.' },
});

// Fan register/login are just as brute-forceable as creator auth — same
// numbers as authLimiter. GET /me* below sits behind the looser
// checkoutLimiter instead (see mount below), since those are ordinary
// authenticated reads, not a guessable-credential surface.
const fanAuthLimiter = createLimiter('fan_auth', {
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many attempts, please try again later.' },
});

// Team/agency sub-account login (POST /api/team/login) and invite
// acceptance (POST /api/team/accept-invite) are each reachable with
// nothing but a guessed email/password or a guessed invite token — same
// brute-forceable surface as authLimiter/fanAuthLimiter, same numbers.
const teamAuthLimiter = createLimiter('team_auth', {
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many attempts, please try again later.' },
});

// /api/admin and /api/fees are protected by a timing-safe token comparison,
// but had no rate limiter at all — inconsistent with the care taken on
// every other sensitive route. A correctly-random ADMIN_SECRET_TOKEN makes
// brute force impractical either way, but this closes the gap defensively.
const adminLimiter = createLimiter('admin', {
  windowMs: 15 * 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' },
});

// POST /api/admin/auth/login gets its own tighter limiter on top of the
// general adminLimiter above (both apply — see the /api/admin mount below)
// — it's the one admin route that's reachable with nothing but a guessed
// username/password, same reasoning as authLimiter for creator login.
const adminLoginLimiter = createLimiter('admin_login', {
  windowMs: 15 * 60 * 1000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again later.' },
});

// Starting/cancelling a subscription talks to Stripe just like checkout does
// — same order-of-magnitude abuse surface, so it gets the checkout limiter's
// numbers rather than the tighter payout one.
const subscriptionLimiter = createLimiter('subscription', {
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

// GET /api/analytics/me — an ordinary authenticated read (token-verified,
// not a guessable-credential surface like auth/admin_login), but still
// worth its own limiter rather than none: a dashboard re-fetching on a
// tight poll shouldn't be able to run unbounded aggregation queries
// against a creator's full transaction history every few seconds.
const analyticsLimiter = createLimiter('analytics', {
  windowMs: 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

// GET /api/discover/creators — public, unauthenticated ILIKE text search.
// No credential-guessing surface (unlike authLimiter/adminLoginLimiter),
// but still real per-request DB cost, and open to anyone with no signup —
// same reasoning as analyticsLimiter, tightened a bit further since this
// one has zero auth in front of it at all.
const discoverLimiter = createLimiter('discover', {
  windowMs: 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

// Creator-account self-service actions (webhooks, tax info, referrals,
// push subscriptions) — token-verified like analyticsLimiter, same
// reasoning: not a credential-guessing surface, but still worth bounding.
const accountLimiter = createLimiter('account', {
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

// Messaging shares the account-tier limiter's numbers — token-verified on
// both sides (creator JWT or fan JWT), no credential-guessing surface,
// same reasoning as accountLimiter itself.
const messagingLimiter = createLimiter('messaging', {
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

// Relay destination CRUD + subscription billing (creator JWT) shares
// accountLimiter's reasoning and numbers. The relay-server status check
// (GET /api/relay/status/:username, shared-secret auth) is a
// server-to-server call hit on every incoming stream connection, not a
// creator-facing action — kept out from under this limiter with its own,
// higher-throughput allowance below.
const relayLimiter = createLimiter('relay', {
  windowMs: 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});
const relayStatusLimiter = createLimiter('relay_status', {
  windowMs: 60 * 1000, max: 600,
  standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again shortly.' },
});

// --- Routes ---
app.use('/api/auth',     authLimiter,    authRoutes); // covers /forgot-password and /reset-password too — same brute-forceable surface as /login
app.use('/api/fans/register', fanAuthLimiter);
app.use('/api/fans/login',    fanAuthLimiter);
app.use('/api/fans/verify-email',        fanAuthLimiter); // guessable 6-digit code — same brute-force surface as login
app.use('/api/fans/resend-verification', fanAuthLimiter); // reachable with nothing but a guessed email, same reasoning as admin forgot-password
app.use('/api/fans/forgot-password',     fanAuthLimiter);
app.use('/api/fans/reset-password',      fanAuthLimiter);
app.use('/api/fans',     checkoutLimiter, fansRoutes); // strict limiter above stacks on register/login/verify-email/resend-verification/forgot-password/reset-password; everything else (GET /me*) just needs the ordinary checkout-tier limit
app.use('/api/checkout', checkoutLimiter, checkoutRoutes);
app.use('/api/assets',   assetsRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/payouts',  payoutLimiter,  payoutRoutes);
app.use('/api/fees',     adminLimiter,   feesRoutes);
app.use('/api/admin/auth/login', adminLoginLimiter); // stricter limit, stacks with adminLimiter below
// Same reasoning as /auth/login — both are reachable with nothing but a
// guessed username and no admin session, so they get the tighter limiter too.
app.use('/api/admin/auth/forgot-password', adminLoginLimiter);
app.use('/api/admin/auth/reset-password',  adminLoginLimiter);
app.use('/api/admin',    adminLimiter,   adminRoutes);   // ⚠️  protected by middleware/adminAuth.js
app.use('/api/goals',    adminLimiter,   goalsRoutes);
app.use('/api/leaderboard', adminLimiter, leaderboardRoutes);
app.use('/api/subscriptions', subscriptionLimiter, subscriptionsRoutes);
app.use('/api/costream', checkoutLimiter, costreamRoutes);
app.use('/api/analytics', analyticsLimiter, analyticsRoutes);
app.use('/api/discover', discoverLimiter, discoverRoutes);
app.use('/api/creator-webhooks', accountLimiter, creatorWebhookRoutes);
app.use('/api/tax', accountLimiter, taxRoutes);
app.use('/api/referrals', accountLimiter, referralRoutes);
app.use('/api/push', accountLimiter, pushRoutes);
app.use('/api/api-keys', accountLimiter, apiKeyRoutes);
// accountLimiter gives a flat IP-level backstop on top of the per-key,
// tier-scaled limiting middleware/apiKeyRateLimit.js applies inside
// routes/publicApi.js itself (keyed by API key id, not IP).
app.use('/api/v1', accountLimiter, publicApiRoutes);
app.use('/api/livestream', accountLimiter, livestreamRoutes);

// Team/agency sub-account login and invite-acceptance are both reachable
// with nothing but a guessed email/token — same brute-force surface as
// authLimiter/fanAuthLimiter above, so they get the tighter limiter too.
// Everything else under /api/team (owner-side invite/manage, and
// already-authenticated team member reads) just needs the ordinary
// account-tier limit.
app.use('/api/team/login', teamAuthLimiter);
app.use('/api/team/accept-invite', teamAuthLimiter);
app.use('/api/team', accountLimiter, teamRoutes);
app.use('/api/notifications', accountLimiter, notificationsRoutes);
app.use('/api/messages', messagingLimiter, messagesRoutes);
app.use('/api/products', accountLimiter, productsRoutes);
// Relay server status calls (server-to-server, shared-secret auth, hit on
// every incoming stream connection) get their own higher-throughput
// limiter; everything else under /api/relay (creator JWT — destination
// CRUD, subscription billing) gets the ordinary account-tier limiter.
// Picked per-request rather than via two separate mounts, since two
// app.use() calls at the same '/api/relay' prefix would both fire for
// every request and stack their limits instead of choosing one.
app.use('/api/relay', (req, res, next) => {
  const limiter = req.path.startsWith('/status/') ? relayStatusLimiter : relayLimiter;
  return limiter(req, res, next);
}, relayRoutes);

// /tip/:username — ONE URL for everything:
//   OBS browser source  → transparent overlay widget on stream
//   Fan tap (in-app)    → 40% bottom sheet tip page (stream plays behind)
//   Native app streamer → ?download=png returns PNG overlay image
app.use('/tip', overlayRoutes);

// /buy/:username/:productId — the same one-URL pattern, for a single
// digital product instead of a tip:
//   OBS browser source  → transparent "now selling" overlay widget on stream
//   Fan tap (in-app)    → bottom sheet buy page for that one product
//   Native app streamer → ?download=png returns PNG overlay image
app.use('/buy', productLinkRoutes);

// --- Health check ---
//
// This is the exact endpoint Railway's zero-downtime deploy gates traffic
// cutover on (see DEPLOY_SAFETY.md, "Healthcheck Path"). A shallow "always
// 200" handler here means a deploy that ships with a broken DATABASE_URL —
// or any other DB-connectivity regression — would still pass the gate and
// take over production traffic while fully non-functional. Every real
// request touches Postgres, so the health check has to as well.
//
// Redis is checked too, but never fails the health check on its own —
// REDIS_URL is optional by design (services/redisClient.js) and every
// caller already falls back to safe single-instance behavior when it's
// unreachable. Reporting its state here is for visibility, not a gate.
app.get('/api/health', async (_req, res) => {
  const checks = { db: 'unknown', redis: 'not_configured' };
  let healthy = true;

  try {
    await db.pool.query('SELECT 1');
    checks.db = 'ok';
  } catch (err) {
    checks.db = 'error';
    healthy = false;
    console.error('[health] DB check failed:', err.message);
  }

  if (process.env.REDIS_URL) {
    try {
      const redis = require('./services/redisClient').getRedisClient();
      if (redis) {
        await redis.ping();
        checks.redis = 'ok';
      } else {
        checks.redis = 'unavailable';
      }
    } catch (err) {
      checks.redis = 'error';
      console.error('[health] Redis check failed (non-fatal):', err.message);
    }
  }

  res.status(healthy ? 200 : 503).json({
    success: healthy,
    status: healthy ? 'ok' : 'degraded',
    checks,
    timestamp: new Date().toISOString(),
  });
});

// --- 404 for unmatched API routes ---
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint not found.', reqId: req.id });
});

// --- Global error handler ---
app.use((err, req, res, _next) => {
  console.error(`[error] [reqId=${req.id || 'unknown'}]`, err);
  errorMonitor.captureException(err, {
    reqId:  req.id,
    method: req.method,
    path:   req.originalUrl,
    ip:     req.ip,
  });
  res.status(500).json({
    success: false,
    message: 'Internal server error.',
    reqId: req.id,
    ...(isProd ? {} : { detail: err.message }),
  });
});

const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`BayaCash engine running on port ${PORT} [${isProd ? 'production' : 'development'}]`);
  // Card-rail tips are held 15 days before becoming withdrawable (chargeback
  // protection); local-rail tips (mobile money, Pix, e-wallets) are held 7
  // days as a settlement buffer — see HOLD_DAYS in routes/webhooks.js. This
  // sweep matures any holds whose release date has passed —
  // runs once immediately, then every 15 minutes.
  startReleaseScheduler();
  // Retries transient payout disbursement failures (provider timeouts,
  // 5xx, rate limits) with exponential backoff instead of leaving them
  // reversed and requiring the creator to resubmit — see
  // services/payoutRetryQueue.js. Runs once immediately, then every 5
  // minutes.
  startRetryScheduler();
  // Independently re-verifies recent tips against each provider's own
  // record and pages ops on any mismatch — detection only, never mutates
  // a balance — see services/reconciliation.js. Runs once immediately,
  // then every hour.
  startReconciliationScheduler();
  // Runs cadence-based ("every Friday") and threshold-based ("the moment
  // balance hits $X") automatic payouts for creators who've opted in —
  // see services/scheduledPayouts.js. Runs once immediately, then every
  // 15 minutes.
  startScheduledPayoutsScheduler();
  // Retries outbound creator webhook deliveries that failed on first
  // attempt, with backoff — see services/webhookDeliveryQueue.js. Runs
  // once immediately, then every minute.
  startWebhookDeliveryScheduler();
  // Grants referral rewards once a referred creator completes their first
  // real payout — see services/referrals.js. Runs once immediately, then
  // every 30 minutes.
  startReferralRewardScheduler();
  // Sends a "here's what you earned" email once a week per creator — see
  // services/earningsDigest.js. Runs once immediately, then a daily sweep
  // that only picks up creators whose last digest is 7+ days stale.
  startEarningsDigestScheduler();
  // Twitch pushes stream.online/offline to us via EventSub webhooks, but
  // YouTube Live has no lightweight webhook equivalent — this polls every
  // linked YouTube channel instead. No-ops (logs and returns) if
  // YOUTUBE_API_KEY isn't set. See services/livestream.js. Runs once
  // immediately, then every 5 minutes.
  startYoutubeLivestreamPoller(db, alertBus);
  // Pages ops (Slack) when the pending-KYC manual-review queue backs up
  // by depth or by age — see services/kycQueueMonitor.js for why this
  // exists (Dojah's document-analysis / no-coverage paths never
  // auto-decide, so this queue is the admin fallback and it needs a
  // human actively working it). Runs once immediately, then hourly.
  startKycQueueMonitor();
  // Expires stuck/abandoned Dojah eKYC widget sessions — unlike the
  // monitors above, this one actually mutates a row (kyc_widget_status ->
  // 'Abandoned') once a session has sat at 'Ongoing' with no result for
  // too long, after one last live reconciliation attempt with Dojah — see
  // services/widgetKycExpiryMonitor.js. Runs once immediately, then
  // hourly.
  startWidgetKycExpiryMonitor();
  // Proactively marks unconfirmed payout-destination-change OTP codes as
  // consumed once they pass their 10-minute expiry, instead of only doing
  // so lazily the next time (if ever) a creator attempts to confirm one —
  // see services/payoutOtpExpiryMonitor.js. Runs once immediately, then
  // every 5 minutes.
  startPayoutOtpExpiryMonitor();
  // Pages ops (Slack) when pending withdrawals are approaching or have
  // already breached the 48h processing SLA — see
  // services/withdrawalSlaMonitor.js. Runs once immediately, then every
  // 30 minutes.
  startWithdrawalSlaMonitor();
  // Pages ops (Slack) when the dispute/chargeback queue backs up by
  // depth, or when a dispute is approaching/past its provider response
  // deadline — see services/disputeQueueMonitor.js. Runs once
  // immediately, then hourly.
  startDisputeQueueMonitor();
  // Pages ops (Slack) when creator crypto withdrawals are backing up
  // waiting on the manual 2FA confirmation step, or approaching/past
  // NOWPayments' own ~1h auto-reject window — see
  // services/cryptoPayoutQueueMonitor.js. Runs once immediately, then
  // every 5 minutes (much tighter than the other monitors here, since
  // the whole risk window is only about an hour).
  startCryptoPayoutQueueMonitor();
  // Pages ops (Slack) when the pending admin-initiated refund queue backs
  // up by depth or by age — see services/refundQueueMonitor.js. Lower
  // urgency than the other monitors here (no external deadline forcing
  // it), so it runs on the slowest cadence in this family: once
  // immediately, then every 2 hours.
  startRefundQueueMonitor();
  // Pages ops (Slack) when the flagged/blocked rate in fraud_tip_attempts
  // spikes, either in aggregate or concentrated on a single IP/creator —
  // see services/fraudSpikeMonitor.js. Different shape from every other
  // monitor here: fraud_tip_attempts is a log, not a queue, so this
  // watches recent RATE rather than backlog depth/age. Nothing here blocks
  // or bans anyone — services/fraudCheck.js already does the only actual
  // blocking, at request time; this just makes sure a human sees a
  // pattern worth reviewing. Runs once immediately, then every 5 minutes
  // — the fastest cadence in this family, since an active spike needs
  // catching while it's happening.
  startFraudSpikeMonitor();
  // Auto-confirms a PHYSICAL order as 'delivered' if it's sat in 'shipped'
  // for PHYSICAL_ORDER_AUTO_CONFIRM_DAYS (default 10) with no fan
  // self-confirm and no dispute — protects the creator from a fan who
  // just goes silent after the package arrives. See
  // services/physicalOrderAutoConfirm.js. Runs once immediately, then
  // every 6 hours.
  startAutoConfirmScheduler();
});

// --- Graceful shutdown ---
//
// Railway (and most platforms doing zero-downtime deploys) sends SIGTERM
// to the OLD instance once the NEW instance is confirmed healthy and
// already receiving traffic. Without this handler, the old process would
// die immediately — cutting off any in-flight webhook or withdrawal
// mid-database-transaction, and leaving Postgres connections dangling.
//
// This handler instead:
//   1. Stops accepting new connections (server.close())
//   2. Lets any in-flight request finish normally
//   3. Closes the Postgres pool cleanly
//   4. Only then exits — so nothing the new instance hasn't already
//      taken over gets dropped.
function gracefulShutdown(signal) {
  console.log(`[shutdown] ${signal} received — finishing in-flight requests...`);

  // OBS overlay connections (SSE, see services/alertBus.js) are held open
  // indefinitely by design and never close on their own — without ending
  // them explicitly here, server.close() below would never see them finish
  // naturally, and this instance would sit out the full 10s forced-exit
  // timeout on every single deploy. Ending them proactively lets a normal
  // deploy exit as soon as ordinary requests finish. Every connected OBS
  // browser source reconnects automatically within well under a second,
  // landing on the new instance that's already up and healthy.
  const closed = alertBus.closeAllConnections();
  if (closed > 0) {
    console.log(`[shutdown] Closed ${closed} live overlay connection(s) — clients will auto-reconnect to the new instance.`);
  }

  // Same reasoning as above, for the creator dashboard / fan inbox
  // messaging SSE connections (services/messageBus.js) — these are also
  // held open indefinitely and would otherwise sit out the forced-exit
  // timeout on every deploy.
  const closedMessageStreams = messageBus.closeAllConnections();
  if (closedMessageStreams > 0) {
    console.log(`[shutdown] Closed ${closedMessageStreams} live messaging connection(s) — clients will auto-reconnect to the new instance.`);
  }

  // Stop scheduling new retry-queue polls now — a tick firing after the DB
  // pool below is closed would just throw. Anything mid-flight when this
  // fires is a normal disbursement attempt already tracked in the queue;
  // it either finishes before the pool closes or, worst case, times out
  // and gets picked back up by reclaimStuckPayoutRetries() on the new
  // instance — nothing is lost either way.
  stopRetryScheduler();
  stopReconciliationScheduler();
  stopScheduledPayoutsScheduler();
  stopWebhookDeliveryScheduler();
  stopReferralRewardScheduler();
  stopEarningsDigestScheduler();
  stopYoutubeLivestreamPoller();
  stopKycQueueMonitor();
  stopWidgetKycExpiryMonitor();
  stopPayoutOtpExpiryMonitor();
  stopWithdrawalSlaMonitor();
  stopDisputeQueueMonitor();
  stopCryptoPayoutQueueMonitor();
  stopRefundQueueMonitor();
  stopFraudSpikeMonitor();
  stopAutoConfirmScheduler();

  server.close(async () => {
    console.log('[shutdown] HTTP server closed — no longer accepting new connections.');
    try {
      await db.pool.end();
      console.log('[shutdown] Postgres pool closed cleanly. Exiting.');
      process.exit(0);
    } catch (err) {
      console.error('[shutdown] Error closing Postgres pool:', err.message);
      process.exit(1);
    }
  });

  // Safety net — if something is still hanging after 10s (a stuck query,
  // a webhook provider that never responds), force exit rather than let
  // the platform's deploy get stuck waiting on us forever.
  setTimeout(() => {
    console.error('[shutdown] Forced exit after 10s timeout — some connections did not close cleanly.');
    process.exit(1);
  }, 10_000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// --- Last-resort safety net ---
//
// These do NOT make the app shut down more often — Express 5 already
// forwards errors/rejections thrown inside route handlers to the error
// middleware above, so normal request failures never reach here. This only
// fires for something that was already fatal (a bug outside the request
// cycle, a stray unhandled promise). Without it, Node would kill the
// process immediately on an uncaught exception anyway — this just makes
// that unavoidable exit log clearly and close the Postgres pool cleanly
// first, instead of leaving connections dangling.
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] Unhandled promise rejection:', reason);
  const err = reason instanceof Error ? reason : new Error(String(reason));
  errorMonitor.captureException(err, { source: 'unhandledRejection' });
  errorMonitor.flush().finally(() => gracefulShutdown('unhandledRejection'));
});

process.on('uncaughtException', (err) => {
  console.error('[fatal] Uncaught exception:', err);
  errorMonitor.captureException(err, { source: 'uncaughtException' });
  errorMonitor.flush().finally(() => gracefulShutdown('uncaughtException'));
});
