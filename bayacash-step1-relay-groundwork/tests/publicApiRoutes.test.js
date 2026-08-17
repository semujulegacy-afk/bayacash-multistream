// tests/publicApiRoutes.test.js
//
// Covers GET /api/v1/me, /transactions, /goals, /subscriptions, and
// /disputes (routes/publicApi.js) — the one route file in this project
// that had zero test coverage (every other file under routes/ has at
// least one matching *.test.js; see README's "Project layout" section for
// that convention).
//
// services/db.js, middleware/apiKeyAuth.js, and middleware/apiKeyRateLimit.js
// are substituted via require.cache, same convention as
// tests/adminRefundRoutes.test.js. apiKeyAuth/apiKeyRateLimit are stubbed
// out entirely here rather than exercised — their own logic is covered by
// tests/apiKeyAuth.test.js and tests/apiKeyRateLimit.test.js respectively;
// this file is only about what routes/publicApi.js itself does once
// req.apiKeyCreator is already set.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath              = require.resolve('../services/db');
const apiKeyAuthPath      = require.resolve('../middleware/apiKeyAuth');
const apiKeyRateLimitPath = require.resolve('../middleware/apiKeyRateLimit');
const publicApiRoutePath  = require.resolve('../routes/publicApi');

// A stand-in for the real middleware/apiKeyAuth.js: sets req.apiKeyCreator
// from whatever this test wants (or 401s, to simulate an auth failure),
// without touching services/db.js or bcrypt at all.
function stubAuth(apiKeyCreator) {
  return (req, res, next) => {
    if (!apiKeyCreator) {
      return res.status(401).json({ success: false, message: 'Invalid or revoked API key.' });
    }
    req.apiKeyCreator = apiKeyCreator;
    next();
  };
}

// A stand-in for middleware/apiKeyRateLimit.js that always allows the
// request through — rate-limiting behavior itself is out of scope here.
function stubRateLimit(req, res, next) { next(); }

function withStubbedPublicApiRoutes({ dbStub, apiKeyCreator }, fn) {
  const targets = [publicApiRoutePath, apiKeyAuthPath, apiKeyRateLimitPath];
  const savedTargets = targets.map(p => require.cache[p]);
  const savedDb = require.cache[dbPath];

  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: dbStub };
  require.cache[apiKeyAuthPath] = { id: apiKeyAuthPath, filename: apiKeyAuthPath, loaded: true, exports: stubAuth(apiKeyCreator) };
  require.cache[apiKeyRateLimitPath] = { id: apiKeyRateLimitPath, filename: apiKeyRateLimitPath, loaded: true, exports: stubRateLimit };
  delete require.cache[publicApiRoutePath];

  return Promise.resolve()
    .then(() => fn(require(publicApiRoutePath)))
    .finally(() => {
      if (savedDb) require.cache[dbPath] = savedDb; else delete require.cache[dbPath];
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

// Mirrors tests/adminRefundRoutes.test.js's invokeRoute helper: walks the
// route's own middleware stack (auth stub → rate-limit stub → handler)
// rather than spinning up a real HTTP server.
async function invokeRoute(router, method, path, { query = {} } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { query, headers: {} };
  let statusCode = 200;
  let jsonBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(b) { jsonBody = b; return this; },
  };

  const handlers = layer.route.stack.map(l => l.handle);
  let i = 0;
  const runNext = async () => {
    if (i >= handlers.length) return;
    const handler = handlers[i++];
    let calledNext = false;
    await handler(req, res, async () => { calledNext = true; await runNext(); });
    if (!calledNext) return;
  };
  await runNext();

  return { statusCode, jsonBody };
}

const baseCreator = { id: 'key_1', username: 'alice', balance: '123.45', currency: 'USD', scopes: ['read'], tier: 'free' };

function tx(overrides = {}) {
  return {
    transactionId: 'tx_1', type: 'tip', status: 'success',
    creatorReceives: '9.50', withdrawAmount: null, currency: 'USD',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('GET /api/v1/me', () => {
  test('returns the authenticated key\'s own account summary', async () => {
    await withStubbedPublicApiRoutes({ dbStub: {}, apiKeyCreator: baseCreator }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/me');
      assert.equal(statusCode, 200);
      assert.deepEqual(jsonBody, {
        success: true, username: 'alice', balance: '123.45', currency: 'USD',
      });
    });
  });

  test('never exposes fields beyond username/balance/currency, even if req.apiKeyCreator has more', async () => {
    const creatorWithExtra = { ...baseCreator, scopes: ['read'], tier: 'pro', id: 'key_1' };
    await withStubbedPublicApiRoutes({ dbStub: {}, apiKeyCreator: creatorWithExtra }, async (router) => {
      const { jsonBody } = await invokeRoute(router, 'GET', '/me');
      assert.deepEqual(Object.keys(jsonBody).sort(), ['balance', 'currency', 'success', 'username']);
    });
  });

  test('401s and never reaches the handler when auth fails', async () => {
    await withStubbedPublicApiRoutes({ dbStub: {}, apiKeyCreator: null }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/me');
      assert.equal(statusCode, 401);
      assert.equal(jsonBody.success, false);
    });
  });
});

describe('GET /api/v1/transactions', () => {
  test('returns transactions sorted most-recent-first, mapped to the public shape', async () => {
    const all = [
      tx({ transactionId: 'tx_old', createdAt: '2026-01-01T00:00:00.000Z' }),
      tx({ transactionId: 'tx_new', createdAt: '2026-03-01T00:00:00.000Z' }),
      tx({ transactionId: 'tx_mid', createdAt: '2026-02-01T00:00:00.000Z' }),
    ];
    const dbStub = { listTransactionsForCreator: async (username) => { assert.equal(username, 'alice'); return all; } };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/transactions');
      assert.equal(statusCode, 200);
      assert.deepEqual(
        jsonBody.transactions.map(t => t.transactionId),
        ['tx_new', 'tx_mid', 'tx_old']
      );
    });
  });

  test('defaults to a limit of 20 when no ?limit is given', async () => {
    const all = Array.from({ length: 30 }, (_, i) => tx({
      transactionId: `tx_${i}`,
      createdAt: new Date(2026, 0, i + 1).toISOString(),
    }));
    const dbStub = { listTransactionsForCreator: async () => all };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { jsonBody } = await invokeRoute(router, 'GET', '/transactions');
      assert.equal(jsonBody.transactions.length, 20);
    });
  });

  test('?limit is clamped to a maximum of 100', async () => {
    const all = Array.from({ length: 150 }, (_, i) => tx({ transactionId: `tx_${i}`, createdAt: new Date(2026, 0, i + 1).toISOString() }));
    const dbStub = { listTransactionsForCreator: async () => all };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { jsonBody } = await invokeRoute(router, 'GET', '/transactions', { query: { limit: '9999' } });
      assert.equal(jsonBody.transactions.length, 100);
    });
  });

  test('?limit is clamped to a minimum of 1, even for zero/negative/non-numeric input', async () => {
    const all = [tx()];
    const dbStub = { listTransactionsForCreator: async () => all };

    for (const badLimit of ['0', '-5', 'not-a-number']) {
      await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
        const { jsonBody } = await invokeRoute(router, 'GET', '/transactions', { query: { limit: badLimit } });
        assert.equal(jsonBody.transactions.length, 1); // clamped to 1, not 0 — and there's only 1 to return anyway
      });
    }
  });

  test('amount prefers creatorReceives, falling back to withdrawAmount (e.g. for payout-type rows)', async () => {
    const all = [
      tx({ transactionId: 'tx_tip', creatorReceives: '9.50', withdrawAmount: null }),
      tx({ transactionId: 'tx_payout', type: 'payout', creatorReceives: null, withdrawAmount: '50.00' }),
    ];
    const dbStub = { listTransactionsForCreator: async () => all };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { jsonBody } = await invokeRoute(router, 'GET', '/transactions');
      const byId = Object.fromEntries(jsonBody.transactions.map(t => [t.transactionId, t.amount]));
      assert.equal(byId.tx_tip, '9.50');
      assert.equal(byId.tx_payout, '50.00');
    });
  });

  test('only ever queries the authenticated key\'s own username — never a caller-supplied one', async () => {
    let queriedUsername = null;
    const dbStub = { listTransactionsForCreator: async (username) => { queriedUsername = username; return []; } };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: { ...baseCreator, username: 'alice' } }, async (router) => {
      // Even if a query param tried to impersonate another creator, the
      // route never reads req.query.username — only req.apiKeyCreator.
      await invokeRoute(router, 'GET', '/transactions', { query: { username: 'someone-else' } });
    });

    assert.equal(queriedUsername, 'alice');
  });

  test('401s and never reaches the DB when auth fails', async () => {
    let dbCalled = false;
    const dbStub = { listTransactionsForCreator: async () => { dbCalled = true; return []; } };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: null }, async (router) => {
      const { statusCode } = await invokeRoute(router, 'GET', '/transactions');
      assert.equal(statusCode, 401);
    });
    assert.equal(dbCalled, false);
  });
});

function goal(overrides = {}) {
  return {
    goalId: 'goal_1', label: 'New mic fund', targetAmount: '500.00', currentAmount: '120.00',
    currency: 'USD', status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
    completedAt: null, updatedAt: '2026-01-05T00:00:00.000Z',
    ...overrides,
  };
}

describe('GET /api/v1/goals', () => {
  test('returns exactly what db.listGoalsForCreator() returns, for the key\'s own username only', async () => {
    const goals = [goal(), goal({ goalId: 'goal_2', status: 'completed', completedAt: '2026-01-10T00:00:00.000Z' })];
    let queriedUsername = null;
    const dbStub = { listGoalsForCreator: async (username) => { queriedUsername = username; return goals; } };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/goals');
      assert.equal(statusCode, 200);
      assert.deepEqual(jsonBody, { success: true, goals });
    });
    assert.equal(queriedUsername, 'alice');
  });

  test('401s and never reaches the DB when auth fails', async () => {
    let dbCalled = false;
    const dbStub = { listGoalsForCreator: async () => { dbCalled = true; return []; } };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: null }, async (router) => {
      const { statusCode } = await invokeRoute(router, 'GET', '/goals');
      assert.equal(statusCode, 401);
    });
    assert.equal(dbCalled, false);
  });
});

function subscription(overrides = {}) {
  return {
    subscriptionId: 'sub_1', fanEmail: 'fan@example.com', fanName: 'Fan One',
    status: 'active', currency: 'USD', creatorReceives: '9.00',
    currentPeriodEnd: '2026-04-01T00:00:00.000Z', cancelAtPeriodEnd: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    // internal fields that should NEVER appear in the public API response:
    providerCustomerId: 'cus_secret123', providerSubscriptionId: 'sub_secret456', checkoutSessionId: 'cs_secret789',
    ...overrides,
  };
}

describe('GET /api/v1/subscriptions', () => {
  test('returns count, MRR (active subs only), and curated subscriber fields', async () => {
    const subs = [
      subscription({ subscriptionId: 'sub_active_1', status: 'active', creatorReceives: '9.00' }),
      subscription({ subscriptionId: 'sub_active_2', status: 'active', creatorReceives: '15.50' }),
      subscription({ subscriptionId: 'sub_past_due', status: 'past_due', creatorReceives: '9.00' }),
    ];
    const dbStub = { listActiveSubscriptionsForCreator: async () => subs };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/subscriptions');
      assert.equal(statusCode, 200);
      assert.equal(jsonBody.count, 3);
      // 9.00 + 15.50 — past_due is excluded from MRR, same as routes/subscriptions.js
      assert.equal(jsonBody.monthlyRecurringRevenue, '24.50');
      assert.equal(jsonBody.subscribers.length, 3);
    });
  });

  test('never leaks provider-internal IDs (Stripe customer/subscription/checkout-session)', async () => {
    const dbStub = { listActiveSubscriptionsForCreator: async () => [subscription()] };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { jsonBody } = await invokeRoute(router, 'GET', '/subscriptions');
      const fields = Object.keys(jsonBody.subscribers[0]);
      assert.deepEqual(fields.sort(), [
        'cancelAtPeriodEnd', 'createdAt', 'creatorReceives', 'currency',
        'currentPeriodEnd', 'fanEmail', 'fanName', 'status', 'subscriptionId',
      ]);
    });
  });

  test('queries only the authenticated key\'s own username', async () => {
    let queriedUsername = null;
    const dbStub = { listActiveSubscriptionsForCreator: async (username) => { queriedUsername = username; return []; } };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      await invokeRoute(router, 'GET', '/subscriptions');
    });
    assert.equal(queriedUsername, 'alice');
  });

  test('401s and never reaches the DB when auth fails', async () => {
    let dbCalled = false;
    const dbStub = { listActiveSubscriptionsForCreator: async () => { dbCalled = true; return []; } };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: null }, async (router) => {
      const { statusCode } = await invokeRoute(router, 'GET', '/subscriptions');
      assert.equal(statusCode, 401);
    });
    assert.equal(dbCalled, false);
  });
});

function dispute(overrides = {}) {
  return {
    id: 'dispute_1', transactionId: 'tx_1', provider: 'stripe', reason: 'fraudulent',
    amountAtRisk: '50.00', currency: 'USD', status: 'needs_response',
    openedAt: '2026-01-01T00:00:00.000Z', resolvedAt: null,
    ...overrides,
  };
}

describe('GET /api/v1/disputes', () => {
  test('returns exactly what db.listDisputesForCreator() returns when no ?status filter is given', async () => {
    const disputes = [dispute(), dispute({ id: 'dispute_2', status: 'won', resolvedAt: '2026-01-05T00:00:00.000Z' })];
    const dbStub = { listDisputesForCreator: async () => disputes };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/disputes');
      assert.equal(statusCode, 200);
      assert.deepEqual(jsonBody, { success: true, disputes });
    });
  });

  test('?status filters in-memory to only matching disputes', async () => {
    const disputes = [
      dispute({ id: 'd1', status: 'needs_response' }),
      dispute({ id: 'd2', status: 'won' }),
      dispute({ id: 'd3', status: 'needs_response' }),
    ];
    const dbStub = { listDisputesForCreator: async () => disputes };

    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { jsonBody } = await invokeRoute(router, 'GET', '/disputes', { query: { status: 'needs_response' } });
      assert.deepEqual(jsonBody.disputes.map(d => d.id), ['d1', 'd3']);
    });
  });

  test('an unrecognized ?status simply returns zero results, not an error', async () => {
    const dbStub = { listDisputesForCreator: async () => [dispute()] };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      const { statusCode, jsonBody } = await invokeRoute(router, 'GET', '/disputes', { query: { status: 'not-a-real-status' } });
      assert.equal(statusCode, 200);
      assert.deepEqual(jsonBody.disputes, []);
    });
  });

  test('queries only the authenticated key\'s own username', async () => {
    let queriedUsername = null;
    const dbStub = { listDisputesForCreator: async (username) => { queriedUsername = username; return []; } };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: baseCreator }, async (router) => {
      await invokeRoute(router, 'GET', '/disputes');
    });
    assert.equal(queriedUsername, 'alice');
  });

  test('401s and never reaches the DB when auth fails', async () => {
    let dbCalled = false;
    const dbStub = { listDisputesForCreator: async () => { dbCalled = true; return []; } };
    await withStubbedPublicApiRoutes({ dbStub, apiKeyCreator: null }, async (router) => {
      const { statusCode } = await invokeRoute(router, 'GET', '/disputes');
      assert.equal(statusCode, 401);
    });
    assert.equal(dbCalled, false);
  });
});
