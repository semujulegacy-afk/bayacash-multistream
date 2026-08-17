// tests/cryptoPayoutQueueMonitor.test.js
//
// Covers services/cryptoPayoutQueueMonitor.js — the periodic sweep that
// pages ops (Slack, via notifier.js) when pending crypto payouts back up
// by depth, or when one is approaching/past NOWPayments' ~1h auto-reject
// window.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/cryptoPayoutQueueMonitor.js is loaded — same convention as
// tests/disputeQueueMonitor.test.js and tests/kycQueueMonitor.test.js.
// Swapping the cache entry for the module under test itself (not just its
// dependencies) between tests also resets its internal `lastAlertAt`
// cooldown state.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath       = require.resolve('../services/db');
const notifierPath = require.resolve('../services/notifier');
const monitorPath  = require.resolve('../services/cryptoPayoutQueueMonitor');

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

function minutesAgo(mins) {
  return new Date(Date.now() - mins * 60 * 1000);
}

function makePayout(overrides = {}) {
  return {
    transactionId: 'tx_test1',
    creator:       'alice',
    cryptoCoin:    'btc',
    withdrawAmount: '0.01',
    timestamp:     minutesAgo(5),
    ...overrides,
  };
}

function noopDb(overrides = {}) {
  return {
    listPendingCryptoPayouts: async () => [],
    ...overrides,
  };
}

describe('checkCryptoPayoutQueueBacklog()', () => {
  test('under depth threshold and no deadline risk: no alert', async () => {
    const alerts = [];
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => [makePayout()] });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(result.overDepth, false);
      assert.equal(result.breached.length, 0);
      assert.equal(result.approaching.length, 0);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('over depth threshold, no deadline risk: alerts, framed as backlog', async () => {
    const alerts = [];
    const pending = Array.from({ length: 6 }, (_, i) => makePayout({ transactionId: `tx_${i}` }));
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => pending });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(result.overDepth, true);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /backing up/i);
    assert.match(alerts[0].detail, /6 crypto payout/);
  });

  test('approaching auto-reject window, depth fine: alerts, framed as approaching', async () => {
    const alerts = [];
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => [makePayout({ timestamp: minutesAgo(50) })] });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(result.overDepth, false);
      assert.equal(result.breached.length, 0);
      assert.equal(result.approaching.length, 1);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /approaching/i);
    assert.doesNotMatch(alerts[0].title, /past/i);
  });

  test('past auto-reject window: alerts, framed as past, reports minutes old', async () => {
    const alerts = [];
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => [makePayout({ timestamp: minutesAgo(75) })] });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(result.breached.length, 1);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /past the auto-reject window/i);
    assert.match(alerts[0].detail, /75min old/);
  });

  test('both depth and deadline risk at once: message includes both sections', async () => {
    const alerts = [];
    const pending = [
      ...Array.from({ length: 5 }, (_, i) => makePayout({ transactionId: `tx_${i}` })),
      makePayout({ transactionId: 'tx_old', timestamp: minutesAgo(70) }),
    ];
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => pending });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(result.overDepth, true);
      assert.equal(result.breached.length, 1);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].detail, /6 crypto payout\(s\) pending/);
    assert.match(alerts[0].detail, /past NOWPayments/i);
  });

  test('re-alert cooldown: persistent backlog only pages once until it clears', async () => {
    const alerts = [];
    const pending = Array.from({ length: 6 }, (_, i) => makePayout({ transactionId: `tx_${i}` }));
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => pending });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first  = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      const second = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(first.alerted, true);
      assert.equal(second.alerted, false, 'still over threshold, but within cooldown — should not re-alert');
    });

    assert.equal(alerts.length, 1);
  });

  test('cooldown resets once healthy, so the next incident alerts immediately', async () => {
    const alerts = [];
    const busy = Array.from({ length: 6 }, (_, i) => makePayout({ transactionId: `tx_${i}` }));
    let stub = noopDb({ listPendingCryptoPayouts: async () => busy });
    const dbStub = { listPendingCryptoPayouts: async () => stub.listPendingCryptoPayouts() };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(first.alerted, true);

      stub = noopDb();
      const cleared = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(cleared.alerted, false);

      stub = noopDb({ listPendingCryptoPayouts: async () => [makePayout()] });
      const second = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 1, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(second.alerted, true);
    });

    assert.equal(alerts.length, 2);
  });

  test('sendOpsAlert throwing still sets the cooldown rather than retrying every sweep', async () => {
    const pending = Array.from({ length: 6 }, (_, i) => makePayout({ transactionId: `tx_${i}` }));
    const dbStub = noopDb({ listPendingCryptoPayouts: async () => pending });
    let calls = 0;
    const notifierStub = { sendOpsAlert: async () => { calls++; throw new Error('slack webhook failed'); } };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 }));
      const second = await monitor.checkCryptoPayoutQueueBacklog({ alertCount: 5, autoRejectMinutes: 60, alertWithinMinutes: 15 });
      assert.equal(second.alerted, false);
    });

    assert.equal(calls, 1);
  });

  test('startCryptoPayoutQueueMonitor() runs an immediate check and can be stopped cleanly', async () => {
    let checks = 0;
    const dbStub = {
      listPendingCryptoPayouts: async () => { checks++; return []; },
    };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      monitor.startCryptoPayoutQueueMonitor(60 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, 1, 'starting the monitor should run one check immediately');
      monitor.stopCryptoPayoutQueueMonitor();
    });
  });
});
