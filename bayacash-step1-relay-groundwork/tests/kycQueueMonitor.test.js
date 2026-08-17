// tests/kycQueueMonitor.test.js
//
// Covers services/kycQueueMonitor.js — the periodic sweep that pages ops
// (Slack, via notifier.js) when the pending-KYC manual-review queue backs
// up by depth or by age.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/kycQueueMonitor.js is loaded — this runs with no real Postgres
// connection or network access, same convention as
// tests/reconciliation.test.js. Swapping the cache entry for the module
// under test itself (not just its dependencies) between tests also resets
// its internal `lastAlertAt` cooldown state, so cooldown behavior can be
// tested deliberately within a single `withStubbedMonitor` block without
// leaking into other tests.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const monitorPath   = require.resolve('../services/kycQueueMonitor');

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

function hoursAgo(h) {
  return new Date(Date.now() - h * 60 * 60 * 1000);
}

describe('checkKycQueueBacklog()', () => {
  test('queue under both thresholds: no alert', async () => {
    const alerts = [];
    const dbStub = { getKycQueueStats: async () => ({ count: 3, oldestSubmittedAt: hoursAgo(1) }) };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(result.overDepth, false);
      assert.equal(result.overAge, false);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('over depth threshold: alerts, with the count in the message', async () => {
    const alerts = [];
    const dbStub = { getKycQueueStats: async () => ({ count: 25, oldestSubmittedAt: hoursAgo(2) }) };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(result.overDepth, true);
      assert.equal(result.overAge, false);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /backing up/i);
    assert.match(alerts[0].detail, /25 creator/);
  });

  test('over age threshold only (small queue, one very stale submission): alerts', async () => {
    const alerts = [];
    const dbStub = { getKycQueueStats: async () => ({ count: 2, oldestSubmittedAt: hoursAgo(30) }) };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(result.overDepth, false);
      assert.equal(result.overAge, true);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].detail, /waited 30\.0h/);
  });

  test('empty queue: no alert, and oldestAgeHours is reported as 0 rather than throwing', async () => {
    const alerts = [];
    const dbStub = { getKycQueueStats: async () => ({ count: 0, oldestSubmittedAt: null }) };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(result.overDepth, false);
      assert.equal(result.overAge, false);
      assert.equal(result.oldestAgeHours, 0);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('re-alert cooldown: a persistent backlog only pages once until it clears', async () => {
    const alerts = [];
    const dbStub = { getKycQueueStats: async () => ({ count: 25, oldestSubmittedAt: hoursAgo(2) }) };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first  = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      const second = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(first.alerted, true);
      assert.equal(second.alerted, false, 'still over threshold, but within cooldown — should not re-alert');
    });

    assert.equal(alerts.length, 1, 'exactly one Slack alert should have fired across both checks');
  });

  test('cooldown resets once the queue clears, so the next backlog alerts immediately', async () => {
    const alerts = [];
    let stats = { count: 25, oldestSubmittedAt: hoursAgo(2) };
    const dbStub = { getKycQueueStats: async () => stats };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(first.alerted, true);

      // Queue clears — an admin worked through it.
      stats = { count: 1, oldestSubmittedAt: hoursAgo(0.5) };
      const cleared = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(cleared.alerted, false);

      // Backs up again — should page right away, not wait out the cooldown.
      stats = { count: 22, oldestSubmittedAt: hoursAgo(1) };
      const second = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(second.alerted, true);
    });

    assert.equal(alerts.length, 2, 'two separate backlog incidents should each page once');
  });

  test('sendOpsAlert throwing (e.g. Slack down) still sets the cooldown rather than retrying every sweep', async () => {
    const dbStub = { getKycQueueStats: async () => ({ count: 25, oldestSubmittedAt: hoursAgo(2) }) };
    let calls = 0;
    const notifierStub = { sendOpsAlert: async () => { calls++; throw new Error('slack webhook failed'); } };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 }));
      // Second check within the cooldown window should not call sendOpsAlert again.
      const second = await monitor.checkKycQueueBacklog({ alertCount: 20, alertAgeHours: 24 });
      assert.equal(second.alerted, false);
    });

    assert.equal(calls, 1, 'sendOpsAlert should only have been attempted once despite the persistent backlog');
  });

  test('startKycQueueMonitor() runs an immediate check and can be stopped cleanly', async () => {
    let checks = 0;
    const dbStub = { getKycQueueStats: async () => { checks++; return { count: 0, oldestSubmittedAt: null }; } };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      monitor.startKycQueueMonitor(60 * 60 * 1000);
      // Immediate check runs async (not awaited internally) — give it a tick.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, 1, 'starting the monitor should run one check immediately');
      monitor.stopKycQueueMonitor();
    });
  });
});
