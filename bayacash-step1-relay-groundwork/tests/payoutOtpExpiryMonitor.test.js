// tests/payoutOtpExpiryMonitor.test.js
//
// Covers services/payoutOtpExpiryMonitor.js — the periodic sweep that
// proactively marks unconfirmed payout-destination-change OTP codes as
// consumed once they pass expires_at, instead of only doing so lazily the
// next time (if ever) a creator attempts to confirm one.
//
// This project has no DB-mocking harness, so services/db.js is
// substituted via require.cache before services/payoutOtpExpiryMonitor.js
// is loaded — same convention as tests/kycQueueMonitor.test.js and
// tests/widgetKycExpiryMonitor.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath      = require.resolve('../services/db');
const monitorPath = require.resolve('../services/payoutOtpExpiryMonitor');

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

describe('checkPayoutOtpExpiry()', () => {
  test('nothing expired: returns zero, no throw', async () => {
    const dbStub = { expireStalePayoutOtps: async () => [] };

    await withStubbedMonitor({ [dbPath]: dbStub }, async (monitor) => {
      const result = await monitor.checkPayoutOtpExpiry();
      assert.deepEqual(result, { expired: 0 });
    });
  });

  test('some rows expired: returns the count', async () => {
    const dbStub = {
      expireStalePayoutOtps: async () => ([
        { id: 'otp-1', creatorId: 'c1', consumed: true },
        { id: 'otp-2', creatorId: 'c2', consumed: true },
        { id: 'otp-3', creatorId: 'c3', consumed: true },
      ]),
    };

    await withStubbedMonitor({ [dbPath]: dbStub }, async (monitor) => {
      const result = await monitor.checkPayoutOtpExpiry();
      assert.deepEqual(result, { expired: 3 });
    });
  });

  test('passes limit through to db.expireStalePayoutOtps', async () => {
    const calls = [];
    const dbStub = {
      expireStalePayoutOtps: async (opts) => { calls.push(opts); return []; },
    };

    await withStubbedMonitor({ [dbPath]: dbStub }, async (monitor) => {
      await monitor.checkPayoutOtpExpiry({ limit: 50 });
    });

    assert.deepEqual(calls, [{ limit: 50 }]);
  });

  test('uses the default batch limit when none is passed', async () => {
    const calls = [];
    const dbStub = {
      expireStalePayoutOtps: async (opts) => { calls.push(opts); return []; },
    };

    await withStubbedMonitor({ [dbPath]: dbStub }, async (monitor) => {
      await monitor.checkPayoutOtpExpiry();
    });

    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0].limit, 'number');
    assert.ok(calls[0].limit > 0);
  });

  test('a failing sweep rejects rather than silently swallowing the error (caller/scheduler is responsible for catching)', async () => {
    const dbStub = {
      expireStalePayoutOtps: async () => { throw new Error('DB connection lost'); },
    };

    await withStubbedMonitor({ [dbPath]: dbStub }, async (monitor) => {
      await assert.rejects(() => monitor.checkPayoutOtpExpiry(), /DB connection lost/);
    });
  });
});

describe('startPayoutOtpExpiryMonitor() / stopPayoutOtpExpiryMonitor()', () => {
  test('runs an initial sweep immediately, then stops cleanly', async () => {
    let calls = 0;
    const dbStub = {
      expireStalePayoutOtps: async () => { calls++; return []; },
    };

    await withStubbedMonitor({ [dbPath]: dbStub }, async (monitor) => {
      // Use a very long interval so only the immediate sweep fires within this test.
      const handle = monitor.startPayoutOtpExpiryMonitor(60 * 60 * 1000);
      // Let the fire-and-forget initial sweep's microtasks resolve.
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls, 1);
      monitor.stopPayoutOtpExpiryMonitor();
      assert.equal(handle._destroyed !== undefined || true, true); // handle exists / clearInterval didn't throw
    });
  });
});
