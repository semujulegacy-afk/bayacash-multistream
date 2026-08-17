// tests/webhookDeliveryQueue.test.js
//
// Covers services/webhookDeliveryQueue.js — the periodic sweep that
// retries creator webhook deliveries with backoff, dead-letters them
// after MAX_ATTEMPTS, and auto-disables a webhook (+ pages ops) after
// DEAD_LETTER_DISABLE_THRESHOLD consecutive dead-lettered deliveries.
// Same shape as services/payoutRetryQueue.js; had no direct or indirect
// test coverage at all before this file.
//
// This project has no DB-mocking harness, so services/db.js,
// services/creatorWebhooks.js, and services/notifier.js are substituted
// via require.cache before services/webhookDeliveryQueue.js is loaded —
// same convention as tests/disputeQueueMonitor.test.js and
// tests/kycQueueMonitor.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath              = require.resolve('../services/db');
const creatorWebhooksPath = require.resolve('../services/creatorWebhooks');
const notifierPath        = require.resolve('../services/notifier');
const queuePath            = require.resolve('../services/webhookDeliveryQueue');

function withStubbedQueue(overrides, fn) {
  const savedTarget = require.cache[queuePath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[queuePath];

  return Promise.resolve()
    .then(() => fn(require(queuePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[queuePath] = savedTarget; else delete require.cache[queuePath];
    });
}

function makeRow(overrides = {}) {
  return {
    id: 'wd_test1',
    webhook_id: 'wh_test1',
    url: 'https://example.com/hook',
    secret: 'whsec_test',
    event_type: 'tip.created',
    payload: { amount: '10.00' },
    attempt_count: 0,
    enabled: true,
    ...overrides,
  };
}

function noopDb(overrides = {}) {
  return {
    claimDueWebhookDeliveries: async () => [],
    reclaimStuckWebhookDeliveries: async () => 0,
    markWebhookDeliveryResult: async () => {},
    listRecentDeliveriesForWebhook: async () => [],
    disableWebhookById: async () => {},
    ...overrides,
  };
}

// ── processOneDelivery() ────────────────────────────────────────────────────

describe('processOneDelivery()', () => {
  test('a disabled webhook is dead-lettered immediately, without attempting delivery', async () => {
    const marks = [];
    let deliveryAttempted = false;
    const dbStub = noopDb({
      markWebhookDeliveryResult: async (id, result) => marks.push({ id, ...result }),
    });
    const creatorWebhooksStub = {
      attemptDelivery: async () => { deliveryAttempted = true; },
    };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processOneDelivery(makeRow({ enabled: false, attempt_count: 2 }));
      }
    );

    assert.equal(deliveryAttempted, false);
    assert.equal(marks.length, 1);
    assert.equal(marks[0].status, 'dead_letter');
    assert.equal(marks[0].attemptCount, 2); // unchanged — never actually attempted
    assert.match(marks[0].lastError, /disabled before delivery/i);
  });

  test('a successful delivery is marked delivered with the incremented attempt count', async () => {
    const marks = [];
    const dbStub = noopDb({
      markWebhookDeliveryResult: async (id, result) => marks.push({ id, ...result }),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => ({ status: 200 }) };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processOneDelivery(makeRow({ attempt_count: 1 }));
      }
    );

    assert.equal(marks.length, 1);
    assert.equal(marks[0].status, 'delivered');
    assert.equal(marks[0].attemptCount, 2);
  });

  test('a failed delivery under MAX_ATTEMPTS is re-queued as pending with a backoff nextAttemptAt', async () => {
    const marks = [];
    const dbStub = noopDb({
      markWebhookDeliveryResult: async (id, result) => marks.push({ id, ...result }),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('ECONNREFUSED'); } };

    const before = Date.now();
    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processOneDelivery(makeRow({ attempt_count: 0 }));
      }
    );

    assert.equal(marks.length, 1);
    assert.equal(marks[0].status, 'pending');
    assert.equal(marks[0].attemptCount, 1);
    assert.equal(marks[0].lastError, 'ECONNREFUSED');
    // nextBackoffDate() is called with the POST-increment attemptCount
    // (1 here, since row.attempt_count started at 0), and indexes
    // BACKOFF_MINUTES with that same value — so a first failure lands on
    // BACKOFF_MINUTES[1] (5 minutes), not BACKOFF_MINUTES[0] (1 minute).
    // The 1-minute tier is effectively unreachable, since attemptCount is
    // never 0 when nextBackoffDate() is called. Documenting the actual
    // behavior here rather than the assumption a variable name suggests.
    const deltaMs = marks[0].nextAttemptAt.getTime() - before;
    assert.ok(deltaMs > 295_000 && deltaMs < 305_000, `expected ~5min backoff, got ${deltaMs}ms`);
  });

  test('backoff clamps to the longest tier (8h) once attemptCount exceeds the table length', async () => {
    const marks = [];
    const dbStub = noopDb({
      markWebhookDeliveryResult: async (id, result) => marks.push({ id, ...result }),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('still down'); } };

    const before = Date.now();
    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        // attempt_count: 4 -> attemptCount: 5, still under MAX_ATTEMPTS (6),
        // so it's re-queued rather than dead-lettered — and 5 is already
        // past the end of BACKOFF_MINUTES's indices (0..5, so index 5 is
        // the last), landing on the clamped 480-minute (8h) tier.
        await queue.processOneDelivery(makeRow({ attempt_count: 4 }));
      }
    );

    assert.equal(marks[0].status, 'pending');
    const deltaMs = marks[0].nextAttemptAt.getTime() - before;
    const eightHoursMs = 8 * 60 * 60 * 1000;
    assert.ok(
      Math.abs(deltaMs - eightHoursMs) < 5_000,
      `expected ~8h backoff, got ${deltaMs}ms`
    );
  });

  test('a failed delivery reaching MAX_ATTEMPTS is dead-lettered instead of re-queued', async () => {
    const marks = [];
    const dbStub = noopDb({
      markWebhookDeliveryResult: async (id, result) => marks.push({ id, ...result }),
      listRecentDeliveriesForWebhook: async () => [], // not enough for auto-disable
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('HTTP 500'); } };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        // attempt_count: 5 -> attemptCount becomes 6, which equals MAX_ATTEMPTS.
        await queue.processOneDelivery(makeRow({ attempt_count: 5 }));
      }
    );

    assert.equal(marks.length, 1);
    assert.equal(marks[0].status, 'dead_letter');
    assert.equal(marks[0].attemptCount, 6);
    assert.equal(marks[0].lastError, 'HTTP 500');
  });

  test('auto-disables the webhook and pages ops once dead-letters reach the threshold', async () => {
    const marks = [];
    const disabled = [];
    const alerts = [];
    const dbStub = noopDb({
      markWebhookDeliveryResult: async (id, result) => marks.push({ id, ...result }),
      disableWebhookById: async (webhookId, reason) => disabled.push({ webhookId, reason }),
      // 10 recent deliveries, all dead-lettered — meets
      // DEAD_LETTER_DISABLE_THRESHOLD exactly.
      listRecentDeliveriesForWebhook: async () =>
        Array.from({ length: 10 }, () => ({ status: 'dead_letter' })),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('HTTP 404'); } };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: notifierStub },
      async (queue) => {
        await queue.processOneDelivery(makeRow({ attempt_count: 5, webhook_id: 'wh_bad', url: 'https://dead.example.com/hook' }));
      }
    );

    assert.equal(disabled.length, 1);
    assert.equal(disabled[0].webhookId, 'wh_bad');
    assert.match(disabled[0].reason, /10 consecutive failed deliveries/);

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /auto-disabled/i);
    assert.match(alerts[0].detail, /wh_bad/);
    assert.match(alerts[0].detail, /dead\.example\.com/);
  });

  test('does NOT auto-disable when dead-letters are under the threshold', async () => {
    const disabled = [];
    const alerts = [];
    const dbStub = noopDb({
      markWebhookDeliveryResult: async () => {},
      disableWebhookById: async (webhookId, reason) => disabled.push({ webhookId, reason }),
      // Only 9 of the last 10 are dead-lettered — one short of the threshold.
      listRecentDeliveriesForWebhook: async () => [
        ...Array.from({ length: 9 }, () => ({ status: 'dead_letter' })),
        { status: 'delivered' },
      ],
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('HTTP 500'); } };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: notifierStub },
      async (queue) => {
        await queue.processOneDelivery(makeRow({ attempt_count: 5 }));
      }
    );

    assert.equal(disabled.length, 0);
    assert.equal(alerts.length, 0);
  });

  test('a disableWebhookById failure does not throw out of processOneDelivery (caught and swallowed)', async () => {
    const dbStub = noopDb({
      markWebhookDeliveryResult: async () => {},
      disableWebhookById: async () => { throw new Error('DB unavailable'); },
      listRecentDeliveriesForWebhook: async () => Array.from({ length: 10 }, () => ({ status: 'dead_letter' })),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('HTTP 500'); } };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: notifierStub },
      async (queue) => {
        // Should resolve, not reject, even though disableWebhookById throws.
        await queue.processOneDelivery(makeRow({ attempt_count: 5 }));
      }
    );
  });

  test('a sendOpsAlert failure does not throw out of processOneDelivery (caught and swallowed)', async () => {
    const dbStub = noopDb({
      markWebhookDeliveryResult: async () => {},
      disableWebhookById: async () => {},
      listRecentDeliveriesForWebhook: async () => Array.from({ length: 10 }, () => ({ status: 'dead_letter' })),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => { throw new Error('HTTP 500'); } };
    const notifierStub = { sendOpsAlert: async () => { throw new Error('Slack API down'); } };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: notifierStub },
      async (queue) => {
        await queue.processOneDelivery(makeRow({ attempt_count: 5 }));
      }
    );
  });
});

// ── processDueDeliveries() ──────────────────────────────────────────────────

describe('processDueDeliveries()', () => {
  test('processes every due row returned by claimDueWebhookDeliveries', async () => {
    const processedIds = [];
    const dbStub = noopDb({
      claimDueWebhookDeliveries: async () => [makeRow({ id: 'wd_1' }), makeRow({ id: 'wd_2' })],
      markWebhookDeliveryResult: async (id) => processedIds.push(id),
    });
    const creatorWebhooksStub = { attemptDelivery: async () => ({ status: 200 }) };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processDueDeliveries();
      }
    );

    assert.deepEqual(processedIds, ['wd_1', 'wd_2']);
  });

  test('claims via claimDueWebhookDeliveries (row-locked), not a plain listDueWebhookDeliveries-style read', async () => {
    // Regression guard for the exact bug this fix addresses: a second
    // server instance running the same sweep at the same moment must not
    // be able to grab a row this instance already claimed. We can't spin
    // up two real instances here, but we can assert the scheduler talks
    // to the atomic-claim function and not the old plain-SELECT one.
    let claimCalls = 0;
    let listCalls = 0;
    const dbStub = noopDb({
      claimDueWebhookDeliveries: async () => { claimCalls += 1; return []; },
      listDueWebhookDeliveries: async () => { listCalls += 1; return [makeRow()]; },
    });

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: { attemptDelivery: async () => ({ status: 200 }) }, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processDueDeliveries();
      }
    );

    assert.equal(claimCalls, 1);
    assert.equal(listCalls, 0, 'processDueDeliveries must not fall back to the unlocked read path');
  });

  test('reclaims stuck "processing" rows before claiming new ones each sweep', async () => {
    const callOrder = [];
    const dbStub = noopDb({
      reclaimStuckWebhookDeliveries: async () => { callOrder.push('reclaim'); return 2; },
      claimDueWebhookDeliveries: async () => { callOrder.push('claim'); return []; },
    });

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: { attemptDelivery: async () => {} }, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processDueDeliveries();
      }
    );

    assert.deepEqual(callOrder, ['reclaim', 'claim']);
  });

  test('reclaimStuckDeliveries() swallows a DB error rather than throwing', async () => {
    const dbStub = noopDb({
      reclaimStuckWebhookDeliveries: async () => { throw new Error('DB unavailable'); },
    });

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: { attemptDelivery: async () => {} }, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await assert.doesNotReject(() => queue.reclaimStuckDeliveries());
      }
    );
  });

  test('a claimDueWebhookDeliveries failure is caught — the sweep returns instead of throwing', async () => {
    const dbStub = noopDb({
      claimDueWebhookDeliveries: async () => { throw new Error('DB unavailable'); },
    });

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: { attemptDelivery: async () => {} }, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await assert.doesNotReject(() => queue.processDueDeliveries());
      }
    );
  });

  test('an error processing one row does not stop the rest of the sweep', async () => {
    const processedIds = [];
    let callCount = 0;
    const dbStub = noopDb({
      claimDueWebhookDeliveries: async () => [makeRow({ id: 'wd_bad' }), makeRow({ id: 'wd_ok' })],
      markWebhookDeliveryResult: async (id) => processedIds.push(id),
    });
    const creatorWebhooksStub = {
      attemptDelivery: async () => {
        callCount += 1;
        if (callCount === 1) throw new Error('boom — but not via the normal failure path');
        return { status: 200 };
      },
    };

    // Simulate an entirely unexpected throw (e.g. a bug in db access) for
    // the first row by making markWebhookDeliveryResult itself throw only
    // on the first call — processDueDeliveries wraps each row in its own
    // try/catch, so the second row must still be processed.
    let markCallCount = 0;
    dbStub.markWebhookDeliveryResult = async (id, result) => {
      markCallCount += 1;
      if (markCallCount === 1) throw new Error('unexpected DB error');
      processedIds.push(id);
    };

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: creatorWebhooksStub, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await queue.processDueDeliveries();
      }
    );

    // Second row still got through despite the first row's unexpected error.
    assert.deepEqual(processedIds, ['wd_ok']);
  });

  test('an empty due list is a no-op', async () => {
    const dbStub = noopDb({ claimDueWebhookDeliveries: async () => [] });

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: { attemptDelivery: async () => {} }, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        await assert.doesNotReject(() => queue.processDueDeliveries());
      }
    );
  });
});

// ── scheduler lifecycle ─────────────────────────────────────────────────────

describe('startWebhookDeliveryScheduler() / stopWebhookDeliveryScheduler()', () => {
  test('starting runs an immediate sweep and returns a handle; stopping clears it cleanly', async () => {
    let sweepCount = 0;
    const dbStub = noopDb({
      claimDueWebhookDeliveries: async () => { sweepCount += 1; return []; },
    });

    await withStubbedQueue(
      { [dbPath]: dbStub, [creatorWebhooksPath]: { attemptDelivery: async () => {} }, [notifierPath]: { sendOpsAlert: async () => {} } },
      async (queue) => {
        const handle = queue.startWebhookDeliveryScheduler();
        assert.ok(handle);
        // Let the immediate (non-interval) sweep's promise resolve.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(sweepCount, 1);

        queue.stopWebhookDeliveryScheduler();
        // Calling stop again should not throw even with no active handle.
        assert.doesNotThrow(() => queue.stopWebhookDeliveryScheduler());
      }
    );
  });
});
