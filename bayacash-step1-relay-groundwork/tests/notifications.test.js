// tests/notifications.test.js
//
// Tests services/notifications.js's never-throws contract — the whole
// point of this module is that a failed in-app notification write must
// never mask or block the money-moving/alerting code path that called it
// (routes/webhooks.js's tip-credit path, routes/admin.js's KYC review,
// etc.). A real Postgres-backed write (db.createNotification actually
// persisting a row) needs a live DB and is out of scope here, same
// limitation as tests/creatorWebhooks.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

// Stub out services/db.js's createNotification before requiring the module
// under test, so this file never needs a real Postgres connection.
const originalDb = require('../services/db');

describe('notify() — never throws', () => {
  test('resolves the created notification when the DB write succeeds', async () => {
    const original = originalDb.createNotification;
    originalDb.createNotification = async (username, params) => ({ id: 'notif-1', ...params });
    delete require.cache[require.resolve('../services/notifications')];
    const notifications = require('../services/notifications');

    try {
      const result = await notifications.notify('alice', { type: 'tip.received', title: 'New tip received' });
      assert.equal(result.id, 'notif-1');
      assert.equal(result.title, 'New tip received');
    } finally {
      originalDb.createNotification = original;
    }
  });

  test('resolves null instead of throwing when the DB write fails', async () => {
    const original = originalDb.createNotification;
    originalDb.createNotification = async () => { throw new Error('connection lost'); };
    delete require.cache[require.resolve('../services/notifications')];
    const notifications = require('../services/notifications');

    try {
      const result = await notifications.notify('alice', { type: 'tip.received', title: 'New tip received' });
      assert.equal(result, null);
    } finally {
      originalDb.createNotification = original;
    }
  });
});
