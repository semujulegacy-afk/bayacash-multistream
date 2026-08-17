// tests/pushNotifications.test.js
//
// Tests services/pushNotifications.js's fail-open behavior when VAPID keys
// aren't configured — the important safety property (push is a
// nice-to-have layered on top of email/in-app alerts and must never throw
// or block those paths). Real delivery against a browser push endpoint
// needs network + a real subscription and isn't exercised here.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

describe('pushNotifications — no VAPID keys configured (this sandbox)', () => {
  test('enabled is false when PUSH_VAPID keys are unset', () => {
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
    delete require.cache[require.resolve('../services/pushNotifications')];
    const push = require('../services/pushNotifications');
    assert.equal(push.enabled, false);
  });

  test('getVapidPublicKey returns null rather than throwing', () => {
    delete require.cache[require.resolve('../services/pushNotifications')];
    const push = require('../services/pushNotifications');
    assert.equal(push.getVapidPublicKey(), null);
  });

  test('sendPush no-ops (does not throw, reports push_not_configured)', async () => {
    delete require.cache[require.resolve('../services/pushNotifications')];
    const push = require('../services/pushNotifications');
    const result = await push.sendPush('anyusername', { title: 'test', body: 'test' });
    assert.equal(result.sent, 0);
    assert.equal(result.reason, 'push_not_configured');
  });
});

describe('pushNotifications — subscribe validation', () => {
  test('rejects a subscription object missing keys', async () => {
    delete require.cache[require.resolve('../services/pushNotifications')];
    const push = require('../services/pushNotifications');
    await assert.rejects(
      () => push.subscribe('testcreator', { endpoint: 'https://example.com/push' }),
      /Invalid push subscription/
    );
  });

  test('rejects a completely missing subscription', async () => {
    delete require.cache[require.resolve('../services/pushNotifications')];
    const push = require('../services/pushNotifications');
    await assert.rejects(() => push.subscribe('testcreator', null), /Invalid push subscription/);
  });
});
