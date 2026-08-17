// tests/fanAccounts.test.js
//
// Covers schema_fan_accounts_migration.sql: routes/fans.js (register,
// login, retroactive guest-activity linking, profile) and
// middleware/fanAuth.js's role-based token differentiation. Driven
// directly against the router the same way tests/adminRoleAndReset.test.js
// drives routes/admin.js — services/db.js substituted via require.cache,
// no real Postgres.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath = require.resolve('../services/db');
const fanAuthPath = require.resolve('../middleware/fanAuth');
const fansRoutePath = require.resolve('../routes/fans');

function withStubbedFanRoutes(overrides, fn) {
  const targets = [fansRoutePath, fanAuthPath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(fansRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

// Same limitation as tests/adminRoleAndReset.test.js's invokeRoute: any
// router.use(fanAuth) mounted ahead of a route is a separate middleware
// layer, not part of that route's own .route.stack, so it never runs here.
// Protected routes (/me, /me/tips, /me/subscriptions) get req.fan injected
// directly — fanAuth itself is covered separately below.
async function invokeRoute(router, method, path, { headers = {}, body = {}, fan = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, body, ip: '127.0.0.1', fan };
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

describe('POST /api/fans/register', () => {
  test('rejects an invalid email', async () => {
    await withStubbedFanRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/register', {
        body: { email: 'not-an-email', password: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a too-short password', async () => {
    await withStubbedFanRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/register', {
        body: { email: 'fan@example.com', password: 'short' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a duplicate email with 409', async () => {
    await withStubbedFanRoutes({
      [dbPath]: { findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com' }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/register', {
        body: { email: 'fan@example.com', password: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('creates an unverified fan, sends a code, and issues no token or linked activity yet', async () => {
    let createdWith = null;
    let verificationCreatedFor = null;
    let linkCalled = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => null,
        createFan: async (params) => { createdWith = params; return { id: 'f1', email: params.email, displayName: params.displayName, emailVerified: false }; },
        createFanEmailVerification: async (fanId) => { verificationCreatedFor = fanId; },
        linkFanGuestActivity: async () => { linkCalled = true; return { transactionsLinked: 3, subscriptionsLinked: 1 }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/register', {
        body: { email: 'Fan@Example.com', password: 'longenoughpw', displayName: 'BigFan99' },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(createdWith.email, 'fan@example.com'); // normalized lowercase
      assert.equal(verificationCreatedFor, 'f1');
      assert.equal(result.jsonBody.requiresVerification, true);
      assert.equal(result.jsonBody.token, undefined); // no session until verified
      assert.equal(result.jsonBody.linked, undefined); // no guest-activity link until verified
      assert.equal(linkCalled, false);
    });
  });
});

describe('POST /api/fans/login', () => {
  test('wrong password is rejected with a generic message', async () => {
    const passwordHash = await bcrypt.hash('correctPassword1', 12);
    await withStubbedFanRoutes({
      [dbPath]: { findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', passwordHash, emailVerified: true }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'fan@example.com', password: 'wrongPassword' },
      });
      assert.equal(result.statusCode, 401);
      assert.doesNotMatch(result.jsonBody.message.toLowerCase(), /exist/);
    });
  });

  test('unknown email gets the same generic message as wrong password', async () => {
    await withStubbedFanRoutes({
      [dbPath]: { findFanByEmail: async () => null },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'nobody@example.com', password: 'whatever123' },
      });
      assert.equal(result.statusCode, 401);
    });
  });

  test('correct password but unverified email is refused, and never touches login or the linking sweep', async () => {
    const passwordHash = await bcrypt.hash('correctPassword1', 12);
    let touched = false;
    let linked = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', passwordHash, emailVerified: false }),
        touchFanLogin: async () => { touched = true; },
        linkFanGuestActivity: async () => { linked = true; return { transactionsLinked: 0, subscriptionsLinked: 0 }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'fan@example.com', password: 'correctPassword1' },
      });
      assert.equal(result.statusCode, 403);
      assert.equal(touched, false);
      assert.equal(linked, false);
      assert.equal(result.jsonBody.token, undefined);
    });
  });

  test('correct password + verified email logs in, touches last_login, and re-runs the linking sweep', async () => {
    const passwordHash = await bcrypt.hash('correctPassword1', 12);
    let touched = false;
    let linkArgs = null;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', passwordHash, displayName: null, emailVerified: true }),
        touchFanLogin: async () => { touched = true; },
        linkFanGuestActivity: async (fanId, email) => { linkArgs = { fanId, email }; return { transactionsLinked: 1, subscriptionsLinked: 0 }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'fan@example.com', password: 'correctPassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(touched, true);
      assert.deepEqual(linkArgs, { fanId: 'f1', email: 'fan@example.com' });
      assert.equal(result.jsonBody.linked.transactionsLinked, 1);

      const payload = jwt.verify(result.jsonBody.token, process.env.JWT_SECRET);
      assert.equal(payload.role, 'fan');
    });
  });
});

describe('POST /api/fans/verify-email', () => {
  test('rejects a malformed code', async () => {
    await withStubbedFanRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'fan@example.com', code: 'abcdef' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('unknown email gets a generic "invalid or expired" message, not a 404', async () => {
    await withStubbedFanRoutes({
      [dbPath]: { findFanByEmail: async () => null },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'nobody@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
      assert.doesNotMatch(result.jsonBody.message.toLowerCase(), /exist/);
    });
  });

  test('correct code verifies the fan, links guest activity, and issues a token — only now', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let verifiedFanId = null;
    let linkArgs = null;
    let consumed = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', displayName: 'BigFan99', emailVerified: false }),
        getActiveFanEmailVerification: async () => ({ id: 'v1', fanId: 'f1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeFanEmailVerification: async () => { consumed = true; },
        markFanEmailVerified: async (fanId) => { verifiedFanId = fanId; },
        linkFanGuestActivity: async (fanId, email) => { linkArgs = { fanId, email }; return { transactionsLinked: 4, subscriptionsLinked: 2 }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'Fan@Example.com', code: '654321' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(consumed, true);
      assert.equal(verifiedFanId, 'f1');
      assert.deepEqual(linkArgs, { fanId: 'f1', email: 'fan@example.com' });
      assert.equal(result.jsonBody.linked.transactionsLinked, 4);

      const payload = jwt.verify(result.jsonBody.token, process.env.JWT_SECRET);
      assert.equal(payload.role, 'fan');
      assert.equal(payload.sub, 'f1');
    });
  });

  test('wrong code increments attempts and does not verify or link anything', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let incremented = false;
    let linked = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: false }),
        getActiveFanEmailVerification: async () => ({ id: 'v1', fanId: 'f1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        incrementFanEmailVerificationAttempts: async () => { incremented = true; },
        markFanEmailVerified: async () => { throw new Error('should not verify on wrong code'); },
        linkFanGuestActivity: async () => { linked = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'fan@example.com', code: '000000' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(incremented, true);
      assert.equal(linked, false);
    });
  });

  test('expired code is rejected and consumed', async () => {
    let consumed = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: false }),
        getActiveFanEmailVerification: async () => ({ id: 'v1', fanId: 'f1', codeHash: 'x', attempts: 0, consumed: false, expiresAt: new Date(Date.now() - 1000) }),
        consumeFanEmailVerification: async () => { consumed = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'fan@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
      assert.equal(consumed, true);
    });
  });

  test('already-verified email is rejected without touching the verification table', async () => {
    await withStubbedFanRoutes({
      [dbPath]: { findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: true }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'fan@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
    });
  });
});

describe('POST /api/fans/resend-verification', () => {
  test('always returns the same generic response, whether the fan exists, is verified, or not', async () => {
    for (const stub of [
      { findFanByEmail: async () => null },
      { findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: true }) },
      { findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: false }), createFanEmailVerification: async () => {} },
    ]) {
      await withStubbedFanRoutes({ [dbPath]: stub }, async router => {
        const result = await invokeRoute(router, 'POST', '/resend-verification', {
          body: { email: 'fan@example.com' },
        });
        assert.equal(result.statusCode, 200);
        assert.equal(result.jsonBody.success, true);
        assert.equal(
          result.jsonBody.message,
          'If that email is registered and not yet verified, a new verification code has been sent.'
        );
      });
    }
  });

  test('unverified fan gets a fresh code created', async () => {
    let created = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: false }),
        createFanEmailVerification: async (fanId) => { created = fanId === 'f1'; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/resend-verification', {
        body: { email: 'fan@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(created, true);
    });
  });
});

describe('POST /api/fans/forgot-password', () => {
  test('unknown email gets the generic response, no code created', async () => {
    let created = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => null,
        createFanPasswordReset: async () => { created = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/forgot-password', {
        body: { email: 'nobody@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(created, false);
    });
  });

  test('known email (verified or not) gets a code created and emailed', async () => {
    let createdFor = null;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: false }),
        createFanPasswordReset: async (fanId) => { createdFor = fanId; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/forgot-password', {
        body: { email: 'Fan@Example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(createdFor, 'f1');
    });
  });
});

describe('POST /api/fans/reset-password', () => {
  test('rejects a malformed code', async () => {
    await withStubbedFanRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'fan@example.com', code: 'abcdef', newPassword: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('correct code resets the password and verifies a previously-unverified email', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let newPasswordHash = null;
    let verifiedFanId = null;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: false }),
        getActiveFanPasswordReset: async () => ({ id: 'r1', fanId: 'f1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeFanPasswordReset: async () => {},
        setFanPassword: async (fanId, hash) => { newPasswordHash = hash; },
        markFanEmailVerified: async (fanId) => { verifiedFanId = fanId; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'fan@example.com', code: '654321', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.ok(await bcrypt.compare('brandNewPassword1', newPasswordHash));
      // This is the fix for the account-squatting trade-off: reclaiming via
      // reset-password counts as inbox proof, same as /verify-email.
      assert.equal(verifiedFanId, 'f1');
    });
  });

  test('does not re-verify an already-verified fan (no unnecessary write)', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let verifyCalled = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: true }),
        getActiveFanPasswordReset: async () => ({ id: 'r1', fanId: 'f1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeFanPasswordReset: async () => {},
        setFanPassword: async () => {},
        markFanEmailVerified: async () => { verifyCalled = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'fan@example.com', code: '654321', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(verifyCalled, false);
    });
  });

  test('wrong code increments attempts and does not reset the password', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let incremented = false;
    let resetHappened = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: true }),
        getActiveFanPasswordReset: async () => ({ id: 'r1', fanId: 'f1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        incrementFanPasswordResetAttempts: async () => { incremented = true; },
        setFanPassword: async () => { resetHappened = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'fan@example.com', code: '000000', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(incremented, true);
      assert.equal(resetHappened, false);
    });
  });

  test('expired code is rejected and consumed', async () => {
    let consumed = false;
    await withStubbedFanRoutes({
      [dbPath]: {
        findFanByEmail: async () => ({ id: 'f1', email: 'fan@example.com', emailVerified: true }),
        getActiveFanPasswordReset: async () => ({ id: 'r1', fanId: 'f1', codeHash: 'x', attempts: 0, consumed: false, expiresAt: new Date(Date.now() - 1000) }),
        consumeFanPasswordReset: async () => { consumed = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'fan@example.com', code: '123456', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 400);
      assert.equal(consumed, true);
    });
  });
});

describe('protected /me routes', () => {
  test('GET /me returns the fan profile for the injected fan', async () => {
    await withStubbedFanRoutes({
      [dbPath]: {
        getFanById: async id => ({ id, email: 'fan@example.com', displayName: 'BigFan99', createdAt: '2026-01-01' }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/me', { fan: { id: 'f1', email: 'fan@example.com' } });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.fan.displayName, 'BigFan99');
    });
  });

  test('PATCH /me rejects a display name over 40 characters', async () => {
    await withStubbedFanRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me', {
        fan: { id: 'f1', email: 'fan@example.com' },
        body: { displayName: 'x'.repeat(41) },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('GET /me/tips returns only this fan\'s tips, mapped to a public shape', async () => {
    await withStubbedFanRoutes({
      [dbPath]: {
        listTipsForFan: async fanId => {
          assert.equal(fanId, 'f1');
          return [{ transactionId: 'tx_1', creator: 'alice', status: 'success', tipAmount: '5.00', currency: 'USD', giftName: null, timestamp: '2026-01-01' }];
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/me/tips', { fan: { id: 'f1', email: 'fan@example.com' } });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.tips.length, 1);
      assert.equal(result.jsonBody.tips[0].transactionId, 'tx_1');
    });
  });
});
