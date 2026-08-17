// tests/adminRoleAndReset.test.js
//
// Covers two additions from schema_admin_role_and_reset_migration.sql:
//   1. middleware/adminAuth.js's requireSuperadmin gate.
//   2. The admin self-serve password reset flow (POST /api/admin/auth/
//      forgot-password + POST /api/admin/auth/reset-password) in
//      routes/admin.js, exercised directly against the router the same
//      way tests/webhookSplitCredit.test.js drives routes/webhooks.js —
//      services/db.js, services/notifier.js, and services/auditLog.js are
//      substituted via require.cache, no real Postgres/SendGrid/network.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_SECRET_TOKEN = process.env.ADMIN_SECRET_TOKEN || 'test-master-token';

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const auditLogPath  = require.resolve('../services/auditLog');
const adminAuthPath = require.resolve('../middleware/adminAuth');
const adminRoutePath = require.resolve('../routes/admin');

function withStubbedAdminRoutes(overrides, fn) {
  const targets = [adminRoutePath, adminAuthPath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(adminRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

// Finds a route+middleware stack registered on the router for a given
// method/path, then runs it as Express would — walking the middleware
// chain until one doesn't call next(), or the handler responds.
//
// NOTE: router.use(adminAuth) in routes/admin.js is mounted as a separate
// middleware layer, not part of any individual route's own .route.stack,
// so it never runs here — adminAuth itself is already fully covered by
// tests/adminAuth.test.js. Instead, tests that need a verified identity
// pass `adminActor` directly, exactly like adminAuth would have set it.
async function invokeRoute(router, method, path, { headers = {}, params = {}, body = {}, adminActor = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, params, body, ip: '127.0.0.1', adminActor };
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
    if (!calledNext) return; // handler responded; stop the chain
  };
  await runNext();

  return { statusCode, jsonBody };
}

function noopAudit() {
  return { recordAdminAction: async () => {} };
}

describe('requireSuperadmin gating on admin account management', () => {
  test('an admin-role actor is rejected from POST /admins with 403', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {},
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/admins', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
        body: { username: 'bob', password: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 403);
    });
  });

  test('a superadmin-role actor is accepted for POST /admins', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => null, // 'bob' (the new admin) doesn't exist yet
        createAdminUser: async ({ username, role }) => ({ username, role: role || 'admin', active: true }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/admins', {
        adminActor: { username: 'root', method: 'jwt', role: 'superadmin' },
        body: { username: 'bob', password: 'longenoughpw' },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(result.jsonBody.admin.role, 'admin');
    });
  });

  test('the legacy master token (always superadmin) clears the gate on POST /crypto/withdraw', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getPlatformTreasury: async () => [{ coin: 'usdttrc20', balance: '0' }],
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/crypto/withdraw', {
        adminActor: { username: 'master-token', method: 'master_token', role: 'superadmin' },
        body: { coin: 'usdttrc20', walletAddress: 'T123' },
      });
      // Zero balance → 400 further down in the handler, not the 403 from
      // requireSuperadmin — proves the master token cleared the RBAC gate.
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /zero/i);
    });
  });

  test('demoting the last active superadmin to admin is refused with 409', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async username =>
          username === 'lonely' ? { id: 'a2', username: 'lonely', role: 'superadmin', active: true } : null,
        countActiveAdminsByRole: async () => 1,
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/admins/:username/role', {
        adminActor: { username: 'root', method: 'jwt', role: 'superadmin' },
        params: { username: 'lonely' },
        body: { role: 'admin' },
      });
      assert.equal(result.statusCode, 409);
    });
  });
});

describe('admin password reset flow', () => {
  test('forgot-password returns the generic response even for an unknown username', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getAdminUserByUsername: async () => null },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/forgot-password', {
        body: { username: 'nobody' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
    });
  });

  test('forgot-password returns the same generic response for a real admin with no email on file', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ id: 'a1', username: 'alice', active: true, email: null }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/forgot-password', {
        body: { username: 'alice' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
    });
  });

  test('a valid code lets an admin set a new password', async () => {
    const code = '123456';
    const codeHash = await bcrypt.hash(code, 10);
    let storedHash = null;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ id: 'a1', username: 'alice', active: true }),
        getActiveAdminPasswordReset: async () => ({
          id: 'r1', adminId: 'a1', codeHash, attempts: 0, consumed: false,
          expiresAt: new Date(Date.now() + 60_000),
        }),
        consumeAdminPasswordReset: async () => {},
        setAdminUserPassword: async (username, hash) => { storedHash = hash; return { username }; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/reset-password', {
        body: { username: 'alice', code, newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.ok(storedHash, 'setAdminUserPassword should have been called');
      assert.ok(await bcrypt.compare('brandNewPassword1', storedHash));
    });
  });

  test('an expired code is rejected and consumed', async () => {
    let consumed = false;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ id: 'a1', username: 'alice', active: true }),
        getActiveAdminPasswordReset: async () => ({
          id: 'r1', adminId: 'a1', codeHash: 'irrelevant', attempts: 0, consumed: false,
          expiresAt: new Date(Date.now() - 1000), // already expired
        }),
        consumeAdminPasswordReset: async () => { consumed = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/reset-password', {
        body: { username: 'alice', code: '000000', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /expired/i);
      assert.equal(consumed, true);
    });
  });

  test('too many wrong attempts consumes the code and refuses further tries', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ id: 'a1', username: 'alice', active: true }),
        getActiveAdminPasswordReset: async () => ({
          id: 'r1', adminId: 'a1', codeHash: 'irrelevant', attempts: 5, consumed: false,
          expiresAt: new Date(Date.now() + 60_000),
        }),
        consumeAdminPasswordReset: async () => {},
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/reset-password', {
        body: { username: 'alice', code: '000000', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 429);
    });
  });

  test('a wrong code increments attempts and is rejected', async () => {
    const codeHash = await bcrypt.hash('999999', 10);
    let incremented = false;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ id: 'a1', username: 'alice', active: true }),
        getActiveAdminPasswordReset: async () => ({
          id: 'r1', adminId: 'a1', codeHash, attempts: 0, consumed: false,
          expiresAt: new Date(Date.now() + 60_000),
        }),
        incrementAdminPasswordResetAttempts: async () => { incremented = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/reset-password', {
        body: { username: 'alice', code: '111111', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(incremented, true);
    });
  });
});
