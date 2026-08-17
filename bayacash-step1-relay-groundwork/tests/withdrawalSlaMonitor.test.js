// tests/withdrawalSlaMonitor.test.js
//
// Covers services/withdrawalSlaMonitor.js — the periodic sweep that pages
// ops (Slack, via notifier.js) when pending withdrawals are approaching or
// have already breached the 48h processing SLA.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/withdrawalSlaMonitor.js is loaded — same convention as
// tests/kycQueueMonitor.test.js and tests/reconciliation.test.js. Swapping
// the cache entry for the module under test itself (not just its
// dependencies) between tests also resets its internal `lastAlertAt`
// cooldown state.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath       = require.resolve('../services/db');
const notifierPath = require.resolve('../services/notifier');
const monitorPath  = require.resolve('../services/withdrawalSlaMonitor');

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

function makeWithdrawal(overrides = {}) {
  return {
    transactionId:  'wd_test1',
    creator:        'alice',
    amount:         '100.00',
    currency:       'USD',
    requestedAt:    new Date(),
    slaDeadline:    new Date(),
    hoursRemaining: 3,
    ...overrides,
  };
}

describe('checkWithdrawalSla()', () => {
  test('nothing at risk: no alert', async () => {
    const alerts = [];
    const dbStub = { getAtRiskWithdrawals: async () => [] };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(result.atRisk.length, 0);
      assert.equal(result.alerted, false);
    });

    assert.equal(alerts.length, 0);
  });

  test('approaching but not breached: alerts, framed as "approaching"', async () => {
    const alerts = [];
    const dbStub = { getAtRiskWithdrawals: async () => [makeWithdrawal({ hoursRemaining: 4 })] };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(result.breached.length, 0);
      assert.equal(result.approaching.length, 1);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /approaching/i);
    assert.doesNotMatch(alerts[0].title, /breached/i);
    assert.match(alerts[0].detail, /wd_test1/);
  });

  test('already breached: alerts, framed as "breached", and reports hours overdue', async () => {
    const alerts = [];
    const dbStub = { getAtRiskWithdrawals: async () => [makeWithdrawal({ hoursRemaining: -5 })] };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(result.breached.length, 1);
      assert.equal(result.approaching.length, 0);
      assert.equal(result.alerted, true);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /breached/i);
    assert.match(alerts[0].detail, /5h overdue/);
  });

  test('mix of breached and approaching: both sections appear, title prioritizes breached', async () => {
    const alerts = [];
    const dbStub = {
      getAtRiskWithdrawals: async () => [
        makeWithdrawal({ transactionId: 'wd_breached', hoursRemaining: -2 }),
        makeWithdrawal({ transactionId: 'wd_approaching', hoursRemaining: 3 }),
      ],
    };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const result = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(result.breached.length, 1);
      assert.equal(result.approaching.length, 1);
    });

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /breached/i);
    assert.match(alerts[0].detail, /wd_breached/);
    assert.match(alerts[0].detail, /wd_approaching/);
  });

  test('re-alert cooldown: a persistent at-risk set only pages once until it clears', async () => {
    const alerts = [];
    const dbStub = { getAtRiskWithdrawals: async () => [makeWithdrawal({ hoursRemaining: -1 })] };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first  = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      const second = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(first.alerted, true);
      assert.equal(second.alerted, false, 'still at risk, but within cooldown — should not re-alert');
    });

    assert.equal(alerts.length, 1, 'exactly one Slack alert should have fired across both checks');
  });

  test('cooldown resets once nothing is at risk, so the next breach alerts immediately', async () => {
    const alerts = [];
    let atRisk = [makeWithdrawal({ hoursRemaining: -1 })];
    const dbStub = { getAtRiskWithdrawals: async () => atRisk };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      const first = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(first.alerted, true);

      // Cleared — an admin pushed the withdrawal through.
      atRisk = [];
      const cleared = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(cleared.alerted, false);

      // A new withdrawal enters the risk window — should page right away.
      atRisk = [makeWithdrawal({ transactionId: 'wd_new', hoursRemaining: 2 })];
      const second = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(second.alerted, true);
    });

    assert.equal(alerts.length, 2, 'two separate at-risk incidents should each page once');
  });

  test('sendOpsAlert throwing still sets the cooldown rather than retrying every sweep', async () => {
    const dbStub = { getAtRiskWithdrawals: async () => [makeWithdrawal({ hoursRemaining: -1 })] };
    let calls = 0;
    const notifierStub = { sendOpsAlert: async () => { calls++; throw new Error('slack webhook failed'); } };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 }));
      const second = await monitor.checkWithdrawalSla({ withinHours: 6, slaHours: 48 });
      assert.equal(second.alerted, false);
    });

    assert.equal(calls, 1, 'sendOpsAlert should only have been attempted once despite the persistent at-risk set');
  });

  test('startWithdrawalSlaMonitor() runs an immediate check and can be stopped cleanly', async () => {
    let checks = 0;
    const dbStub = { getAtRiskWithdrawals: async () => { checks++; return []; } };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedMonitor({ [dbPath]: dbStub, [notifierPath]: notifierStub }, async (monitor) => {
      monitor.startWithdrawalSlaMonitor(30 * 60 * 1000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, 1, 'starting the monitor should run one check immediately');
      monitor.stopWithdrawalSlaMonitor();
    });
  });
});
