// tests/overlayRoutes.test.js
//
// Full-stack, NO-MOCK integration tests for routes/overlay.js:
//   GET /tip/:username/events  — the SSE stream OBS overlays subscribe to
//   GET /tip/:username         — dispatches to the OBS widget, a PNG
//                                 redirect, or the fan-facing bottom sheet
//
// Nothing here is stubbed or faked:
//   - A real PostgreSQL 16 instance runs locally (installed for this test
//     run) and every migration in migrate.js's MIGRATION_ORDER has been
//     applied to it — the exact same schema.sql + schema_*_migration.sql
//     files, run through the exact same migration tool, that production
//     uses.
//   - services/db.js and services/alertBus.js are required normally (no
//     require.cache substitution) and talk to that real database / hold
//     real in-memory state.
//   - routes/overlay.js is mounted on a real http.Server via express,
//     listening on an ephemeral local port, and every request below is a
//     real fetch() over a real socket — including the SSE test, which
//     opens a genuine long-lived connection and aborts it to verify the
//     server's real close-cleanup path.
//
// Prerequisites to run this file:
//   - A reachable Postgres. Defaults to the local instance set up for this
//     test run (postgres://bayacash_test:test_pw@localhost:5432/bayacash_test);
//     override with TEST_DATABASE_URL if running elsewhere.
//   - `node migrate.js` already applied against that database.
//
// Test data hygiene: every creator this file creates is named
// test_ov_<random>, and an `after()` hook deletes every row created here
// (transactions and tip_goals first, then creators, respecting the
// foreign keys) rather than truncating shared tables — safe to run
// against a database other tests also use.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgres://bayacash_test:test_pw@localhost:5432/bayacash_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const db = require('../services/db');
const alertBus = require('../services/alertBus');
const overlayRoutes = require('../routes/overlay');

let server;
let baseUrl;
const createdUsernames = [];

before(async () => {
  // Sanity-check the real DB connection before running anything — a
  // clear failure here beats 30 cryptic test failures if Postgres isn't
  // reachable.
  await db.pool.query('SELECT 1');

  const app = express();
  app.use('/tip', overlayRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  // Clean up in FK order: transactions and tip_goals reference creators
  // with no ON DELETE CASCADE, so children must go first.
  if (createdUsernames.length > 0) {
    await db.pool.query(
      `DELETE FROM transactions WHERE creator_id IN (SELECT id FROM creators WHERE username = ANY($1))`,
      [createdUsernames]
    );
    await db.pool.query(
      `DELETE FROM tip_goals WHERE creator_id IN (SELECT id FROM creators WHERE username = ANY($1))`,
      [createdUsernames]
    );
    await db.pool.query(`DELETE FROM creators WHERE username = ANY($1)`, [createdUsernames]);
  }
  await new Promise((resolve) => server.close(resolve));
  await db.pool.end();
});

async function makeCreator(overrides = {}) {
  const username = `test_ov_${crypto.randomBytes(6).toString('hex')}`;
  createdUsernames.push(username);
  return db.createCreator({
    username,
    currency: 'USD',
    supportedMethods: ['CARD'],
    ...overrides,
  });
}

async function makeTip(creator, { payerName, tipAmount }) {
  return db.addTransaction({
    transactionId: `tx_${crypto.randomBytes(8).toString('hex')}`,
    creator: creator.username,
    type: 'tip',
    status: 'success',
    currency: creator.currency,
    tipAmount,
    payerName,
    paymentMethod: 'CARD',
    provider: 'stripe',
    credited: true,
  });
}

describe('GET /tip/:username — main overlay/tip route (real DB, real HTTP)', () => {
  test('an unknown creator gets a real 404 with the username in the body', async () => {
    const res = await fetch(`${baseUrl}/tip/no_such_creator_ov_test`);
    const body = await res.text();
    assert.equal(res.status, 404);
    assert.match(body, /no_such_creator_ov_test/);
    assert.match(body, /not found/i);
  });

  test('validateUsername rejects a script-y username with 400 before any DB lookup', async () => {
    const res = await fetch(`${baseUrl}/tip/${encodeURIComponent('bob"><script>')}`);
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.success, false);
  });

  test('?download=png redirects to the assets PNG route instead of rendering HTML', async () => {
    const creator = await makeCreator();
    const res = await fetch(`${baseUrl}/tip/${creator.username}?download=png`, { redirect: 'manual' });
    assert.ok(res.status === 301 || res.status === 302);
    assert.equal(res.headers.get('location'), `/api/assets/overlay-png/${creator.username}`);
  });

  test('an OBS user-agent gets the transparent overlay widget, not the bottom sheet', async () => {
    const creator = await makeCreator();
    const res = await fetch(`${baseUrl}/tip/${creator.username}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 OBS/29.0' },
    });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /INSTANT SUPPORT|instant-bar/);
    assert.match(body, /width: 1920px/);
  });

  test('an ordinary fan user-agent gets the bottom-sheet tip page, not the OBS widget', async () => {
    const creator = await makeCreator();
    const res = await fetch(`${baseUrl}/tip/${creator.username}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) AppleWebKit Safari/604.1' },
    });
    const body = await res.text();
    assert.match(body, /btn-pay|⚡ Pay/);
    assert.doesNotMatch(body, /width: 1920px/);
  });

  test('a real active goal (created via db.createGoal, read back via db.getActiveGoal) renders on the page', async () => {
    const creator = await makeCreator();
    await db.createGoal(creator.username, {
      goalId: `goal_${crypto.randomBytes(4).toString('hex')}`,
      label: 'New Microphone Fund',
      targetAmount: '500.00',
      currency: 'USD',
    });

    const res = await fetch(`${baseUrl}/tip/${creator.username}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Safari/604.1' },
    });
    const body = await res.text();
    assert.match(body, /New Microphone Fund/);
    assert.match(body, /id="goal-section"/);
  });

  test('no active goal means no goal section markup', async () => {
    const creator = await makeCreator();
    const res = await fetch(`${baseUrl}/tip/${creator.username}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Safari/604.1' },
    });
    const body = await res.text();
    assert.doesNotMatch(body, /id="goal-section"/);
  });

  test('real credited tip transactions (via db.addTransaction) show up in the rendered leaderboard', async () => {
    const creator = await makeCreator();
    await makeTip(creator, { payerName: 'Alice', tipAmount: '50.00' });
    await makeTip(creator, { payerName: 'Bob', tipAmount: '10.00' });

    // Confirm against the real query path first, independent of HTML
    // rendering — this is what routes/overlay.js itself calls.
    const leaderboard = await db.getLeaderboard(creator.username, 'today', 5);
    assert.equal(leaderboard.entries.length, 2);
    assert.equal(leaderboard.entries[0].name, 'Alice');

    const res = await fetch(`${baseUrl}/tip/${creator.username}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Safari/604.1' },
    });
    const body = await res.text();
    assert.match(body, /Alice/);
    assert.match(body, /Bob/);
    assert.match(body, /USD 50\.00/);
  });

  test('an uncredited tip transaction is excluded from the leaderboard', async () => {
    const creator = await makeCreator();
    await db.addTransaction({
      transactionId: `tx_${crypto.randomBytes(8).toString('hex')}`,
      creator: creator.username,
      type: 'tip',
      status: 'pending',
      currency: 'USD',
      tipAmount: '999.00',
      payerName: 'NotYetCredited',
      paymentMethod: 'CARD',
      provider: 'stripe',
      credited: false,
    });

    const res = await fetch(`${baseUrl}/tip/${creator.username}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) Safari/604.1' },
    });
    const body = await res.text();
    assert.doesNotMatch(body, /NotYetCredited/);
  });
});

describe('GET /tip/:username/events — SSE tip-alert stream (real DB, real alertBus, real socket)', () => {
  test('an unknown creator gets a real 404, no SSE handshake', async () => {
    const res = await fetch(`${baseUrl}/tip/no_such_creator_ov_test/events`);
    assert.equal(res.status, 404);
  });

  test('a known creator gets real SSE headers and a real alertBus subscription', async () => {
    const creator = await makeCreator();
    assert.equal(alertBus.subscriberCount(creator.username), 0);

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/tip/${creator.username}/events`, { signal: controller.signal });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');

    // Read the initial preamble byte the route writes ('\n') so we know the
    // real handler has actually run past res.write('\n') and the real
    // alertBus.subscribe() call that follows it, before asserting.
    const reader = res.body.getReader();
    await reader.read();

    assert.equal(alertBus.subscriberCount(creator.username), 1, 'the real alertBus module should show one live subscriber');

    controller.abort();
    await reader.cancel().catch(() => {});
  });

  test('a real alertBus.publish() call is delivered over the real socket to a connected overlay', async () => {
    const creator = await makeCreator();
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/tip/${creator.username}/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    // Consume the initial preamble.
    await reader.read();

    // Fire a real publish() through the real alertBus singleton — this is
    // exactly what routes/webhooks.js does after crediting a tip.
    alertBus.publish(creator.username, { amount: '7.50', currency: 'USD', txId: 'tx_real_test' });

    const { value } = await reader.read();
    const chunk = decoder.decode(value);
    assert.match(chunk, /^data: /);
    const payload = JSON.parse(chunk.replace(/^data: /, '').trim());
    assert.equal(payload.amount, '7.50');
    assert.equal(payload.txId, 'tx_real_test');

    controller.abort();
    await reader.cancel().catch(() => {});
  });

  test('aborting the client connection tears down the real subscription (unsubscribe actually runs)', async () => {
    const creator = await makeCreator();
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/tip/${creator.username}/events`, { signal: controller.signal });
    const reader = res.body.getReader();
    await reader.read(); // preamble — subscription is live past this point

    assert.equal(alertBus.subscriberCount(creator.username), 1);

    controller.abort();
    await reader.cancel().catch(() => {});

    // The server-side 'close' event fires asynchronously after the socket
    // actually tears down — poll briefly rather than assuming a fixed delay.
    const deadline = Date.now() + 2000;
    while (alertBus.subscriberCount(creator.username) > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(alertBus.subscriberCount(creator.username), 0, 'unsubscribe should have run once the connection actually closed');
  });
});
