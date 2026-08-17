// tests/adminTwoFactor.test.js
//
// Covers the admin TOTP 2FA addition from schema_admin_2fa_migration.sql:
//   1. The login-time gate in POST /api/admin/auth/login (mirrors the
//      creator gate in routes/auth.js, tested in tests/auth.test.js-style
//      files — this is the admin-side equivalent, previously untested
//      since /auth/login itself had no test file before this).
//   2. POST /api/admin/auth/2fa/setup, /verify, /disable and
//      GET /api/admin/auth/2fa/status, including the requireJwtAdminActor
//      gate that refuses the shared master token (no admin_users row to
//      manage 2FA against).
//
// Same harness as tests/adminRoleAndReset.test.js: services/db.js,
// services/auditLog.js, and services/notifier.js are substituted via
// require.cache, no real Postgres/SendGrid/network. services/twoFactor.js
// is left real (not stubbed) — it's pure logic plus otplib, already
// covered in isolation by tests/twoFactor.test.js, and using the real
// thing here is what lets these tests generate an actually-valid TOTP
// code with `authenticator.generate(secret)`.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { authenticator } = require('otplib');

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

// Same route-stack walker as tests/adminRoleAndReset.test.js. See that
// file's comment: router.use(adminAuth) itself never runs here (it's
// covered separately by tests/adminAuth.test.js) — tests that need a
// verified identity pass `adminActor` directly, exactly like adminAuth
// would have set it.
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

// ── POST /auth/login — 2FA gate ─────────────────────────────────────────────

describe('POST /auth/login — 2FA gate', () => {
  test('logs in normally when 2FA was never set up (no totpCode required)', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true, role: 'admin' }),
        getAdminTotpConfig: async () => null, // never set up
        touchAdminUserLogin: async () => {},
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/login', {
        body: { username: 'alice', password: 'correcthorse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.ok(result.jsonBody.token);
    });
  });

  test('a pending-but-unconfirmed secret never blocks login (enabled stays false)', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true, role: 'admin' }),
        // Setup started (secret present) but never verified — enabled: false.
        getAdminTotpConfig: async () => ({ secret: 'SOMESECRET', enabled: false, backupCodes: [] }),
        touchAdminUserLogin: async () => {},
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/login', {
        body: { username: 'alice', password: 'correcthorse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.ok(result.jsonBody.token);
    });
  });

  test('once enabled, a correct password with no totpCode returns requiresTotp instead of a token', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true, role: 'admin' }),
        getAdminTotpConfig: async () => ({ secret: 'SOMESECRET', enabled: true, backupCodes: [] }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/login', {
        body: { username: 'alice', password: 'correcthorse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, false);
      assert.equal(result.jsonBody.requiresTotp, true);
      assert.equal(result.jsonBody.token, undefined);
    });
  });

  test('a valid TOTP code completes login', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    const secret = authenticator.generateSecret();
    const validCode = authenticator.generate(secret);
    let touched = false;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true, role: 'admin' }),
        getAdminTotpConfig: async () => ({ secret, enabled: true, backupCodes: [] }),
        touchAdminUserLogin: async () => { touched = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/login', {
        body: { username: 'alice', password: 'correcthorse', totpCode: validCode },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.ok(result.jsonBody.token);
      assert.equal(touched, true);
    });
  });

  test('an invalid TOTP code (and no matching backup code) is rejected with 401', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    const secret = authenticator.generateSecret();

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true, role: 'admin' }),
        getAdminTotpConfig: async () => ({ secret, enabled: true, backupCodes: [] }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/login', {
        body: { username: 'alice', password: 'correcthorse', totpCode: '000000' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(result.jsonBody.success, false);
    });
  });

  test('a valid backup code completes login and is consumed exactly once', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    const secret = authenticator.generateSecret();
    const backupCodes = ['aaaa-1111', 'bbbb-2222', 'cccc-3333'];
    const hashed = await Promise.all(backupCodes.map(c => bcrypt.hash(c, 10)));
    let consumedArgs = null;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true, role: 'admin' }),
        getAdminTotpConfig: async () => ({ secret, enabled: true, backupCodes: hashed }),
        consumeAdminBackupCodeAt: async (username, index) => { consumedArgs = { username, index }; },
        touchAdminUserLogin: async () => {},
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/login', {
        // 'bbbb-2222' is index 1 in the plaintext array.
        body: { username: 'alice', password: 'correcthorse', totpCode: 'bbbb-2222' },
      });
      assert.equal(result.statusCode, 200);
      assert.ok(result.jsonBody.token);
      assert.ok(consumedArgs);
      assert.equal(consumedArgs.username, 'alice');
      // Postgres 1-indexed: JS index 1 -> stored/consumed as 2.
      assert.equal(consumedArgs.index, 2);
    });
  });
});

// ── 2FA management routes ───────────────────────────────────────────────────

describe('admin 2FA management routes', () => {
  test('POST /auth/2fa/setup rejects the shared master token', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {},
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/setup', {
        adminActor: { username: 'master-token', method: 'master_token', role: 'superadmin' },
      });
      assert.equal(result.statusCode, 403);
      assert.match(result.jsonBody.message, /per-admin login session/i);
    });
  });

  test('POST /auth/2fa/setup stores a pending secret and returns a QR code for a real JWT session', async () => {
    let stored = null;
    await withStubbedAdminRoutes({
      [dbPath]: {
        setPendingAdminTotpSecret: async (username, secret) => { stored = { username, secret }; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/setup', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.ok(result.jsonBody.secret);
      assert.ok(result.jsonBody.qrCodeDataUrl.startsWith('data:image'));
      assert.equal(stored.username, 'alice');
      assert.equal(stored.secret, result.jsonBody.secret);
    });
  });

  test('POST /auth/2fa/verify with no pending setup returns 400', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getAdminTotpConfig: async () => null },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/verify', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
        body: { totpCode: '123456' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('POST /auth/2fa/verify with a correct code enables 2FA and returns backup codes', async () => {
    const secret = authenticator.generateSecret();
    const validCode = authenticator.generate(secret);
    let enabledWith = null;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminTotpConfig: async () => ({ secret, enabled: false, backupCodes: [] }),
        enableAdminTotp: async (username, hashedBackupCodes) => { enabledWith = { username, hashedBackupCodes }; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/verify', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
        body: { totpCode: validCode },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(result.jsonBody.backupCodes.length, 10);
      assert.equal(enabledWith.username, 'alice');
      assert.equal(enabledWith.hashedBackupCodes.length, 10);
    });
  });

  test('POST /auth/2fa/verify with a wrong code is rejected and does not enable 2FA', async () => {
    const secret = authenticator.generateSecret();
    let enableCalled = false;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminTotpConfig: async () => ({ secret, enabled: false, backupCodes: [] }),
        enableAdminTotp: async () => { enableCalled = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/verify', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
        body: { totpCode: '000000' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(enableCalled, false);
    });
  });

  test('POST /auth/2fa/disable requires the correct password and then clears TOTP state', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    let disabledUsername = null;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true }),
        disableAdminTotp: async (username) => { disabledUsername = username; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/disable', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
        body: { password: 'correcthorse' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(disabledUsername, 'alice');
    });
  });

  test('POST /auth/2fa/disable with the wrong password is rejected and never disables 2FA', async () => {
    const passwordHash = await bcrypt.hash('correcthorse', 10);
    let disableCalled = false;

    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminUserByUsername: async () => ({ username: 'alice', passwordHash, active: true }),
        disableAdminTotp: async () => { disableCalled = true; },
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/auth/2fa/disable', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
        body: { password: 'wrongpassword' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(disableCalled, false);
    });
  });

  test('GET /auth/2fa/status reports enabled + remaining backup codes', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getAdminTotpConfig: async () => ({ secret: 'x', enabled: true, backupCodes: ['a', 'b', 'c'] }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/auth/2fa/status', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.enabled, true);
      assert.equal(result.jsonBody.backupCodesRemaining, 3);
    });
  });

  test('GET /auth/2fa/status reports disabled with zero codes when 2FA was never set up', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getAdminTotpConfig: async () => null },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/auth/2fa/status', {
        adminActor: { username: 'alice', method: 'jwt', role: 'admin' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.enabled, false);
      assert.equal(result.jsonBody.backupCodesRemaining, 0);
    });
  });

  test('GET /auth/2fa/status rejects the shared master token', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {},
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/auth/2fa/status', {
        adminActor: { username: 'master-token', method: 'master_token', role: 'superadmin' },
      });
      assert.equal(result.statusCode, 403);
    });
  });
});
