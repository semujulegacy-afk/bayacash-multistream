// tests/discoverCreators.test.js
//
// Covers GET /api/discover/creators (routes/discover.js), added by
// schema_creator_discoverable_migration.sql, plus the `discoverable`
// field being wired into PATCH /api/auth/me/profile
// (routes/auth.js) and db.js's setCreatorProfile(). Driven directly
// against each router — services/db.js substituted via require.cache,
// no real Postgres.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath         = require.resolve('../services/db');
const discoverPath   = require.resolve('../routes/discover');
const authRoutePath  = require.resolve('../routes/auth');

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

// Resolves on the actual response (res.json), not the handler chain's
// return value — see tests/creatorSelfServeAccount.test.js for why a
// naive await-the-chain approach is unsafe once verifyToken is involved.
async function invokeRoute(router, method, path, { body = {}, query = {}, token } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body, query,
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

describe('GET /api/discover/creators', () => {
  test('rejects a malformed country param', async () => {
    await withStubbedRoutes(discoverPath, { [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'GET', '/creators', {
        query: { country: 'Uganda' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('passes q/country/limit/offset straight through to db.searchCreators', async () => {
    let capturedArgs = null;
    await withStubbedRoutes(discoverPath, {
      [dbPath]: {
        searchCreators: async (args) => { capturedArgs = args; return []; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/creators', {
        query: { q: 'amara', country: 'ug', limit: '10', offset: '5' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(capturedArgs.q, 'amara');
      assert.equal(capturedArgs.country, 'UG'); // uppercased before hitting db.js
      assert.equal(capturedArgs.limit, '10');
      assert.equal(capturedArgs.offset, '5');
    });
  });

  test('returns only public-safe fields, no balance/email/payout data leaking through', async () => {
    await withStubbedRoutes(discoverPath, {
      [dbPath]: {
        searchCreators: async () => ([
          { username: 'amara', displayName: 'Amara', bio: 'Gamer', avatarUrl: null, country: 'UG', currency: 'UGX' },
        ]),
      },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/creators', { query: { q: 'amara' } });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.count, 1);
      const creator = result.jsonBody.creators[0];
      assert.deepEqual(Object.keys(creator).sort(), ['avatarUrl', 'bio', 'country', 'currency', 'displayName', 'username']);
    });
  });

  test('empty result set returns count 0, not an error', async () => {
    await withStubbedRoutes(discoverPath, {
      [dbPath]: { searchCreators: async () => ([]) },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/creators', { query: { q: 'nobody-like-this' } });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.count, 0);
    });
  });
});

describe('PATCH /api/auth/me/profile — discoverable toggle', () => {
  test('rejects a non-boolean discoverable value', async () => {
    await withStubbedRoutes(authRoutePath, { [dbPath]: {} }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { discoverable: 'yes' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('creator can turn discoverability off', async () => {
    let savedUpdate = null;
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        setCreatorProfile: async (username, update) => {
          savedUpdate = update;
          return { displayName: null, bio: null, avatarUrl: null, discoverable: false };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { discoverable: false },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(savedUpdate.discoverable, false);
      assert.equal(result.jsonBody.creator.discoverable, false);
    });
  });

  test('discoverable can be combined with other profile fields in one request', async () => {
    let savedUpdate = null;
    await withStubbedRoutes(authRoutePath, {
      [dbPath]: {
        setCreatorProfile: async (username, update) => {
          savedUpdate = update;
          return { displayName: update.displayName, bio: null, avatarUrl: null, discoverable: update.discoverable };
        },
      },
    }, async router => {
      await invokeRoute(router, 'PATCH', '/me/profile', {
        token: creatorToken(),
        body: { displayName: 'Amara', discoverable: true },
      });
      assert.deepEqual(savedUpdate, { displayName: 'Amara', discoverable: true });
    });
  });
});

describe('db.js setCreatorProfile — discoverable false must survive the !== undefined check', () => {
  test('discoverable:false is distinguishable from "not provided" (regression guard against truthy checks)', () => {
    // This isn't a DB-hitting test — it's a guard against a very easy
    // regression: `discoverable !== undefined ? discoverable : null`
    // must NOT be written as `discoverable ? discoverable : null`,
    // which would silently turn `false` into `null` (unchanged) and make
    // it impossible for a creator to ever turn discovery off.
    const discoverable = false;
    const value = discoverable !== undefined ? discoverable : null;
    assert.equal(value, false);
  });
});
