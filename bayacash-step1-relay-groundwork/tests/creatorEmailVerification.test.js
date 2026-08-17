// tests/creatorEmailVerification.test.js
//
// Covers schema_creator_email_verification_migration.sql:
// POST /api/auth/register (now unverified + emails a code),
// POST /api/auth/login (now gated on emailVerified),
// POST /api/auth/verify-email, and POST /api/auth/resend-verification in
// routes/auth.js — driven directly against the router the same way
// tests/creatorPasswordReset.test.js drives it: services/db.js and
// services/notifier.js substituted via require.cache, no real
// Postgres/SendGrid/network.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const referralsPath = require.resolve('../services/referrals');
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

async function invokeRoute(router, method, path, { body = {}, query = {} } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers: {}, body, query, ip: '127.0.0.1' };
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

// A no-op referrals stub — /register fires this off but none of these
// tests care about it, same reasoning as recordSignupIfReferred's own
// internal error handling.
const referralsStub = { recordSignupIfReferred: async () => {} };

const baseRegisterBody = {
  username: 'alice',
  email:    'alice@example.com',
  password: 'longenoughpw',
  country:  'UG',
  currency: 'UGX',
};

describe('POST /api/auth/register (email verification)', () => {
  test('creates an unverified account, emails a code, does not return a token', async () => {
    let verificationCreatedFor = null;
    let emailedTo = null;
    let emailedUsername = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async () => null,
        findCreatorByEmail: async () => null,
        createCreator: async (c) => ({ id: 'c1', username: c.username, email: c.email }),
        createCreatorEmailVerification: async (creatorId) => { verificationCreatedFor = creatorId; },
      },
      [notifierPath]: {
        sendCreatorEmailVerificationEmail: async (email, username) => {
          emailedTo = email;
          emailedUsername = username;
        },
      },
      [referralsPath]: referralsStub,
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/register', { body: baseRegisterBody });
      assert.equal(result.statusCode, 201);
      assert.equal(result.jsonBody.success, true);
      assert.equal(result.jsonBody.requiresVerification, true);
      assert.equal(result.jsonBody.token, undefined);
      assert.equal(verificationCreatedFor, 'c1');
      assert.equal(emailedTo, 'alice@example.com');
      assert.equal(emailedUsername, 'alice');
    });
  });

  test('email delivery failure still creates the account, points at resend-verification', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: {
        getCreator: async () => null,
        findCreatorByEmail: async () => null,
        createCreator: async (c) => ({ id: 'c1', username: c.username, email: c.email }),
        createCreatorEmailVerification: async () => {},
      },
      [notifierPath]: {
        sendCreatorEmailVerificationEmail: async () => { throw new Error('SendGrid down'); },
      },
      [referralsPath]: referralsStub,
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/register', { body: baseRegisterBody });
      assert.equal(result.statusCode, 201);
      assert.equal(result.jsonBody.success, true);
      assert.match(result.jsonBody.message, /resend-verification/);
    });
  });
});

describe('POST /api/auth/login (email verification gate)', () => {
  test('unverified account with correct password gets 403, not a token', async () => {
    const passwordHash = await bcrypt.hash('correctpassword1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({
          id: 'c1', username: 'alice', email: 'alice@example.com',
          passwordHash, emailVerified: false,
        }),
        getTotpConfig: async () => null,
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'alice@example.com', password: 'correctpassword1' },
      });
      assert.equal(result.statusCode, 403);
      assert.equal(result.jsonBody.success, false);
      assert.equal(result.jsonBody.token, undefined);
      assert.match(result.jsonBody.message, /verify your email/);
    });
  });

  test('a wrong password on an unverified account still gets the generic invalid-credentials message (no enumeration)', async () => {
    const passwordHash = await bcrypt.hash('correctpassword1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({
          id: 'c1', username: 'alice', email: 'alice@example.com',
          passwordHash, emailVerified: false,
        }),
        getTotpConfig: async () => null,
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'alice@example.com', password: 'wrongpassword' },
      });
      assert.equal(result.statusCode, 401);
      assert.doesNotMatch(result.jsonBody.message.toLowerCase(), /verify/);
    });
  });

  test('verified account with correct password logs in normally', async () => {
    const passwordHash = await bcrypt.hash('correctpassword1', 12);
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({
          id: 'c1', username: 'alice', email: 'alice@example.com',
          passwordHash, emailVerified: true, country: 'UG', currency: 'UGX',
          balance: '0.00', payoutHandle: null,
        }),
        getTotpConfig: async () => null,
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/login', {
        body: { email: 'alice@example.com', password: 'correctpassword1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.ok(result.jsonBody.token);
    });
  });
});

describe('POST /api/auth/verify-email', () => {
  test('rejects a malformed code', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: 'abcdef' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('unknown email gets a generic "invalid or expired" message', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: { findCreatorByEmail: async () => null },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'nobody@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
      assert.doesNotMatch(result.jsonBody.message.toLowerCase(), /exist/);
    });
  });

  test('already-verified account is told to log in instead', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: true }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /already verified/);
    });
  });

  test('correct code marks the account verified', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let markedVerifiedFor = null;
    let consumed = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        getActiveCreatorEmailVerification: async () => ({ id: 'v1', creatorId: 'c1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeCreatorEmailVerification: async () => { consumed = true; },
        markCreatorEmailVerified: async (creatorId) => { markedVerifiedFor = creatorId; return { id: creatorId, username: 'alice', emailVerified: true }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: '654321' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(consumed, true);
      assert.equal(markedVerifiedFor, 'c1');
    });
  });

  test('wrong code increments attempts and does not verify', async () => {
    const codeHash = await bcrypt.hash('654321', 10);
    let incremented = false;
    let verifiedHappened = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        getActiveCreatorEmailVerification: async () => ({ id: 'v1', creatorId: 'c1', codeHash, attempts: 0, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        incrementCreatorEmailVerificationAttempts: async () => { incremented = true; },
        markCreatorEmailVerified: async () => { verifiedHappened = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: '000000' },
      });
      assert.equal(result.statusCode, 401);
      assert.equal(incremented, true);
      assert.equal(verifiedHappened, false);
    });
  });

  test('expired code is rejected and consumed', async () => {
    let consumed = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        getActiveCreatorEmailVerification: async () => ({ id: 'v1', creatorId: 'c1', codeHash: 'x', attempts: 0, consumed: false, expiresAt: new Date(Date.now() - 1000) }),
        consumeCreatorEmailVerification: async () => { consumed = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
      assert.equal(consumed, true);
    });
  });

  test('too many attempts is rejected and consumed with 429', async () => {
    let consumed = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        getActiveCreatorEmailVerification: async () => ({ id: 'v1', creatorId: 'c1', codeHash: 'x', attempts: 5, consumed: false, expiresAt: new Date(Date.now() + 60_000) }),
        consumeCreatorEmailVerification: async () => { consumed = true; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 429);
      assert.equal(consumed, true);
    });
  });

  test('no pending verification row gives a clear message', async () => {
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        getActiveCreatorEmailVerification: async () => null,
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/verify-email', {
        body: { email: 'alice@example.com', code: '123456' },
      });
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /resend-verification/);
    });
  });
});

describe('POST /api/auth/resend-verification', () => {
  test('unknown email gets the generic response, no code created', async () => {
    let created = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => null,
        createCreatorEmailVerification: async () => { created = true; },
      },
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/resend-verification', {
        body: { email: 'nobody@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(created, false);
    });
  });

  test('already-verified email gets the generic response, no code created', async () => {
    let created = false;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: true }),
        createCreatorEmailVerification: async () => { created = true; },
      },
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/resend-verification', {
        body: { email: 'alice@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(created, false);
    });
  });

  test('unverified email gets a new code created and emailed', async () => {
    let createdFor = null;
    let emailedTo = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        createCreatorEmailVerification: async (creatorId) => { createdFor = creatorId; },
      },
      [notifierPath]: {
        sendCreatorEmailVerificationEmail: async (email) => { emailedTo = email; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/resend-verification', {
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
        findCreatorByEmail: async () => ({ id: 'c1', username: 'alice', email: 'alice@example.com', emailVerified: false }),
        createCreatorEmailVerification: async () => {},
      },
      [notifierPath]: {
        sendCreatorEmailVerificationEmail: async () => { throw new Error('SendGrid down'); },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/resend-verification', {
        body: { email: 'alice@example.com' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
    });
  });
});
