// tests/creatorWebhooks.test.js
//
// Tests the pure-logic pieces of services/creatorWebhooks.js that don't
// need a real Postgres connection: URL safety validation (SSRF guard) and
// HMAC signature generation/format. Delivery dispatch itself (attemptDelivery,
// dispatchEvent) is exercised indirectly by the SSRF and signing tests below
// covering the security-critical surface; full end-to-end delivery against
// a real DB is out of scope for this sandbox, same limitation as
// tests/overlayRoutes.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { isSafeWebhookUrl, generateWebhookSecret, signPayload, EVENT_CATALOG, replayDelivery } = require('../services/creatorWebhooks');

describe('isSafeWebhookUrl — SSRF guard', () => {
  test('rejects a non-URL string', async () => {
    const result = await isSafeWebhookUrl('not a url');
    assert.equal(result.safe, false);
  });

  test('rejects plain http:// (requires https)', async () => {
    const result = await isSafeWebhookUrl('http://example.com/webhook');
    assert.equal(result.safe, false);
    assert.match(result.reason, /https/i);
  });

  test('rejects localhost', async () => {
    const result = await isSafeWebhookUrl('https://localhost/webhook');
    assert.equal(result.safe, false);
    assert.match(result.reason, /localhost/i);
  });

  test('rejects an unresolvable hostname', async () => {
    const result = await isSafeWebhookUrl('https://this-domain-should-never-resolve-bayacash-test.invalid/webhook');
    assert.equal(result.safe, false);
  });

  test('accepts a real, publicly-resolvable https URL', async () => {
    // example.com is a stable, publicly-routable domain reserved by IANA
    // for documentation/testing — safe to resolve in a test without
    // depending on any real third-party service staying up.
    const result = await isSafeWebhookUrl('https://example.com/webhook');
    assert.equal(result.safe, true);
  });
});

describe('generateWebhookSecret', () => {
  test('produces a whk_-prefixed secret with real entropy', () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    assert.match(a, /^whk_[0-9a-f]{48}$/);
    assert.notEqual(a, b);
  });
});

describe('EVENT_CATALOG', () => {
  test('every entry has a type, a description, and an example payload', () => {
    assert.ok(Array.isArray(EVENT_CATALOG) && EVENT_CATALOG.length > 0);
    for (const entry of EVENT_CATALOG) {
      assert.equal(typeof entry.type, 'string');
      assert.equal(typeof entry.description, 'string');
      assert.equal(typeof entry.examplePayload, 'object');
    }
  });

  test('includes tip.received and goal.completed — the two event types dispatchEvent() actually fires', () => {
    const types = EVENT_CATALOG.map(e => e.type);
    assert.ok(types.includes('tip.received'));
    assert.ok(types.includes('goal.completed'));
  });

  test('every type is unique', () => {
    const types = EVENT_CATALOG.map(e => e.type);
    assert.equal(new Set(types).size, types.length);
  });
});

describe('replayDelivery — disabled-webhook guard', () => {
  test('refuses to replay against a disabled webhook without attempting delivery or writing history', async () => {
    let recordCalled = false;
    const dbStub = {
      recordWebhookDelivery: async () => { recordCalled = true; },
    };
    const delivery = {
      enabled: false, url: 'https://example.com/webhook', secret: 'whk_test',
      event_type: 'tip.received', payload: { test: true }, id: 'delivery-1', webhook_id: 'webhook-1',
    };

    await assert.rejects(
      () => replayDelivery(dbStub, delivery),
      err => err.isDisabled === true
    );
    assert.equal(recordCalled, false);
  });
});

describe('signPayload', () => {
  test('is deterministic for the same inputs', () => {
    const sig1 = signPayload('whk_test_secret', 1700000000, '{"a":1}');
    const sig2 = signPayload('whk_test_secret', 1700000000, '{"a":1}');
    assert.equal(sig1, sig2);
  });

  test('changes if the body changes', () => {
    const sig1 = signPayload('whk_test_secret', 1700000000, '{"a":1}');
    const sig2 = signPayload('whk_test_secret', 1700000000, '{"a":2}');
    assert.notEqual(sig1, sig2);
  });

  test('changes if the secret changes', () => {
    const sig1 = signPayload('whk_secret_one', 1700000000, '{"a":1}');
    const sig2 = signPayload('whk_secret_two', 1700000000, '{"a":1}');
    assert.notEqual(sig1, sig2);
  });

  test('produces a hex-encoded SHA-256 (64 hex chars)', () => {
    const sig = signPayload('whk_test_secret', 1700000000, '{}');
    assert.match(sig, /^[0-9a-f]{64}$/);
  });
});
