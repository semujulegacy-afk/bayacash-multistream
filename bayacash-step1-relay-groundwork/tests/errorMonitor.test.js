// tests/errorMonitor.test.js
//
// Covers services/errorMonitor.js — the optional Sentry wrapper. Since
// this module's whole point is "never a hard requirement", the tests
// focus on: no SENTRY_DSN => everything is a safe no-op, and every public
// function never throws even if the underlying Sentry client misbehaves.
//
// This project has no DB-mocking harness / mocking library, so
// require.cache substitution is used to stub '@sentry/node' itself,
// same convention as every other test file's require.cache stubbing of
// db.js/notifier.js/providers.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const sentryPath = require.resolve('@sentry/node');
const errorMonitorPath = require.resolve('../services/errorMonitor');

function withStubbedErrorMonitor(sentryStub, fn) {
  const savedTarget = require.cache[errorMonitorPath];
  const savedSentry = require.cache[sentryPath];
  if (sentryStub) {
    require.cache[sentryPath] = { id: sentryPath, filename: sentryPath, loaded: true, exports: sentryStub };
  }
  delete require.cache[errorMonitorPath];

  return Promise.resolve()
    .then(() => fn(require(errorMonitorPath)))
    .finally(() => {
      if (savedSentry) require.cache[sentryPath] = savedSentry; else delete require.cache[sentryPath];
      if (savedTarget) require.cache[errorMonitorPath] = savedTarget; else delete require.cache[errorMonitorPath];
    });
}

describe('errorMonitor — no SENTRY_DSN configured', () => {
  test('init(), captureException(), captureMessage(), flush() are all safe no-ops', async () => {
    const originalDsn = process.env.SENTRY_DSN;
    delete process.env.SENTRY_DSN;

    try {
      await withStubbedErrorMonitor(null, async (errorMonitor) => {
        errorMonitor.init();
        // None of these should throw, and none should require @sentry/node
        // to have ever been required.
        errorMonitor.captureException(new Error('should be swallowed'));
        errorMonitor.captureMessage('should also be swallowed');
        await errorMonitor.flush();
      });
    } finally {
      if (originalDsn !== undefined) process.env.SENTRY_DSN = originalDsn;
    }
  });
});

describe('errorMonitor — SENTRY_DSN configured', () => {
  test('init() calls Sentry.init() with the DSN and errors-only tracing', async () => {
    const originalDsn = process.env.SENTRY_DSN;
    process.env.SENTRY_DSN = 'https://fake@sentry.example/1';

    const initCalls = [];
    const sentryStub = {
      init: (opts) => initCalls.push(opts),
      captureException: () => {},
      captureMessage: () => {},
      close: async () => true,
    };

    try {
      await withStubbedErrorMonitor(sentryStub, async (errorMonitor) => {
        errorMonitor.init();
        assert.equal(initCalls.length, 1);
        assert.equal(initCalls[0].dsn, 'https://fake@sentry.example/1');
        assert.equal(initCalls[0].tracesSampleRate, 0);
      });
    } finally {
      if (originalDsn !== undefined) process.env.SENTRY_DSN = originalDsn; else delete process.env.SENTRY_DSN;
    }
  });

  test('captureException() forwards the error and context, and never throws even if Sentry itself throws', async () => {
    const originalDsn = process.env.SENTRY_DSN;
    process.env.SENTRY_DSN = 'https://fake@sentry.example/1';

    const captured = [];
    const sentryStub = {
      init: () => {},
      captureException: (err, opts) => { captured.push({ err, opts }); throw new Error('sentry SDK internal failure'); },
      captureMessage: () => {},
      close: async () => true,
    };

    try {
      await withStubbedErrorMonitor(sentryStub, async (errorMonitor) => {
        errorMonitor.init();
        const testErr = new Error('boom');
        // Must not throw/reject even though the stubbed Sentry client does.
        errorMonitor.captureException(testErr, { txId: 'tx_123' });
        assert.equal(captured.length, 1);
        assert.equal(captured[0].err, testErr);
        assert.deepEqual(captured[0].opts, { extra: { txId: 'tx_123' } });
      });
    } finally {
      if (originalDsn !== undefined) process.env.SENTRY_DSN = originalDsn; else delete process.env.SENTRY_DSN;
    }
  });

  test('flush() awaits Sentry.close() and never rejects even if it throws', async () => {
    const originalDsn = process.env.SENTRY_DSN;
    process.env.SENTRY_DSN = 'https://fake@sentry.example/1';

    let closeCalled = false;
    const sentryStub = {
      init: () => {},
      captureException: () => {},
      captureMessage: () => {},
      close: async () => { closeCalled = true; throw new Error('network error during close'); },
    };

    try {
      await withStubbedErrorMonitor(sentryStub, async (errorMonitor) => {
        errorMonitor.init();
        await errorMonitor.flush(500); // must resolve, not reject
        assert.equal(closeCalled, true);
      });
    } finally {
      if (originalDsn !== undefined) process.env.SENTRY_DSN = originalDsn; else delete process.env.SENTRY_DSN;
    }
  });
});
