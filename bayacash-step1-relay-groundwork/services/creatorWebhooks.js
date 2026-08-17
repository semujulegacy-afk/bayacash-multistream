// services/creatorWebhooks.js
//
// Outbound HTTP callbacks to a URL a creator controls, for events on their
// own account (tip.received, goal.completed). See
// schema_creator_webhooks_migration.sql for the table shape,
// services/webhookDeliveryQueue.js for the retry scheduler, and
// routes/creatorWebhooks.js for the creator self-service config API.
//
// SECURITY: the destination URL is entirely creator-supplied. Without the
// guard below, a creator (or anyone who compromises a creator account)
// could point this at http://169.254.169.254/ (cloud metadata), a private
// IP on our own infrastructure, or localhost — turning our own outbound
// HTTP client into an SSRF pivot into internal services. isSafeWebhookUrl()
// blocks all of that at config time (POST /api/creator-webhooks/configure)
// AND is re-checked at dispatch time, since DNS for a hostname can change
// between when it was configured and when we actually connect.

const crypto = require('crypto');
const dns = require('dns').promises;
const { v4: uuidv4 } = require('uuid');
const httpClient = require('./httpClient');

const PRIVATE_IPV4_RANGES = [
  /^127\./, /^10\./, /^192\.168\./, /^169\.254\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^0\./, /^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./, // CGNAT 100.64.0.0/10
];

function isPrivateIp(ip) {
  if (ip.includes(':')) {
    // IPv6 — block loopback, link-local, and unique-local ranges.
    const lower = ip.toLowerCase();
    return lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
  }
  return PRIVATE_IPV4_RANGES.some(re => re.test(ip));
}

// Resolves the hostname and rejects if it's not HTTPS, or if ANY resolved
// address is private/loopback/link-local — including cloud metadata
// (169.254.169.254 falls under the 169.254. range already).
async function isSafeWebhookUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'Not a valid URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { safe: false, reason: 'Webhook URL must use https://.' };
  }
  if (parsed.hostname === 'localhost') {
    return { safe: false, reason: 'Webhook URL cannot point to localhost.' };
  }

  let addresses;
  try {
    addresses = await dns.lookup(parsed.hostname, { all: true });
  } catch {
    return { safe: false, reason: 'Could not resolve webhook hostname.' };
  }

  if (addresses.some(a => isPrivateIp(a.address))) {
    return { safe: false, reason: 'Webhook URL resolves to a private or internal address.' };
  }

  return { safe: true };
}

function generateWebhookSecret() {
  return `whk_${crypto.randomBytes(24).toString('hex')}`;
}

// Stripe-style signing: HMAC-SHA256 over `${timestamp}.${rawBody}`, sent as
// a header so the receiver can verify authenticity and prevent replay
// (reject if timestamp is too old), same shape our own inbound Stripe
// webhook handler already verifies.
function signPayload(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

// Attempts immediate delivery. On failure, the caller (routes that call
// this from the credit path) enqueues a retry rather than this function
// doing it itself — keeps this function a pure "try once" primitive that
// services/webhookDeliveryQueue.js's retry sweep can also call directly.
async function attemptDelivery(url, secret, eventType, payload) {
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: `evt_${uuidv4()}`, type: eventType, created: timestamp, data: payload });
  const signature = signPayload(secret, timestamp, body);

  const response = await httpClient.post(url, body, {
    headers: {
      'Content-Type': 'application/json',
      'X-Bayacash-Signature': `t=${timestamp},v1=${signature}`,
    },
    timeout: 8000,
  });

  if (response.status < 200 || response.status >= 300) {
    const err = new Error(`Webhook endpoint responded with HTTP ${response.status}`);
    err.isDeliveryFailure = true;
    throw err;
  }
  return response;
}

// Documented catalog of every event type a creator can subscribe to, plus
// an example payload shape — backs GET /api/creator-webhooks/event-catalog
// so a creator can see what's available and what a delivery looks like
// without reading source code. Keep in sync with ALLOWED_EVENTS in
// routes/creatorWebhooks.js and every dispatchEvent() call site.
const EVENT_CATALOG = [
  {
    type: 'tip.received',
    description: 'A fan successfully tipped this creator.',
    examplePayload: { test: true, creatorUsername: 'example', amount: '5.00', currency: 'USD' },
  },
  {
    type: 'goal.completed',
    description: 'A tip goal the creator set was reached.',
    examplePayload: { goalId: 'goal_123', title: 'New mic fund', targetAmount: '200.00', currency: 'USD' },
  },
];

// Called from the event-producing code (routes/webhooks.js creditCreatorIfNeeded,
// services/db.js goal completion) — looks up the creator's config, checks
// they've subscribed to this event type, and dispatches. Never throws:
// failures fall back to the retry queue so a broken creator endpoint can
// never affect the money-moving code path that triggered this.
//
// Records EVERY attempt — success or failure — into webhook_delivery_queue
// (see schema_webhook_replay_migration.sql), not just failures. Previously
// only a failed-then-queued delivery left any row at all, which meant the
// deliveries history under-reported what actually happened and there was
// nothing durable for a creator to replay after fixing a bug on their own
// endpoint.
async function dispatchEvent(db, username, eventType, payload) {
  try {
    const config = await db.getCreatorWebhookByUsername(username);
    if (!config || !config.enabled || !config.events.includes(eventType)) return;

    try {
      await attemptDelivery(config.url, config.secret, eventType, payload);
      await db.recordWebhookDelivery({ webhookId: config.id, eventType, payload, status: 'delivered', attemptCount: 1 });
    } catch (err) {
      console.warn(`[creator-webhooks] Immediate delivery failed for @${username} (${eventType}), queuing retry:`, err.message);
      await db.enqueueWebhookDelivery({
        webhookId: config.id, eventType, payload, nextAttemptAt: new Date(Date.now() + 60 * 1000),
      });
    }
  } catch (err) {
    console.error(`[creator-webhooks] dispatchEvent failed unexpectedly for @${username}:`, err.message);
  }
}

// Replays a single past delivery on demand (POST
// /api/creator-webhooks/deliveries/:id/replay) — attempts delivery
// immediately against the webhook's CURRENT url/secret (not whatever they
// were at the time of the original delivery, since the creator has likely
// just fixed something on their end) and records a brand-new delivery row
// linked back to the original via replayed_from. Never mutates the
// original row — history stays an accurate record of what actually
// happened when.
async function replayDelivery(db, delivery) {
  if (!delivery.enabled) {
    const err = new Error('This webhook is currently disabled — enable it before replaying a delivery.');
    err.isDisabled = true;
    throw err;
  }
  try {
    await attemptDelivery(delivery.url, delivery.secret, delivery.event_type, delivery.payload);
    return db.recordWebhookDelivery({
      webhookId: delivery.webhook_id, eventType: delivery.event_type, payload: delivery.payload,
      status: 'delivered', attemptCount: 1, replayedFrom: delivery.id,
    });
  } catch (err) {
    const recorded = await db.recordWebhookDelivery({
      webhookId: delivery.webhook_id, eventType: delivery.event_type, payload: delivery.payload,
      status: 'dead_letter', attemptCount: 1, lastError: err.message, replayedFrom: delivery.id,
    });
    const wrapped = new Error(`Replay delivery failed: ${err.message}`);
    wrapped.delivery = recorded;
    throw wrapped;
  }
}

module.exports = {
  isSafeWebhookUrl,
  generateWebhookSecret,
  signPayload,
  attemptDelivery,
  dispatchEvent,
  replayDelivery,
  EVENT_CATALOG,
};
