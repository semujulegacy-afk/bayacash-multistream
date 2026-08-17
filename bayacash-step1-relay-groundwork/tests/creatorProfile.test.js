// tests/creatorProfile.test.js
//
// Covers PATCH /api/auth/me/profile in routes/auth.js — the public-profile
// self-serve route (displayName/bio/avatarUrl) added by
// schema_creator_profile_migration.sql. Same harness as
// tests/creatorSelfServeAccount.test.js: services/db.js substituted via
// require.cache, real JWTs signed with the test secret so the full
// verifyToken middleware chain is actually exercised.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath        = require.resolve('../services/db');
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

// Same fix as tests/creatorSelfServeAccount.test.js: resolves on the
// actual response (res.json), not on the handler chain's return value —
// middleware/auth.js's verifyToken is synchronous and calls next()
// without awaiting it, so a naive await-the-chain approach can resolve
// before an async final handler actually finishes.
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

describe('PATCH /api/auth/me/profile', () => {
  test('rejects a request with no token', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        body: { displayName: 'Amara' },
      });
      assert.equal(result.statusCode, 401);
    });
  });

  test('rejects an empty body (nothing to update)', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(), body: {},
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a displayName over 40 characters', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { displayName: 'x'.repeat(41) },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a bio over 160 characters', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { bio: 'x'.repeat(161) },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a javascript: avatarUrl (XSS vector on an <img> tag)', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { avatarUrl: 'javascript:alert(1)' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a data: avatarUrl', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { avatarUrl: 'data:text/html,<script>alert(1)</script>' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('rejects a malformed avatarUrl', async () => {
    await withStubbedAuthRoutes({ [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { avatarUrl: 'not a url' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('accepts a valid https avatarUrl alongside displayName and bio', async () => {
    let savedUsername = null;
    let savedUpdate = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        setCreatorProfile: async (username, update) => {
          savedUsername = username;
          savedUpdate = update;
          return { displayName: update.displayName, bio: update.bio, avatarUrl: update.avatarUrl };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: {
          displayName: 'Amara',
          bio: 'Streaming every Friday night 🎮',
          avatarUrl: 'https://pbs.twimg.com/profile_images/amara.jpg',
        },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(savedUsername, 'alice');
      assert.equal(savedUpdate.displayName, 'Amara');
      assert.equal(savedUpdate.bio, 'Streaming every Friday night 🎮');
      assert.equal(savedUpdate.avatarUrl, 'https://pbs.twimg.com/profile_images/amara.jpg');
      assert.equal(result.jsonBody.creator.displayName, 'Amara');
    });
  });

  test('sending an empty string clears a field', async () => {
    let savedUpdate = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        setCreatorProfile: async (username, update) => {
          savedUpdate = update;
          return { displayName: null, bio: null, avatarUrl: null };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { bio: '' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(savedUpdate.bio, null);
      // Only the field actually sent should be part of the update.
      assert.equal('displayName' in savedUpdate, false);
      assert.equal('avatarUrl' in savedUpdate, false);
    });
  });

  test('omitted fields are not included in the update at all', async () => {
    let savedUpdate = null;
    await withStubbedAuthRoutes({
      [dbPath]: {
        setCreatorProfile: async (username, update) => {
          savedUpdate = update;
          return { displayName: update.displayName, bio: null, avatarUrl: null };
        },
      },
    }, async router => {
      await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { displayName: 'Amara' },
      });
      assert.deepEqual(savedUpdate, { displayName: 'Amara' });
    });
  });
});
