// tests/widgetKycExpiryMonitor.test.js
//
// Covers services/widgetKycExpiryMonitor.js — the periodic sweep that
// expires Dojah eKYC widget sessions stuck at kyc_widget_status =
// 'Ongoing' past a timeout, after one last live reconciliation attempt.
//
// This project has no DB-mocking harness, so services/db.js,
// services/providers/dojah.js, services/notifications.js, and
// routes/payouts.js (for its exported applyWidgetKycResult) are
// substituted via require.cache before services/widgetKycExpiryMonitor.js
// is loaded — same convention as tests/kycQueueMonitor.test.js and
// tests/withdrawalSlaMonitor.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath            = require.resolve('../services/db');
const dojahPath         = require.resolve('../services/providers/dojah');
const notificationsPath = require.resolve('../services/notifications');
const payoutsRoutesPath = require.resolve('../routes/payouts');
const monitorPath       = require.resolve('../services/widgetKycExpiryMonitor');

function withStubbedMonitor(overrides, fn) {
  const savedTarget = require.cache[monitorPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[monitorPath];

  return Promise.resolve()
    .then(() => fn(require(monitorPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[monitorPath] = savedTarget; else delete require.cache[monitorPath];
    });
}

function staleCreator(overrides = {}) {
  return {
    username: 'creator1',
    kycFullName: 'Jane Doe',
    kycWidgetReferenceId: 'DJ-ref-1',
    kycWidgetStatus: 'Ongoing',
    ...overrides,
  };
}

describe('checkWidgetKycExpiry()', () => {
  test('no stale sessions: nothing checked, nothing expired', async () => {
    const dbStub = {
      getStaleWidgetKycSessions: async () => [],
    };
    const dojahStub = { isConfigured: () => false };
    const payoutsRoutesStub = { applyWidgetKycResult: async () => {} };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      const result = await monitor.checkWidgetKycExpiry();
      assert.deepEqual(result, { checked: 0, expired: 0, resolved: 0 });
    });
  });

  test('Dojah not configured: expires directly without a live re-fetch, and notifies the creator', async () => {
    const expireCalls = [];
    const notifyCalls = [];
    let getWidgetVerificationDetailsCalled = false;

    const dbStub = {
      getStaleWidgetKycSessions: async () => [staleCreator()],
      getCreator: async (username) => staleCreator({ username }), // still 'Ongoing'
      expireWidgetKycSession: async (username, referenceId) => {
        expireCalls.push({ username, referenceId });
        return { username, kycWidgetStatus: 'Abandoned' };
      },
    };
    const dojahStub = {
      isConfigured: () => false,
      getWidgetVerificationDetails: async () => { getWidgetVerificationDetailsCalled = true; },
    };
    const notificationsStub = {
      notify: async (username, payload) => { notifyCalls.push({ username, payload }); },
    };
    const payoutsRoutesStub = {
      applyWidgetKycResult: async () => { throw new Error('should not be called when Dojah is not configured'); },
    };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [notificationsPath]: notificationsStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      const result = await monitor.checkWidgetKycExpiry({ timeoutHours: 24 });
      assert.deepEqual(result, { checked: 1, expired: 1, resolved: 0 });
    });

    assert.equal(getWidgetVerificationDetailsCalled, false);
    assert.deepEqual(expireCalls, [{ username: 'creator1', referenceId: 'DJ-ref-1' }]);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].username, 'creator1');
    assert.equal(notifyCalls[0].payload.type, 'kyc.widget_expired');
    assert.equal(notifyCalls[0].payload.data.referenceId, 'DJ-ref-1');
  });

  test('live reconciliation resolves the session (e.g. auto-verified): not expired, no notification', async () => {
    const expireCalls = [];
    const notifyCalls = [];
    let applyCalled = false;

    const dbStub = {
      getStaleWidgetKycSessions: async () => [staleCreator()],
      // Simulates applyWidgetKycResult() having already moved the status
      // off 'Ongoing' by the time we re-read.
      getCreator: async (username) => staleCreator({ username, kycWidgetStatus: 'Completed' }),
      expireWidgetKycSession: async (username, referenceId) => {
        expireCalls.push({ username, referenceId });
        return { username, kycWidgetStatus: 'Abandoned' };
      },
    };
    const dojahStub = {
      isConfigured: () => true,
      getWidgetVerificationDetails: async ({ referenceId }) => ({ referenceId, verificationStatus: 'Completed' }),
    };
    const notificationsStub = {
      notify: async (username, payload) => { notifyCalls.push({ username, payload }); },
    };
    const payoutsRoutesStub = {
      applyWidgetKycResult: async () => { applyCalled = true; },
    };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [notificationsPath]: notificationsStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      const result = await monitor.checkWidgetKycExpiry({ timeoutHours: 24 });
      assert.deepEqual(result, { checked: 1, expired: 0, resolved: 1 });
    });

    assert.equal(applyCalled, true);
    assert.deepEqual(expireCalls, []);
    assert.deepEqual(notifyCalls, []);
  });

  test('live reconciliation errors: still expires on the timeout alone', async () => {
    const expireCalls = [];

    const dbStub = {
      getStaleWidgetKycSessions: async () => [staleCreator()],
      getCreator: async (username) => staleCreator({ username }), // still 'Ongoing'
      expireWidgetKycSession: async (username, referenceId) => {
        expireCalls.push({ username, referenceId });
        return { username, kycWidgetStatus: 'Abandoned' };
      },
    };
    const dojahStub = {
      isConfigured: () => true,
      getWidgetVerificationDetails: async () => { throw new Error('Dojah is down'); },
    };
    const notificationsStub = { notify: async () => {} };
    const payoutsRoutesStub = { applyWidgetKycResult: async () => {} };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [notificationsPath]: notificationsStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      const result = await monitor.checkWidgetKycExpiry({ timeoutHours: 24 });
      assert.deepEqual(result, { checked: 1, expired: 1, resolved: 0 });
    });

    assert.deepEqual(expireCalls, [{ username: 'creator1', referenceId: 'DJ-ref-1' }]);
  });

  test('lost the expiry race (creator started a fresh session): not counted as expired', async () => {
    const dbStub = {
      getStaleWidgetKycSessions: async () => [staleCreator()],
      getCreator: async (username) => staleCreator({ username }), // still 'Ongoing'
      // Guard inside expireWidgetKycSession() failed to match — e.g. a new
      // reference_id was already written — so it returns null.
      expireWidgetKycSession: async () => null,
    };
    const dojahStub = { isConfigured: () => false };
    const notifyCalls = [];
    const notificationsStub = { notify: async (username, payload) => notifyCalls.push({ username, payload }) };
    const payoutsRoutesStub = { applyWidgetKycResult: async () => {} };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [notificationsPath]: notificationsStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      const result = await monitor.checkWidgetKycExpiry({ timeoutHours: 24 });
      assert.deepEqual(result, { checked: 1, expired: 0, resolved: 0 });
    });

    assert.deepEqual(notifyCalls, []);
  });

  test('one bad row does not stop the rest of the sweep', async () => {
    const expireCalls = [];
    const creators = [
      staleCreator({ username: 'broken', kycWidgetReferenceId: 'DJ-ref-broken' }),
      staleCreator({ username: 'fine', kycWidgetReferenceId: 'DJ-ref-fine' }),
    ];

    const dbStub = {
      getStaleWidgetKycSessions: async () => creators,
      getCreator: async (username) => {
        if (username === 'broken') throw new Error('DB blew up for this row');
        return staleCreator({ username, kycWidgetReferenceId: 'DJ-ref-fine' });
      },
      expireWidgetKycSession: async (username, referenceId) => {
        expireCalls.push({ username, referenceId });
        return { username, kycWidgetStatus: 'Abandoned' };
      },
    };
    const dojahStub = { isConfigured: () => false };
    const notificationsStub = { notify: async () => {} };
    const payoutsRoutesStub = { applyWidgetKycResult: async () => {} };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [notificationsPath]: notificationsStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      const result = await monitor.checkWidgetKycExpiry({ timeoutHours: 24 });
      assert.deepEqual(result, { checked: 2, expired: 1, resolved: 0 });
    });

    assert.deepEqual(expireCalls, [{ username: 'fine', referenceId: 'DJ-ref-fine' }]);
  });

  test('passes timeoutHours/limit through to db.getStaleWidgetKycSessions', async () => {
    const calls = [];
    const dbStub = {
      getStaleWidgetKycSessions: async (opts) => { calls.push(opts); return []; },
    };
    const dojahStub = { isConfigured: () => false };
    const payoutsRoutesStub = { applyWidgetKycResult: async () => {} };

    await withStubbedMonitor({
      [dbPath]: dbStub,
      [dojahPath]: dojahStub,
      [payoutsRoutesPath]: payoutsRoutesStub,
    }, async (monitor) => {
      await monitor.checkWidgetKycExpiry({ timeoutHours: 48, limit: 50 });
    });

    assert.deepEqual(calls, [{ olderThanHours: 48, limit: 50 }]);
  });
});
