// tests/creatorSelfServeAccount.test.js
//
// Covers the new logged-in creator self-serve routes in routes/auth.js:
//   GET   /api/auth/me
//   POST  /api/auth/change-password
//   PATCH /api/auth/me/email
//
// Driven directly against the router, same harness as
// tests/creatorPasswordReset.test.js — services/db.js and
// services/notifier.js substituted via require.cache, no real
// Postgres/SendGrid/network. Since these routes sit behind
// middleware/auth.js's verifyToken, requests carry a real JWT signed with
// the test JWT_SECRET so the full middleware chain (not just the handler)
// gets exercised.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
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

function creatorToken(username = 'alice') {
  return jwt.sign({ username, email: 'alice@example.com', role: 'creator' }, process.env.JWT_SECRET, { expiresIn: '24h' });
}

async function invokeRoute(router, method, path, { body = {}, token } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body,
    ip: '127.0.0.1',
  };
  let statusCode = 200;
  let jsonBody = null;

  // Resolves on the actual response, not on the handler chain's return
  // value — some middleware in this app (e.g. middleware/auth.js's
  // verifyToken) is synchronous and calls next() without awaiting or
  // returning it, so a downstream async handler can still be mid-flight
  // when a naive `await handler(...)` chain resolves.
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
    Promise.resolve()
      .then(() => handler(req, res, runNext))
      .catch((e) => { resolveDone(); throw e; });
  };
  runNext();
  await done;

  return { statusCode, jsonBody };
}

describe('GET /api/auth/me', () => {
  test('rejects a request with no token', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'GET', '/me', {});
      assert.equal(result.statusCode, 401);
    });
  });

  test('returns the profile without passwordHash or payoutPin', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({
          username, email: 'alice@example.com', country: 'UG', currency: 'UGX',
          region: 'AFRICA_EAST', balance: '12.50', heldBalance: '3.00',
          payoutHandle: '+256700000000', createdAt: new Date('2025-01-01'),
          passwordHash: 'should-never-appear', payoutPin: 'should-never-appear',
        }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/me', { token: creatorToken() });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.creator.username, 'alice');
      assert.equal(result.jsonBody.creator.email, 'alice@example.com');
      assert.equal(result.jsonBody.creator.passwordHash, undefined);
      assert.equal(result.jsonBody.creator.payoutPin, undefined);
    });
  });

  test('unknown creator (deleted after token issued) returns 404', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: { getCreator: async () => null },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/me', { token: creatorToken() });
      assert.equal(result.statusCode, 404);
    });
  });
});

describe('POST /api/auth/change-password', () => {
  test('rejects missing fields', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/change-password', {
        token: creatorToken(),
        body: { currentPassword: 'onlyThisOne' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a too-short new password', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: { getCreator: async (username) => ({ username, passwordHash }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/change-password', {
        token: creatorToken(),
        body: { currentPassword: 'correctHorse1', newPassword: 'short' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('wrong current password is rejected, no update made', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    let updated = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({ username, passwordHash }),
        setCreatorPassword: async () => { updated = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/change-password', {
        token: creatorToken(),
        body: { currentPassword: 'wrongPassword', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(updated, false);
    });
  });

  test('rejects when new password equals current password', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: { getCreator: async (username) => ({ username, passwordHash }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/change-password', {
        token: creatorToken(),
        body: { currentPassword: 'correctHorse1', newPassword: 'correctHorse1' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('correct current password updates to a hash of the new password', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    let newHash = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({ username, passwordHash }),
        setCreatorPassword: async (username, hash) => { newHash = hash; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/change-password', {
        token: creatorToken(),
        body: { currentPassword: 'correctHorse1', newPassword: 'brandNewPassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.ok(newHash);
      assert.ok(await bcrypt.compare('brandNewPassword1', newHash));
    });
  });
});

describe('PATCH /api/auth/me/email', () => {
  test('rejects an invalid email', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: { getCreator: async (username) => ({ username, email: 'alice@example.com', passwordHash }) },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/email', {
        token: creatorToken(),
        body: { newEmail: 'not-an-email', currentPassword: 'correctHorse1' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('wrong current password is rejected', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    let updated = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({ username, email: 'alice@example.com', passwordHash }),
        setCreatorEmail: async () => { updated = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/email', {
        token: creatorToken(),
        body: { newEmail: 'new@example.com', currentPassword: 'wrongPassword' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(updated, false);
    });
  });

  test('rejects when new email matches current email', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: { getCreator: async (username) => ({ username, email: 'alice@example.com', passwordHash }) },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/email', {
        token: creatorToken(),
        body: { newEmail: 'Alice@Example.com', currentPassword: 'correctHorse1' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects an email already registered to another account', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({ username, email: 'alice@example.com', passwordHash }),
        findCreatorByEmail: async () => ({ username: 'bob' }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/email', {
        token: creatorToken(),
        body: { newEmail: 'bob@example.com', currentPassword: 'correctHorse1' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('correct password and free email updates the email', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    let savedEmail = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({ username, email: 'alice@example.com', passwordHash }),
        findCreatorByEmail: async () => null,
        setCreatorEmail: async (username, newEmail) => { savedEmail = newEmail; return { email: newEmail }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/email', {
        token: creatorToken(),
        body: { newEmail: 'NewAddress@Example.com', currentPassword: 'correctHorse1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(savedEmail, 'newaddress@example.com');
    });
  });

  test('DB unique-constraint race is surfaced as 409', async () => {
    const passwordHash = await bcrypt.hash('correctHorse1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async (username) => ({ username, email: 'alice@example.com', passwordHash }),
        findCreatorByEmail: async () => null,
        setCreatorEmail: async () => {
          const err = new Error('duplicate key');
          err.code = '23505';
          err.constraint = 'creators_email_key';
          throw err;
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/email', {
        token: creatorToken(),
        body: { newEmail: 'race@example.com', currentPassword: 'correctHorse1' },
      });
      assert.equal(result.statusCode, 409);
    });
  });
});
