// routes/relay.js
//
// Multistream relay — step 1 ("backend groundwork") of the build-order
// blueprint. Three groups of endpoints, mounted at /api/relay:
//
//   1. Creator self-service CRUD for relay destinations (own JWT required).
//      A creator can configure destinations regardless of subscription
//      status — the paid-tier gate is enforced at relay-status-check time
//      (group 2), not at config time, so setup and payment are decoupled.
//
//   2. GET /status/:username — called by the relay server (step 2 of the
//      build order), authenticated with the shared RELAY_SERVER_SECRET
//      (middleware/relayAuth.js), NOT a creator JWT. Returns whether the
//      creator is on the paid tier and, if so, their enabled destinations
//      decrypted to real RTMP URLs/stream keys — this is the one place in
//      the whole app those ever leave encrypted-at-rest form.
//
//   3. Multistream subscription billing (creator JWT required) — start
//      Stripe Checkout for the $17/mo tier, check own status, cancel.
//      Activation/renewal/failure/cancellation itself is confirmed by
//      Stripe webhooks (routes/webhooks.js), same as fan subscriptions.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const db = require('../services/db');
const verifyToken = require('../middleware/auth');
const relayAuth = require('../middleware/relayAuth');
const {
  validateDestinationInput,
  encryptDestinationSecrets,
  decryptDestinationSecrets,
  maskStreamKey,
} = require('../services/relayDestinations');
const platformSubscriptions = require('../services/platformSubscriptions');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// What the creator-facing API returns for a destination — rtmpUrl is
// shown in full (not usually sensitive on its own, and a creator needs to
// see it to verify it's right), stream key is masked to its last 4
// characters, same convention as creator_webhooks' secretLast4. Neither
// secret is ever returned in full again after the initial create response.
function toPublicDestination(row) {
  let rtmpUrl = null;
  try {
    ({ rtmpUrl } = decryptDestinationSecrets(row));
  } catch (err) {
    console.error(`[relay] Failed to decrypt rtmpUrl for destination ${row.id}:`, err.message);
  }
  return {
    id: row.id,
    platform: row.platform,
    label: row.label,
    rtmpUrl,
    streamKeyLast4: maskStreamKey(row),
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Group 1 — creator self-service destination CRUD
// ─────────────────────────────────────────────────────────────────────────

// POST /api/relay/destinations — add a new fan-out target.
// Body: { platform, label?, rtmpUrl, streamKey }
router.post('/destinations', verifyToken, asyncHandler(async (req, res) => {
  const check = validateDestinationInput(req.body, true);
  if (!check.ok) {
    return res.status(400).json({ success: false, message: check.message });
  }
  const { platform, label, rtmpUrl, streamKey } = check.sanitized;
  const { rtmpUrlEncrypted, streamKeyEncrypted } = encryptDestinationSecrets({ rtmpUrl, streamKey });

  try {
    const destination = await db.addRelayDestination(req.user.username, {
      platform, label, rtmpUrlEncrypted, streamKeyEncrypted, enabled: true,
    });
    return res.status(201).json({ success: true, destination: toPublicDestination(destination) });
  } catch (err) {
    if (err.isDuplicatePlatform) {
      return res.status(409).json({ success: false, message: err.message });
    }
    throw err;
  }
}));

// GET /api/relay/destinations — list own destinations.
router.get('/destinations', verifyToken, asyncHandler(async (req, res) => {
  const destinations = await db.listRelayDestinationsForCreator(req.user.username);
  return res.status(200).json({ success: true, destinations: destinations.map(toPublicDestination) });
}));

// PATCH /api/relay/destinations/:id — update label/url/key/enabled. Any
// subset of fields may be present; only those provided are changed.
router.patch('/destinations/:id', verifyToken, asyncHandler(async (req, res) => {
  const existing = await db.getRelayDestinationById(req.user.username, req.params.id);
  if (!existing) {
    return res.status(404).json({ success: false, message: 'Destination not found.' });
  }

  // platform is intentionally not editable — changing it would let a
  // creator route around the one-named-platform-per-creator unique index
  // by editing rather than deleting/re-adding; deleting and re-adding is
  // cheap and keeps the constraint meaningful.
  if (req.body.platform !== undefined) {
    return res.status(400).json({ success: false, message: 'platform cannot be changed after creation — delete and re-add instead.' });
  }

  const check = validateDestinationInput(req.body, false);
  if (!check.ok) {
    return res.status(400).json({ success: false, message: check.message });
  }
  const { label, rtmpUrl, streamKey, enabled } = check.sanitized;
  if (label === undefined && rtmpUrl === undefined && streamKey === undefined && enabled === undefined) {
    return res.status(400).json({ success: false, message: 'No editable fields provided.' });
  }

  const fields = { label, enabled };
  if (rtmpUrl !== undefined || streamKey !== undefined) {
    // Both secrets are re-encrypted together even if only one changed,
    // since decrypting the other just to re-encrypt it unchanged would
    // require a decrypt round-trip anyway — simpler to require both when
    // either is being updated.
    if (rtmpUrl === undefined || streamKey === undefined) {
      return res.status(400).json({ success: false, message: 'rtmpUrl and streamKey must be updated together.' });
    }
    const encrypted = encryptDestinationSecrets({ rtmpUrl, streamKey });
    fields.rtmpUrlEncrypted = encrypted.rtmpUrlEncrypted;
    fields.streamKeyEncrypted = encrypted.streamKeyEncrypted;
  }

  const updated = await db.updateRelayDestination(req.user.username, req.params.id, fields);
  if (!updated) {
    return res.status(404).json({ success: false, message: 'Destination not found.' });
  }
  return res.status(200).json({ success: true, destination: toPublicDestination(updated) });
}));

// DELETE /api/relay/destinations/:id
router.delete('/destinations/:id', verifyToken, asyncHandler(async (req, res) => {
  const deleted = await db.deleteRelayDestination(req.user.username, req.params.id);
  if (!deleted) {
    return res.status(404).json({ success: false, message: 'Destination not found.' });
  }
  return res.status(200).json({ success: true, message: 'Destination removed.' });
}));

// ─────────────────────────────────────────────────────────────────────────
// Group 1b — own ingest URL (added in Step 4, mobile relay wiring)
// ─────────────────────────────────────────────────────────────────────────

// GET /api/relay/ingest-url — a creator's own personal RTMP ingest URL for
// the Step 2 relay server. Added for Step 4 (mobile app pushes to the
// relay instead of one manual destination) — see BayaCash_Multistream_
// Blueprint.md's Step 4 section and this repo's DECISIONS.md for why this
// wasn't part of Step 1's original CRUD-only scope.
//
// The ingest key itself is HMAC-SHA256(username) keyed by
// INGEST_KEY_SECRET — the exact derivation the relay server verifies
// against (bayacash-step2-relay-server/src/ingestKey.js). That secret was
// relay-only when Step 1/2 were built; it's now also read here so the
// backend — the thing creators actually authenticate against — can hand
// the derived URL to an authenticated creator without the relay needing
// to expose any creator-facing endpoint of its own (it only ever talks to
// other services, never a creator's JWT). Same secret, same derivation,
// two processes computing it independently — no new shared state, no
// change to the relay server itself.
//
// This endpoint intentionally does NOT gate on multistream subscription
// status: a creator can go live to the relay and see themselves fan out
// to nothing (relay accepts the RTMP push regardless — see
// bayacash-step2-relay-server/src/server.js's auth hook, which checks
// `active` only to decide fan-out, not to accept/reject the incoming
// publish). Mobile's own UI is what nudges an unsubscribed creator toward
// the destinations/subscription screens; the ingest URL itself is cheap
// to hand out and avoids a confusing "why can't I even test my mic" gap.
router.get('/ingest-url', verifyToken, asyncHandler(async (req, res) => {
  const secret = process.env.INGEST_KEY_SECRET;
  if (!secret) {
    console.error('[relay] INGEST_KEY_SECRET not set — /ingest-url cannot compute a key');
    return res.status(503).json({ success: false, message: 'Relay ingest is not configured yet. Please try again later.' });
  }

  const host = process.env.RELAY_HOST || 'relay.bayacash.com';
  const username = req.user.username.trim().toLowerCase();
  const key = crypto
    .createHmac('sha256', secret)
    .update(username)
    .digest('hex')
    .slice(0, 32);

  return res.status(200).json({
    success: true,
    server: `rtmp://${host}/live/${username}`,
    streamKey: key,
    ingestUrl: `rtmp://${host}/live/${username}?key=${key}`,
  });
}));

// ─────────────────────────────────────────────────────────────────────────
// Group 2 — relay server status check (server-to-server, not creator JWT)
// ─────────────────────────────────────────────────────────────────────────

// GET /api/relay/status/:username — the relay server calls this on every
// incoming RTMP connection to decide (a) whether to accept the stream at
// all and (b) where to fan it out to. Decrypts real RTMP URLs/stream keys
// — see the file header note on why that's safe only behind relayAuth.
router.get('/status/:username', relayAuth, asyncHandler(async (req, res) => {
  const status = await db.getRelayFanoutStatus(req.params.username);
  if (!status) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const destinations = [];
  for (const row of status.destinations) {
    try {
      const { rtmpUrl, streamKey } = decryptDestinationSecrets(row);
      destinations.push({ id: row.id, platform: row.platform, label: row.label, rtmpUrl, streamKey });
    } catch (err) {
      // A single undecryptable row (e.g. corrupted at rest) must never
      // take down the whole fan-out list for every OTHER destination —
      // skip it and let ops find it via this log line instead.
      console.error(`[relay] Failed to decrypt destination ${row.id} for @${req.params.username}:`, err.message);
    }
  }

  return res.status(200).json({
    success: true,
    username: status.username,
    tier: status.tier,
    active: status.active,
    currentPeriodEnd: status.currentPeriodEnd,
    destinations,
  });
}));

// ─────────────────────────────────────────────────────────────────────────
// Group 3 — multistream subscription billing
// ─────────────────────────────────────────────────────────────────────────

// POST /api/relay/subscription/checkout — start (or restart, after a
// prior cancellation) the $17/mo multistream subscription.
// Body: { successUrl, cancelUrl }
router.post('/subscription/checkout', verifyToken, asyncHandler(async (req, res) => {
  const { successUrl, cancelUrl } = req.body;
  if (!successUrl || !cancelUrl || !/^https?:\/\//.test(successUrl) || !/^https?:\/\//.test(cancelUrl)) {
    return res.status(400).json({
      success: false,
      message: 'successUrl and cancelUrl are required and must be full http(s) URLs — Stripe Checkout redirects the creator there.',
    });
  }

  const existing = await db.getPlatformSubscriptionByCreatorUsername(req.user.username);
  if (existing?.status === 'active') {
    return res.status(409).json({ success: false, message: 'Already subscribed to multistream.' });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator?.email) {
    return res.status(409).json({ success: false, message: 'Your account needs a valid email on file before subscribing — update it in account settings first.' });
  }

  let session;
  try {
    session = await platformSubscriptions.createCheckoutSession({
      creatorUsername: req.user.username,
      creatorEmail: creator.email,
      successUrl,
      cancelUrl,
    });
  } catch (err) {
    console.error(`[relay] Failed to create multistream Checkout Session for @${req.user.username}:`, err.message);
    return res.status(502).json({ success: false, message: 'Could not start checkout with the payment provider. Please try again.' });
  }

  await db.upsertPlatformSubscriptionCheckout(req.user.username, session.checkoutSessionId);

  return res.status(200).json({
    success: true,
    checkoutUrl: session.checkoutUrl,
    monthlyPrice: platformSubscriptions.MULTISTREAM_PRICE_USD,
    currency: 'USD',
  });
}));

// GET /api/relay/subscription — own billing status.
router.get('/subscription', verifyToken, asyncHandler(async (req, res) => {
  const sub = await db.getPlatformSubscriptionByCreatorUsername(req.user.username);
  if (!sub) {
    return res.status(200).json({ success: true, subscribed: false, status: 'none' });
  }
  return res.status(200).json({
    success: true,
    subscribed: sub.status === 'active',
    status: sub.status,
    currentPeriodEnd: sub.currentPeriodEnd,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
  });
}));

// POST /api/relay/subscription/cancel — Body: { atPeriodEnd?: boolean }
// (defaults to true here, unlike the fan-subscription cancel endpoint's
// default-to-immediate — a creator losing multistream access mid-stream
// because they clicked cancel is a much worse surprise than a fan's
// recurring tip stopping immediately, so "keep access until period end"
// is the safer default for this one.)
router.post('/subscription/cancel', verifyToken, asyncHandler(async (req, res) => {
  const atPeriodEnd = req.body?.atPeriodEnd !== false;

  const sub = await db.getPlatformSubscriptionByCreatorUsername(req.user.username);
  if (!sub) {
    return res.status(404).json({ success: false, message: 'No multistream subscription found.' });
  }
  if (sub.status === 'cancelled') {
    return res.status(200).json({ success: true, message: 'Already cancelled.' });
  }
  if (!sub.providerSubscriptionId) {
    return res.status(409).json({ success: false, message: 'This subscription never finished checkout — nothing to cancel.' });
  }

  try {
    await platformSubscriptions.cancelSubscription(sub.providerSubscriptionId, atPeriodEnd);
  } catch (err) {
    console.error(`[relay] Failed to cancel multistream subscription for @${req.user.username}:`, err.message);
    return res.status(502).json({ success: false, message: 'Could not reach the payment provider to cancel. Please try again.' });
  }

  if (atPeriodEnd) {
    await db.setPlatformSubscriptionCancelAtPeriodEnd(req.user.username, true);
    return res.status(200).json({
      success: true,
      message: `Cancelled — you won't be charged again. Multistream access continues until ${sub.currentPeriodEnd || 'the end of the current period'}.`,
    });
  }

  // Immediate cancellation is still confirmed for real by
  // customer.subscription.deleted (routes/webhooks.js) — this response is
  // just the creator-facing confirmation that the request was accepted.
  return res.status(200).json({ success: true, message: 'Cancelled immediately — multistream access is removed now.' });
}));

module.exports = router;
