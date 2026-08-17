// tests/fraudSpikeMonitor.test.js
//
// Covers services/fraudSpikeMonitor.js — the periodic sweep that pages ops
// (Slack, via notifier.js) when the flagged/blocked rate in
// fraud_tip_attempts spikes, either in aggregate or concentrated on a
// single IP/creator.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/fraudSpikeMonitor.js is loaded — same convention as
// tests/disputeQueueMonitor.test.js and tests/refundQueueMonitor.test.js.
// Swapping the cache entry for the module under test itself (not just its
// dependencies) between tests also resets its internal `lastAlertAt`
// cooldown state.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath       = require.resolve('../services/db');
const notifierPath = require.resolve('../services/notifier');
const monitorPath  = require.resolve('../services/fraudSpikeMonitor');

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

function noopDb(overrides = {}) {
  return {
    getFraudAttemptSpikeStats: async () => ({ count: 3, byIp: [], byCreator: [] }),
    ...overrides,
  };
}

describe('checkFraudAttemptSpike()', () => {
  test('under total threshold and no concentration risk: no alert', async () => {
    const alerts = [];
    const dbStub = noopDb();
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(result.overTotal, false);
      assert.equal(result.hotIps.length, 0);
      assert.equal(result.hotCreators.length, 0);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('over total threshold, no concentration: alerts, framed as rate spike', async () => {
    const alerts = [];
    const dbStub = noopDb({ getFraudAttemptSpikeStats: async () => ({
      count: 30,
      byIp: [{ ip: '1.1.1.1', count: 2 }],
      byCreator: [{ creator: 'alice', count: 2 }],
    }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(result.overTotal, true);
      assert.equal(result.hotIps.length, 0);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /spiking/i);
    assert.match(alerts[0].detail, /30 flagged\/blocked/);
  });

  test('single IP concentration, total fine: alerts, framed as concentrated on one IP', async () => {
    const alerts = [];
    const dbStub = noopDb({ getFraudAttemptSpikeStats: async () => ({
      count: 12,
      byIp: [{ ip: '9.9.9.9', count: 11 }],
      byCreator: [{ creator: 'bob', count: 1 }],
    }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(result.overTotal, false);
      assert.equal(result.hotIps.length, 1);
      assert.equal(result.hotCreators.length, 0);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /one IP/i);
    assert.match(alerts[0].detail, /9\.9\.9\.9/);
  });

  test('single creator concentration, total fine: alerts, framed as concentrated on one creator', async () => {
    const alerts = [];
    const dbStub = noopDb({ getFraudAttemptSpikeStats: async () => ({
      count: 12,
      byIp: [{ ip: '9.9.9.9', count: 1 }],
      byCreator: [{ creator: 'carol', count: 11 }],
    }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(result.hotCreators.length, 1);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /one creator/i);
    assert.match(alerts[0].detail, /@carol/);
  });

  test('alert message clarifies flagged attempts are never blocked', async () => {
    const alerts = [];
    const dbStub = noopDb({ getFraudAttemptSpikeStats: async () => ({ count: 30, byIp: [], byCreator: [] }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
    });

    assert.match(alerts[0].detail, /allowed to proceed and only flagged/i);
  });

  test('re-alert cooldown: persistent spike only pages once until it clears', async () => {
    const alerts = [];
    const dbStub = noopDb({ getFraudAttemptSpikeStats: async () => ({ count: 30, byIp: [], byCreator: [] }) });
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first  = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      const second = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(first.alerted, true);
      assert.equal(second.alerted, false, 'still over threshold, but within cooldown — should not re-alert');
    });

    assert.equal(alerts.length, 1);
  });

  test('cooldown resets once healthy, so the next incident alerts immediately', async () => {
    const alerts = [];
    let stub = noopDb({ getFraudAttemptSpikeStats: async () => ({ count: 30, byIp: [], byCreator: [] }) });
    const dbStub = { getFraudAttemptSpikeStats: async (opts) => stub.getFraudAttemptSpikeStats(opts) };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(first.alerted, true);

      stub = noopDb({ getFraudAttemptSpikeStats: async () => ({ count: 0, byIp: [], byCreator: [] }) });
      const cleared = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(cleared.alerted, false);

      stub = noopDb({ getFraudAttemptSpikeStats: async () => ({ count: 26, byIp: [], byCreator: [] }) });
      const second = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(second.alerted, true);
    });

    assert.equal(alerts.length, 2);
  });

  test('sendOpsAlert throwing still sets the cooldown rather than retrying every sweep', async () => {
    const dbStub = noopDb({ getFraudAttemptSpikeStats: async () => ({ count: 30, byIp: [], byCreator: [] }) });
    let calls = 0;
    const notifierStub = { sendOpsAlert: async () => { calls++; throw new Error('slack webhook failed'); } };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 }));
      const second = await monitor.checkFraudAttemptSpike({ windowMinutes: 15, totalAlertCount: 25, singleAlertCount: 10 });
      assert.equal(second.alerted, false);
    });

    assert.equal(calls, 1);
  });

  test('startFraudSpikeMonitor() runs an immediate check and can be stopped cleanly', async () => {
    let checks = 0;
    const dbStub = {
      getFraudAttemptSpikeStats: async () => { checks++; return { count: 0, byIp: [], byCreator: [] }; },
    };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      monitor.startFraudSpikeMonitor(60 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, 1, 'starting the monitor should run one check immediately');
      monitor.stopFraudSpikeMonitor();
    });
  });
});
