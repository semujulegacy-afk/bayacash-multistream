// tests/refundQueueMonitor.test.js
//
// Covers services/refundQueueMonitor.js — the periodic sweep that pages
// ops (Slack, via notifier.js) when the pending admin-initiated refund
// queue backs up by depth or by age.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/refundQueueMonitor.js is loaded — same convention as
// tests/kycQueueMonitor.test.js and tests/disputeQueueMonitor.test.js.
// Swapping the cache entry for the module under test itself (not just its
// dependencies) between tests also resets its internal `lastAlertAt`
// cooldown state.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath       = require.resolve('../services/db');
const notifierPath = require.resolve('../services/notifier');
const monitorPath  = require.resolve('../services/refundQueueMonitor');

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

function hoursAgo(hrs) {
  return new Date(Date.now() - hrs * 60 * 60 * 1000);
}

function noopDb(overrides = {}) {
  return {
    getRefundQueueStats: async () => ({ count: 2, oldestCreatedAt: hoursAgo(1) }),
    ...overrides,
  };
}

describe('checkRefundQueueBacklog()', () => {
  test('under depth threshold and no age risk: no alert', async () => {
    const alerts = [];
    const dbStub = noopDb();
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(result.overDepth, false);
      assert.equal(result.overAge, false);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('over depth threshold: alerts', async () => {
    const alerts = [];
    const dbStub = noopDb({ getRefundQueueStats: async () => ({ count: 20, oldestCreatedAt: hoursAgo(1) }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(result.overDepth, true);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /backing up/i);
    assert.match(alerts[0].detail, /20 refund\(s\) pending/);
  });

  test('over age threshold, depth fine: alerts, reports hours waited', async () => {
    const alerts = [];
    const dbStub = noopDb({ getRefundQueueStats: async () => ({ count: 3, oldestCreatedAt: hoursAgo(72) }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(result.overDepth, false);
      assert.equal(result.overAge, true);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].detail, /waited 72\.0h/);
  });

  test('empty queue: no alert, no crash on null oldestCreatedAt', async () => {
    const alerts = [];
    const dbStub = noopDb({ getRefundQueueStats: async () => ({ count: 0, oldestCreatedAt: null }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(result.overDepth, false);
      assert.equal(result.overAge, false);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('re-alert cooldown: persistent backlog only pages once until it clears', async () => {
    const alerts = [];
    const dbStub = noopDb({ getRefundQueueStats: async () => ({ count: 20, oldestCreatedAt: hoursAgo(1) }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first  = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      const second = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(first.alerted, true);
      assert.equal(second.alerted, false, 'still over threshold, but within cooldown — should not re-alert');
    });

    assert.equal(alerts.length, 1);
  });

  test('cooldown resets once healthy, so the next incident alerts immediately', async () => {
    const alerts = [];
    let stub = noopDb({ getRefundQueueStats: async () => ({ count: 20, oldestCreatedAt: hoursAgo(1) }) });
    const dbStub = { getRefundQueueStats: async () => stub.getRefundQueueStats() };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(first.alerted, true);

      stub = noopDb({ getRefundQueueStats: async () => ({ count: 0, oldestCreatedAt: null }) });
      const cleared = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(cleared.alerted, false);

      stub = noopDb({ getRefundQueueStats: async () => ({ count: 16, oldestCreatedAt: hoursAgo(1) }) });
      const second = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(second.alerted, true);
    });

    assert.equal(alerts.length, 2);
  });

  test('sendOpsAlert throwing still sets the cooldown rather than retrying every sweep', async () => {
    const dbStub = noopDb({ getRefundQueueStats: async () => ({ count: 20, oldestCreatedAt: hoursAgo(1) }) });
    let calls = 0;
    const notifierStub = { sendOpsAlert: async () => { calls++; throw new Error('slack webhook failed'); } };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 }));
      const second = await monitor.checkRefundQueueBacklog({ alertCount: 15, alertAgeHours: 48 });
      assert.equal(second.alerted, false);
    });

    assert.equal(calls, 1);
  });

  test('startRefundQueueMonitor() runs an immediate check and can be stopped cleanly', async () => {
    let checks = 0;
    const dbStub = {
      getRefundQueueStats: async () => { checks++; return { count: 0, oldestCreatedAt: null }; },
    };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      monitor.startRefundQueueMonitor(60 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, 1, 'starting the monitor should run one check immediately');
      monitor.stopRefundQueueMonitor();
    });
  });
});
