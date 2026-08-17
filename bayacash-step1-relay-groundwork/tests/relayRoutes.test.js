// tests/relayRoutes.test.js
//
// Full-stack, NO-MOCK integration tests for routes/relay.js:
//   Group 1 — creator self-service destination CRUD (POST/GET/PATCH/DELETE
//             /api/relay/destinations, creator JWT)
//   Group 2 — GET /api/relay/status/:username (relay-server shared-secret
//             auth) — the fan-out payload the relay server itself reads
//   Group 3 — subscription billing guard rails that don't require a live
//             Stripe call (successUrl/cancelUrl validation, missing-email
//             guard, already-active guard, and the graceful failure when
//             STRIPE_SECRET_KEY isn't configured). The Stripe network call
//             itself is out of scope here — see tests/relayDestinations.test.js's
//             header for the same reasoning applied to encryption/validation.
//
// Nothing here is stubbed or faked for Groups 1–2:
//   - A real PostgreSQL instance runs locally, with every migration in
//     migrate.js's MIGRATION_ORDER applied — the exact same schema.sql +
//     schema_*_migration.sql files, run through the exact same migration
//     tool, that production uses.
//   - services/db.js, services/relayDestinations.js, services/encryption.js,
//     middleware/auth.js, middleware/relayAuth.js, and routes/relay.js are
//     all required normally (no require.cache substitution).
//   - routes/relay.js is mounted on a real http.Server via express,
//     listening on an ephemeral local port, and every request below is a
//     real fetch() over a real socket — same pattern as
//     tests/overlayRoutes.test.js.
//
// Prerequisites to run this file:
//   - A reachable Postgres. Defaults to the local instance set up for this
//     test run (postgres://bayacash_test:test_pw@localhost:5432/bayacash_test);
//     override with TEST_DATABASE_URL if running elsewhere.
//   - `node migrate.js` already applied against that database.
//
// Test data hygiene: every creator this file creates is named
// test_relay_<random>, and an `after()` hook deletes every row created
// here (relay_destinations and platform_subscriptions first, then
// creators, respecting the foreign keys) rather than truncating shared
// tables — safe to run against a database other tests also use.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://bayacash_test:test_pw@localhost:5432/bayacash_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.RELAY_ENCRYPTION_KEY = process.env.RELAY_ENCRYPTION_KEY
  || crypto.randomBytes(32).toString('hex');
process.env.RELAY_SERVER_SECRET = process.env.RELAY_SERVER_SECRET || 'test-relay-server-secret';
// Step 4 addition — must match whatever bayacash-step2-relay-server's
// ingestKey.js would use in a real deployment; here it's just a fixed
// test value so this file can independently recompute the expected HMAC.
process.env.INGEST_KEY_SECRET = process.env.INGEST_KEY_SECRET || 'test-ingest-key-secret';
process.env.RELAY_HOST = process.env.RELAY_HOST || 'relay.bayacash.com';
// Deliberately left unset unless already present in the environment — one
// test below (Group 3) asserts the specific, graceful failure mode when
// this is missing, which is the realistic state of a fresh checkout of
// this repo before ops configures Stripe.
const STRIPE_CONFIGURED = !!process.env.STRIPE_SECRET_KEY;

const db = require('../services/db');
const relayRoutes = require('../routes/relay');

let server;
let baseUrl;
const createdUsernames = [];

before(async () => {
  // Sanity-check the real DB connection before running anything — a clear
  // failure here beats a wall of cryptic failures if Postgres isn't
  // reachable or migrations haven't been run.
  await db.pool.query('SELECT 1');
  await db.pool.query(`SELECT 1 FROM relay_destinations LIMIT 1`).catch((err) => {
    throw new Error(
      `relay_destinations table not found — run "node migrate.js" against ${process.env.DATABASE_URL} first. Original error: ${err.message}`
    );
  });

  const app = express();
  app.use(express.json());
  app.use('/api/relay', relayRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  // Clean up in FK order: relay_destinations and platform_subscriptions
  // reference creators with no ON DELETE CASCADE, so children must go
  // first.
  if (createdUsernames.length > 0) {
    await db.pool.query(
      `DELETE FROM relay_destinations WHERE creator_id IN (SELECT id FROM creators WHERE username = ANY($1))`,
      [createdUsernames]
    );
    await db.pool.query(
      `DELETE FROM platform_subscriptions WHERE creator_id IN (SELECT id FROM creators WHERE username = ANY($1))`,
      [createdUsernames]
    );
    await db.pool.query(`DELETE FROM creators WHERE username = ANY($1)`, [createdUsernames]);
  }
  await new Promise((resolve) => server.close(resolve));
  await db.pool.end();
});

async function makeCreator(overrides = {}) {
  const username = `test_relay_${crypto.randomBytes(6).toString('hex')}`;
  createdUsernames.push(username);
  const creator = await db.createCreator({
    username,
    email: `${username}@example.com`,
    currency: 'USD',
    supportedMethods: ['CARD'],
    ...overrides,
  });
  const token = jwt.sign({ username, email: creator.email, role: 'creator' }, process.env.JWT_SECRET);
  return { creator, username, token };
}

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

// ─────────────────────────────────────────────────────────────────────────
// Group 1 — creator self-service destination CRUD
// ─────────────────────────────────────────────────────────────────────────

describe('POST /api/relay/destinations', () => {
  test('creates a destination and never echoes the full stream key back', async () => {
    const { token } = await makeCreator();
    const res = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({
        platform: 'youtube',
        rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2',
        streamKey: 'abcd-efgh-ijkl-mnop',
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 201);
    assert.equal(body.success, true);
    assert.equal(body.destination.platform, 'youtube');
    assert.equal(body.destination.rtmpUrl, 'rtmp://a.rtmp.youtube.com/live2');
    assert.equal(body.destination.streamKeyLast4, '••••mnop');
    assert.equal(body.destination.enabled, true);
    assert.ok(body.destination.id);
  });

  test('rejects a second destination for the same named platform (unique index)', async () => {
    const { token } = await makeCreator();
    const first = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ platform: 'twitch', rtmpUrl: 'rtmp://live.twitch.tv/app', streamKey: 'key1' }),
    });
    assert.equal(first.status, 201);

    const second = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ platform: 'twitch', rtmpUrl: 'rtmp://live.twitch.tv/app', streamKey: 'key2' }),
    });
    const body = await second.json();
    assert.equal(second.status, 409);
    assert.equal(body.success, false);
  });

  test('allows multiple custom destinations, but requires a label for each', async () => {
    const { token } = await makeCreator();
    const noLabel = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ platform: 'custom', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key1' }),
    });
    assert.equal(noLabel.status, 400);

    const first = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ platform: 'custom', label: 'Backup', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key1' }),
    });
    const second = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ platform: 'custom', label: 'Recording server', rtmpUrl: 'rtmp://example.org/live', streamKey: 'key2' }),
    });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
  });

  test('rejects an invalid rtmpUrl', async () => {
    const { token } = await makeCreator();
    const res = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ platform: 'kick', rtmpUrl: 'https://not-rtmp.example.com', streamKey: 'key' }),
    });
    assert.equal(res.status, 400);
  });

  test('rejects requests without a creator JWT', async () => {
    const res = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'kick', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key' }),
    });
    assert.equal(res.status, 401);
  });
});

describe('GET /api/relay/destinations', () => {
  test('lists only the requesting creator\'s own destinations', async () => {
    const a = await makeCreator();
    const b = await makeCreator();

    await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(a.token),
      body: JSON.stringify({ platform: 'youtube', rtmpUrl: 'rtmp://a.example.com/live', streamKey: 'keyA' }),
    });
    await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(b.token),
      body: JSON.stringify({ platform: 'youtube', rtmpUrl: 'rtmp://b.example.com/live', streamKey: 'keyB' }),
    });

    const res = await fetch(`${baseUrl}/api/relay/destinations`, { headers: authHeaders(a.token) });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.destinations.length, 1);
    assert.equal(body.destinations[0].rtmpUrl, 'rtmp://a.example.com/live');
  });
});

describe('PATCH /api/relay/destinations/:id', () => {
  test('updates label and enabled without touching secrets', async () => {
    const { token } = await makeCreator();
    const createRes = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'facebook', rtmpUrl: 'rtmp://live-api-s.facebook.com/rtmp', streamKey: 'fbkey1234' }),
    });
    const { destination } = await createRes.json();

    const patchRes = await fetch(`${baseUrl}/api/relay/destinations/${destination.id}`, {
      method: 'PATCH', headers: authHeaders(token),
      body: JSON.stringify({ label: 'Main FB page', enabled: false }),
    });
    const body = await patchRes.json();
    assert.equal(patchRes.status, 200);
    assert.equal(body.destination.label, 'Main FB page');
    assert.equal(body.destination.enabled, false);
    assert.equal(body.destination.streamKeyLast4, '••••1234');
  });

  test('rejects changing platform after creation', async () => {
    const { token } = await makeCreator();
    const createRes = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'tiktok', rtmpUrl: 'rtmp://example.com/live', streamKey: 'ttkey' }),
    });
    const { destination } = await createRes.json();

    const patchRes = await fetch(`${baseUrl}/api/relay/destinations/${destination.id}`, {
      method: 'PATCH', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'youtube' }),
    });
    assert.equal(patchRes.status, 400);
  });

  test('404s on another creator\'s destination id', async () => {
    const a = await makeCreator();
    const b = await makeCreator();
    const createRes = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(a.token),
      body: JSON.stringify({ platform: 'youtube', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key' }),
    });
    const { destination } = await createRes.json();

    const patchRes = await fetch(`${baseUrl}/api/relay/destinations/${destination.id}`, {
      method: 'PATCH', headers: authHeaders(b.token),
      body: JSON.stringify({ label: 'hijacked' }),
    });
    assert.equal(patchRes.status, 404);
  });
});

describe('DELETE /api/relay/destinations/:id', () => {
  test('removes a destination and it no longer appears in the list', async () => {
    const { token } = await makeCreator();
    const createRes = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'kick', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key' }),
    });
    const { destination } = await createRes.json();

    const delRes = await fetch(`${baseUrl}/api/relay/destinations/${destination.id}`, {
      method: 'DELETE', headers: authHeaders(token),
    });
    assert.equal(delRes.status, 200);

    const listRes = await fetch(`${baseUrl}/api/relay/destinations`, { headers: authHeaders(token) });
    const { destinations } = await listRes.json();
    assert.equal(destinations.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Group 1b — GET /api/relay/ingest-url (added in Step 4)
// ─────────────────────────────────────────────────────────────────────────

describe('GET /api/relay/ingest-url', () => {
  test('returns a server + key + combined URL matching the relay server\'s own derivation', async () => {
    const { username, token } = await makeCreator();

    const res = await fetch(`${baseUrl}/api/relay/ingest-url`, { headers: authHeaders(token) });
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.server, `rtmp://relay.bayacash.com/live/${username}`);

    // Independently recompute the exact derivation
    // bayacash-step2-relay-server/src/ingestKey.js's deriveIngestKey uses,
    // so this test fails if the two ever drift apart.
    const expectedKey = crypto
      .createHmac('sha256', process.env.INGEST_KEY_SECRET)
      .update(username.toLowerCase())
      .digest('hex')
      .slice(0, 32);
    assert.equal(body.streamKey, expectedKey);
    assert.equal(body.ingestUrl, `rtmp://relay.bayacash.com/live/${username}?key=${expectedKey}`);
  });

  test('rejects with no token', async () => {
    const res = await fetch(`${baseUrl}/api/relay/ingest-url`);
    assert.equal(res.status, 401);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Group 2 — relay server status check
// ─────────────────────────────────────────────────────────────────────────

describe('GET /api/relay/status/:username', () => {
  test('rejects a missing/wrong X-Relay-Secret', async () => {
    const { username } = await makeCreator();
    const noHeader = await fetch(`${baseUrl}/api/relay/status/${username}`);
    assert.equal(noHeader.status, 401);

    const wrongHeader = await fetch(`${baseUrl}/api/relay/status/${username}`, {
      headers: { 'X-Relay-Secret': 'not-the-real-secret' },
    });
    assert.equal(wrongHeader.status, 401);
  });

  test('404s for a username that does not exist', async () => {
    const res = await fetch(`${baseUrl}/api/relay/status/no_such_creator_${crypto.randomBytes(4).toString('hex')}`, {
      headers: { 'X-Relay-Secret': process.env.RELAY_SERVER_SECRET },
    });
    assert.equal(res.status, 404);
  });

  test('returns inactive tier with no destinations for a creator who never subscribed', async () => {
    const { username, token } = await makeCreator();
    await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'youtube', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key' }),
    });

    const res = await fetch(`${baseUrl}/api/relay/status/${username}`, {
      headers: { 'X-Relay-Secret': process.env.RELAY_SERVER_SECRET },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.username, username);
    assert.equal(body.active, false);
    // Configuring a destination without paying is allowed (decoupled from
    // billing per routes/relay.js's header comment) — but the relay
    // server must not receive fan-out targets for an inactive tier.
    assert.equal(body.destinations.length, 0);
  });

  test('returns real, decrypted rtmpUrl/streamKey once the creator is on the active tier', async () => {
    const { username, token, creator } = await makeCreator();
    await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'youtube', rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2', streamKey: 'real-stream-key-999' }),
    });

    // Activate the paid tier directly via the DB layer, the same call
    // routes/webhooks.js makes on checkout.session.completed — this test
    // deliberately doesn't go through Stripe itself (see file header).
    await db.upsertPlatformSubscriptionCheckout(username, `cs_test_${crypto.randomBytes(6).toString('hex')}`);
    await db.activatePlatformSubscription(username, {
      providerCustomerId: `cus_test_${crypto.randomBytes(6).toString('hex')}`,
      providerSubscriptionId: `sub_test_${crypto.randomBytes(6).toString('hex')}`,
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const res = await fetch(`${baseUrl}/api/relay/status/${username}`, {
      headers: { 'X-Relay-Secret': process.env.RELAY_SERVER_SECRET },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.active, true);
    assert.equal(body.destinations.length, 1);
    assert.equal(body.destinations[0].rtmpUrl, 'rtmp://a.rtmp.youtube.com/live2');
    assert.equal(body.destinations[0].streamKey, 'real-stream-key-999');
  });

  test('excludes a disabled destination from the fan-out list', async () => {
    const { username, token } = await makeCreator();
    const createRes = await fetch(`${baseUrl}/api/relay/destinations`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ platform: 'youtube', rtmpUrl: 'rtmp://example.com/live', streamKey: 'key' }),
    });
    const { destination } = await createRes.json();
    await fetch(`${baseUrl}/api/relay/destinations/${destination.id}`, {
      method: 'PATCH', headers: authHeaders(token), body: JSON.stringify({ enabled: false }),
    });
    await db.activatePlatformSubscription(username, {
      providerCustomerId: `cus_test_${crypto.randomBytes(6).toString('hex')}`,
      providerSubscriptionId: `sub_test_${crypto.randomBytes(6).toString('hex')}`,
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const res = await fetch(`${baseUrl}/api/relay/status/${username}`, {
      headers: { 'X-Relay-Secret': process.env.RELAY_SERVER_SECRET },
    });
    const body = await res.json();
    assert.equal(body.destinations.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Group 3 — subscription billing guard rails (no live Stripe call)
// ─────────────────────────────────────────────────────────────────────────

describe('POST /api/relay/subscription/checkout — input guards', () => {
  test('rejects missing/non-http(s) successUrl or cancelUrl', async () => {
    const { token } = await makeCreator();
    const res = await fetch(`${baseUrl}/api/relay/subscription/checkout`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ successUrl: 'not-a-url', cancelUrl: 'also-not-a-url' }),
    });
    assert.equal(res.status, 400);
  });

  test('rejects a creator with no email on file', async () => {
    const { token, username } = await makeCreator();
    await db.pool.query(`UPDATE creators SET email = NULL WHERE username = $1`, [username]);
    const res = await fetch(`${baseUrl}/api/relay/subscription/checkout`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ successUrl: 'https://bayacash.example/ok', cancelUrl: 'https://bayacash.example/cancel' }),
    });
    assert.equal(res.status, 409);
  });

  test('rejects a creator who already has an active subscription', async () => {
    const { token, username } = await makeCreator();
    await db.activatePlatformSubscription(username, {
      providerCustomerId: `cus_test_${crypto.randomBytes(6).toString('hex')}`,
      providerSubscriptionId: `sub_test_${crypto.randomBytes(6).toString('hex')}`,
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
    const res = await fetch(`${baseUrl}/api/relay/subscription/checkout`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ successUrl: 'https://bayacash.example/ok', cancelUrl: 'https://bayacash.example/cancel' }),
    });
    assert.equal(res.status, 409);
  });

  test('fails gracefully (502, not a crash) when STRIPE_SECRET_KEY is not configured', { skip: STRIPE_CONFIGURED && 'STRIPE_SECRET_KEY is set in this environment — the not-configured path is not reachable here' }, async () => {
    const { token } = await makeCreator();
    const res = await fetch(`${baseUrl}/api/relay/subscription/checkout`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify({ successUrl: 'https://bayacash.example/ok', cancelUrl: 'https://bayacash.example/cancel' }),
    });
    assert.equal(res.status, 502);
  });
});

describe('GET /api/relay/subscription', () => {
  test('reports subscribed:false with no row for a creator who never subscribed', async () => {
    const { token } = await makeCreator();
    const res = await fetch(`${baseUrl}/api/relay/subscription`, { headers: authHeaders(token) });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.subscribed, false);
    assert.equal(body.status, 'none');
  });

  test('reports subscribed:true once activated', async () => {
    const { token, username } = await makeCreator();
    await db.activatePlatformSubscription(username, {
      providerCustomerId: `cus_test_${crypto.randomBytes(6).toString('hex')}`,
      providerSubscriptionId: `sub_test_${crypto.randomBytes(6).toString('hex')}`,
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
    const res = await fetch(`${baseUrl}/api/relay/subscription`, { headers: authHeaders(token) });
    const body = await res.json();
    assert.equal(body.subscribed, true);
    assert.equal(body.status, 'active');
  });
});

describe('POST /api/relay/subscription/cancel', () => {
  test('404s when there is no subscription to cancel', async () => {
    const { token } = await makeCreator();
    const res = await fetch(`${baseUrl}/api/relay/subscription/cancel`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify({}),
    });
    assert.equal(res.status, 404);
  });

  test('409s when the subscription never finished checkout (no providerSubscriptionId)', async () => {
    const { token, username } = await makeCreator();
    await db.upsertPlatformSubscriptionCheckout(username, `cs_test_${crypto.randomBytes(6).toString('hex')}`);
    const res = await fetch(`${baseUrl}/api/relay/subscription/cancel`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify({}),
    });
    assert.equal(res.status, 409);
  });
});
