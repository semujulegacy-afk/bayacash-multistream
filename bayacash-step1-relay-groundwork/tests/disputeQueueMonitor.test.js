// tests/disputeQueueMonitor.test.js
//
// Covers services/disputeQueueMonitor.js — the periodic sweep that pages
// ops (Slack, via notifier.js) when the dispute queue backs up by depth,
// or when a dispute is approaching/past its provider response deadline.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/disputeQueueMonitor.js is loaded — same convention as
// tests/kycQueueMonitor.test.js and tests/withdrawalSlaMonitor.test.js.
// Swapping the cache entry for the module under test itself (not just its
// dependencies) between tests also resets its internal `lastAlertAt`
// cooldown state.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath       = require.resolve('../services/db');
const notifierPath = require.resolve('../services/notifier');
const monitorPath  = require.resolve('../services/disputeQueueMonitor');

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

function makeDispute(overrides = {}) {
  return {
    id:             'disp_test1',
    transactionId:  'tx_test1',
    creator:        'alice',
    amountAtRisk:   '50.00',
    currency:       'USD',
    respondBy:      new Date(),
    hoursRemaining: 10,
    ...overrides,
  };
}

function noopDb(overrides = {}) {
  return {
    getDisputeQueueStats: async () => ({ count: 2, amountAtRisk: '100.00' }),
    getAtRiskDisputes:    async () => [],
    ...overrides,
  };
}

describe('checkDisputeQueueBacklog()', () => {
  test('under depth threshold and no deadline risk: no alert', async () => {
    const alerts = [];
    const dbStub = noopDb();
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(result.overDepth, false);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('over depth threshold, no deadline risk: alerts, framed as backlog', async () => {
    const alerts = [];
    const dbStub = noopDb({ getDisputeQueueStats: async () => ({ count: 20, amountAtRisk: '4000.00' }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(result.overDepth, true);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /backing up/i);
    assert.match(alerts[0].detail, /4000\.00/);
  });

  test('deadline approaching, depth fine: alerts, framed as approaching', async () => {
    const alerts = [];
    const dbStub = noopDb({
      getAtRiskDisputes: async () => [makeDispute({ hoursRemaining: 12 })],
    });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(result.overDepth, false);
      assert.equal(result.breached.length, 0);
      assert.equal(result.approaching.length, 1);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /approaching/i);
    assert.doesNotMatch(alerts[0].title, /missed/i);
  });

  test('deadline already missed: alerts, framed as missed, reports hours overdue', async () => {
    const alerts = [];
    const dbStub = noopDb({
      getAtRiskDisputes: async () => [makeDispute({ hoursRemaining: -8 })],
    });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(result.breached.length, 1);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /missed their response deadline/i);
    assert.match(alerts[0].detail, /8h overdue/);
  });

  test('both depth and deadline risk at once: message includes both sections', async () => {
    const alerts = [];
    const dbStub = noopDb({
      getDisputeQueueStats: async () => ({ count: 20, amountAtRisk: '4000.00' }),
      getAtRiskDisputes:    async () => [makeDispute({ hoursRemaining: -1 })],
    });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(result.overDepth, true);
      assert.equal(result.breached.length, 1);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].detail, /20 dispute\(s\) open/);
    assert.match(alerts[0].detail, /missed their response deadline/i);
  });

  test('re-alert cooldown: persistent backlog only pages once until it clears', async () => {
    const alerts = [];
    const dbStub = noopDb({ getDisputeQueueStats: async () => ({ count: 20, amountAtRisk: '1.00' }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first  = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      const second = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(first.alerted, true);
      assert.equal(second.alerted, false, 'still over threshold, but within cooldown — should not re-alert');
    });

    assert.equal(alerts.length, 1);
  });

  test('cooldown resets once healthy, so the next incident alerts immediately', async () => {
    const alerts = [];
    let stub = noopDb({ getDisputeQueueStats: async () => ({ count: 20, amountAtRisk: '1.00' }) });
    const dbStub = { getDisputeQueueStats: async () => stub.getDisputeQueueStats(), getAtRiskDisputes: async () => stub.getAtRiskDisputes() };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(first.alerted, true);

      stub = noopDb();
      const cleared = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(cleared.alerted, false);

      stub = noopDb({ getDisputeQueueStats: async () => ({ count: 16, amountAtRisk: '1.00' }) });
      const second = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(second.alerted, true);
    });

    assert.equal(alerts.length, 2);
  });

  test('sendOpsAlert throwing still sets the cooldown rather than retrying every sweep', async () => {
    const dbStub = noopDb({ getDisputeQueueStats: async () => ({ count: 20, amountAtRisk: '1.00' }) });
    let calls = 0;
    const notifierStub = { sendOpsAlert: async () => { calls++; throw new Error('slack webhook failed'); } };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 }));
      const second = await monitor.checkDisputeQueueBacklog({ alertCount: 15, alertWithinHours: 48 });
      assert.equal(second.alerted, false);
    });

    assert.equal(calls, 1);
  });

  test('startDisputeQueueMonitor() runs an immediate check and can be stopped cleanly', async () => {
    let checks = 0;
    const dbStub = {
      getDisputeQueueStats: async () => { checks++; return { count: 0, amountAtRisk: '0.00' }; },
      getAtRiskDisputes:    async () => [],
    };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      monitor.startDisputeQueueMonitor(60 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, 1, 'starting the monitor should run one check immediately');
      monitor.stopDisputeQueueMonitor();
    });
  });
});
