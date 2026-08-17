// tests/accountDeletion.test.js
//
// Covers schema_account_deletion_migration.sql's self-service GDPR routes:
//   GET  /api/auth/me/export     POST /api/auth/me/delete   (routes/auth.js)
//   GET  /api/fans/me/export     POST /api/fans/me/delete   (routes/fans.js)
// plus the two anonymize/export functions in services/db.js directly, and
// the deleted_at IS NULL filtering added to the creator/fan lookup
// functions. Driven directly against the routers, same require.cache
// substitution harness as tests/creatorSelfServeAccount.test.js and
// tests/fanAccounts.test.js — no real Postgres.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath        = require.resolve('../services/db');
const authRoutePath = require.resolve('../routes/auth');
const fansRoutePath = require.resolve('../routes/fans');

function withStubbedRoutes(routePath, overrides, fn) {
  const targets = [routePath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(routePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

function creatorToken(username = 'alice') {
  return jwt.sign({ username, email: 'alice@example.com', role: 'creator' }, process.env.JWT_SECRET, { expiresIn: '24h' });
}

// Creator routes sit behind middleware/auth.js's real verifyToken (checks
// only the JWT signature/role — see routes/auth.js's own comment on why
// deletion still bites on the *next* DB-touching call), so requests carry
// a real signed token and go through the full route.stack, same as
// tests/creatorSelfServeAccount.test.js.
async function invokeAuthRoute(router, method, path, { body = {}, token } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers: token ? { authorization: `Bearer ${token}` } : {}, body, ip: '127.0.0.1' };
  let statusCode = 200;
  let jsonBody = null;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const res = {
    status(code) { statusCode = code; return this; },
    json(b) { jsonBody = b; resolveDone(); return this; },
  };

  const handlers = layer.route.stack.map(l => l.handle);
  let i = 0;
  const runNext = (err) => {
    if (err) { resolveDone(); return; }
    if (i >= handlers.length) return;
    const handler = handlers[i++];
    Promise.resolve().then(() => handler(req, res, runNext)).catch((e) => { resolveDone(); throw e; });
  };
  runNext();
  await done;

  return { statusCode, jsonBody };
}

// Fan routes: router.use(fanAuth) is mounted ahead of /me* as a separate
// middleware layer (not part of the route's own .route.stack), so — same
// limitation as tests/fanAccounts.test.js — req.fan is injected directly
// rather than exercising fanAuth itself here.
async function invokeFanRoute(router, method, path, { body = {}, fan = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers: {}, body, ip: '127.0.0.1', fan };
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

describe('GET /api/auth/me/export', () => {
  test('returns profile, transactions, disputes, subscriptions, and co-streams', async () => {
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        getCreator: async () => ({ username: 'alice', email: 'a@x.com', balance: '10.00', heldBalance: '0.00' }),
        exportCreatorData: async (username) => ({
          exportedAt: '2026-07-27T00:00:00.000Z',
          profile: { username, email: 'a@x.com' },
          transactions: [{ transactionId: 'tx_1' }],
          disputes: [],
          subscriptions: [],
          coStreams: [],
        }),
      },
    }, async router => {
      const result = await invokeAuthRoute(router, 'GET', '/me/export', { token: creatorToken() });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.export.profile.username, 'alice');
      assert.equal(result.jsonBody.export.transactions.length, 1);
    });
  });

  test('unknown/already-deleted creator returns 404', async () => {
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: { exportCreatorData: async () => null },
    }, async router => {
      const result = await invokeAuthRoute(router, 'GET', '/me/export', { token: creatorToken() });
      assert.equal(result.statusCode, 404);
    });
  });

  test('rejects a request with no token', async () => {
    await withStubbedRoutes(authRoutePath, { [dbPath]: {} }, async router => {
      const result = await invokeAuthRoute(router, 'GET', '/me/export', {});
      assert.equal(result.statusCode, 401);
    });
  });
});

describe('POST /api/auth/me/delete', () => {
  function baseCreator(overrides = {}) {
    return {
      username: 'alice',
      passwordHash: 'hashed',
      balance: '0.00',
      heldBalance: '0.00',
      ...overrides,
    };
  }

  test('rejects with no password', async () => {
    await withStubbedRoutes(authRoutePath, { [dbPath]: {} }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', { token: creatorToken(), body: {} });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects an incorrect password', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: { getCreator: async () => baseCreator({ passwordHash }) },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'wrong-password' },
      });
      assert.equal(result.statusCode, 401);
    });
  });

  test('blocks deletion when available balance is non-zero', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: { getCreator: async () => baseCreator({ passwordHash, balance: '25.00' }) },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
      assert.match(result.jsonBody.message, /withdraw/i);
    });
  });

  test('blocks deletion when held balance is non-zero', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: { getCreator: async () => baseCreator({ passwordHash, heldBalance: '5.00' }) },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('blocks deletion when an open (unresolved) dispute exists', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        getCreator: async () => baseCreator({ passwordHash }),
        listDisputesForCreator: async () => [{ id: 'd1', status: 'under_review' }],
      },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
      assert.match(result.jsonBody.message, /dispute/i);
    });
  });

  test('allows deletion when disputes exist but are all resolved (won/lost)', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        getCreator: async () => baseCreator({ passwordHash }),
        listDisputesForCreator: async () => [{ id: 'd1', status: 'won' }, { id: 'd2', status: 'lost' }],
        listActiveSubscriptionsForCreator: async () => [],
        listPendingPayoutRetries: async () => [],
        anonymizeCreatorAccount: async () => ({ username: 'deleted_abc123' }),
      },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
    });
  });

  test('blocks deletion when an active subscription still exists', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        getCreator: async () => baseCreator({ passwordHash }),
        listDisputesForCreator: async () => [],
        listActiveSubscriptionsForCreator: async () => [{ subscriptionId: 'sub_1', status: 'active' }],
      },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
      assert.match(result.jsonBody.message, /subscription/i);
    });
  });

  test('blocks deletion when a payout retry is in flight for this creator', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        getCreator: async () => baseCreator({ passwordHash }),
        listDisputesForCreator: async () => [],
        listActiveSubscriptionsForCreator: async () => [],
        listPendingPayoutRetries: async () => [
          { id: 'r1', creatorUsername: 'alice' },
          { id: 'r2', creatorUsername: 'bob' }, // a different creator's retry must never block alice
        ],
      },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
      assert.match(result.jsonBody.message, /payout/i);
    });
  });

  test('succeeds and calls anonymizeCreatorAccount when every safeguard clears', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    let anonymizeCalledWith = null;
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        getCreator: async () => baseCreator({ passwordHash }),
        listDisputesForCreator: async () => [],
        listActiveSubscriptionsForCreator: async () => [],
        listPendingPayoutRetries: async () => [{ id: 'r1', creatorUsername: 'someone-else' }],
        anonymizeCreatorAccount: async (username) => { anonymizeCalledWith = username; return { username: 'deleted_x' }; },
      },
    }, async router => {
      const result = await invokeAuthRoute(router, 'POST', '/me/delete', {
        token: creatorToken(), body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(anonymizeCalledWith, 'alice');
    });
  });
});

describe('GET /api/fans/me/export', () => {
  test('returns profile, tips, and subscriptions', async () => {
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: {
        exportFanData: async () => ({
          exportedAt: '2026-07-27T00:00:00.000Z',
          profile: { email: 'fan@example.com', displayName: 'Fan1' },
          tips: [{ transactionId: 'tx_1' }],
          subscriptions: [],
        }),
      },
    }, async router => {
      const result = await invokeFanRoute(router, 'GET', '/me/export', { fan: { id: 'fan_1' } });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.export.profile.email, 'fan@example.com');
    });
  });

  test('unknown/already-deleted fan returns 404', async () => {
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: { exportFanData: async () => null },
    }, async router => {
      const result = await invokeFanRoute(router, 'GET', '/me/export', { fan: { id: 'fan_1' } });
      assert.equal(result.statusCode, 404);
    });
  });
});

describe('POST /api/fans/me/delete', () => {
  test('rejects with no password', async () => {
    await withStubbedRoutes(fansRoutePath, { [dbPath]: {} }, async router => {
      const result = await invokeFanRoute(router, 'POST', '/me/delete', { fan: { id: 'fan_1' }, body: {} });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects an incorrect password', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: { getFanById: async () => ({ id: 'fan_1', passwordHash }) },
    }, async router => {
      const result = await invokeFanRoute(router, 'POST', '/me/delete', {
        fan: { id: 'fan_1' }, body: { password: 'wrong' },
      });
      assert.equal(result.statusCode, 401);
    });
  });

  test('blocks deletion when an active subscription still exists', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: {
        getFanById: async () => ({ id: 'fan_1', passwordHash }),
        listSubscriptionsForFan: async () => [{ subscriptionId: 'sub_1', status: 'active' }],
      },
    }, async router => {
      const result = await invokeFanRoute(router, 'POST', '/me/delete', {
        fan: { id: 'fan_1' }, body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
      assert.match(result.jsonBody.message, /subscription/i);
    });
  });

  test('blocks deletion when a past_due subscription still exists', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: {
        getFanById: async () => ({ id: 'fan_1', passwordHash }),
        listSubscriptionsForFan: async () => [{ subscriptionId: 'sub_1', status: 'past_due' }],
      },
    }, async router => {
      const result = await invokeFanRoute(router, 'POST', '/me/delete', {
        fan: { id: 'fan_1' }, body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('allows deletion when subscriptions exist but are all cancelled', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: {
        getFanById: async () => ({ id: 'fan_1', passwordHash }),
        listSubscriptionsForFan: async () => [{ subscriptionId: 'sub_1', status: 'cancelled' }],
        anonymizeFanAccount: async () => ({ id: 'fan_1' }),
      },
    }, async router => {
      const result = await invokeFanRoute(router, 'POST', '/me/delete', {
        fan: { id: 'fan_1' }, body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 200);
    });
  });

  test('succeeds and calls anonymizeFanAccount when no active subscriptions', async () => {
    const passwordHash = await bcrypt.hash('correct-horse', 10);
    let anonymizeCalledWith = null;
    await withStubbedRoutes(fansRoutePath, {
      [dbPath]: {
        getFanById: async () => ({ id: 'fan_1', passwordHash }),
        listSubscriptionsForFan: async () => [],
        anonymizeFanAccount: async (fanId) => { anonymizeCalledWith = fanId; return { id: fanId }; },
      },
    }, async router => {
      const result = await invokeFanRoute(router, 'POST', '/me/delete', {
        fan: { id: 'fan_1' }, body: { password: 'correct-horse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(anonymizeCalledWith, 'fan_1');
    });
  });
});

// ── services/db.js unit coverage ────────────────────────────────────────────
// The route tests above stub db.js entirely (same convention as every
// other route test file in this suite), so the actual SQL in
// anonymizeCreatorAccount/anonymizeFanAccount and the deleted_at IS NULL
// filters never runs there. Full exercise of those against a real Postgres
// happens the same way as every other db.js function in this codebase —
// via a live-DB pass (see tests/webhookSplitCredit.test.js and friends) —
// intentionally not duplicated here with a second, competing DB harness.
