// tests/creatorPasswordReset.test.js
//
// Covers the creator half of schema_creator_fan_password_reset_migration.sql:
// POST /api/auth/forgot-password + POST /api/auth/reset-password in
// routes/auth.js, driven directly against the router the same way
// tests/adminRoleAndReset.test.js drives routes/admin.js — services/db.js
// and services/notifier.js substituted via require.cache, no real
// Postgres/SendGrid/network.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath       = require.resolve('../services/db');
const notifierPath = require.resolve('../services/notifier');
const authRoutePath = require.resolve('../routes/auth');

function withStubbedAuthRoutes(overrides, fn) {
  const targets = [authRoutePath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(authRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

async function invokeRoute(router, method, path, { body = {} } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers: {}, body, ip: '127.0.0.1' };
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

describe('POST /api/auth/forgot-password', () => {
  test('unknown email gets the generic response, no code created', async () => {
    let created = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => null,
        createCreatorPasswordReset: async () => { created = true; },
      },
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/forgot-password', {
        body: { email: 'nobody@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(created, false);
    });
  });

  test('known email gets a code created and emailed, same generic response', async () => {
    let createdFor = null;
    let emailedTo = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com' }),
        createCreatorPasswordReset: async (creatorId) => { createdFor = creatorId; },
      },
      [notifierPath]: {
        sendCreatorPasswordResetEmail: async (email) => { emailedTo = email; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/forgot-password', {
        body: { email: 'Alice@Example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(createdFor, 'c1');
      assert.equal(emailedTo, 'alice@example.com');
    });
  });

  test('email delivery failure still returns the generic 200', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com' }),
        createCreatorPasswordReset: async () => {},
      },
      [notifierPath]: {
        sendCreatorPasswordResetEmail: async () => { throw new Error('SendGrid down'); },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/forgot-password', {
        body: { email: 'alice@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
    });
  });
});

describe('POST /api/auth/reset-password', () => {
  test('rejects a malformed code', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'alice@example.com', code: 'abcdef', newPassword: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('unknown email gets a generic "invalid or expired" message', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: { findCreatorByEmail: async () => null },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'nobody@example.com', code: '123456', newPassword: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 400);
      assert.doesNotMatch(result.jsonBody.message.toLowerCase(), /exist/);
    });
  });

  test('correct code resets the password', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let newPasswordHash = null;
    let consumed = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com' }),
        getActiveCreatorPasswordReset: async () => ({ id: 'r1', creatorId: 'c1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeCreatorPasswordReset: async () => { consumed = true; },
        setCreatorPassword: async (username, hash) => { newPasswordHash = hash; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'alice@example.com', code: '654321', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(consumed, true);
      assert.ok(newPasswordHash);
      assert.ok(await bcrypt.compare('brandNewPassword1', newPasswordHash));
    });
  });

  test('wrong code increments attempts and does not reset the password', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let incremented = false;
    let resetHappened = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com' }),
        getActiveCreatorPasswordReset: async () => ({ id: 'r1', creatorId: 'c1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        incrementCreatorPasswordResetAttempts: async () => { incremented = true; },
        setCreatorPassword: async () => { resetHappened = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'alice@example.com', code: '000000', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(incremented, true);
      assert.equal(resetHappened, false);
    });
  });

  test('expired code is rejected and consumed', async () => {
    let consumed = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com' }),
        getActiveCreatorPasswordReset: async () => ({ id: 'r1', creatorId: 'c1', codeHash: 'x', attempts: 0, consumed: false, expiresAt: new Date(Date.now() - 1000) }),
        consumeCreatorPasswordReset: async () => { consumed = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'alice@example.com', code: '123456', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 400);
      assert.equal(consumed, true);
    });
  });

  test('too many attempts is rejected and consumed with 429', async () => {
    let consumed = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com' }),
        getActiveCreatorPasswordReset: async () => ({ id: 'r1', creatorId: 'c1', codeHash: 'x', attempts: 5, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeCreatorPasswordReset: async () => { consumed = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/reset-password', {
        body: { email: 'alice@example.com', code: '123456', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 429);
      assert.equal(consumed, true);
    });
  });
});
