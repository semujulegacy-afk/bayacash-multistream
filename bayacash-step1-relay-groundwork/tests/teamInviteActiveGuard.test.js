// tests/teamInviteActiveGuard.test.js
//
// Regression test for a bug found during review: db.createTeamInvite() is
// an upsert keyed on (creator_id, lower(email)) that unconditionally resets
// status back to 'invited' and wipes password_hash on conflict. Without a
// guard in the route, re-inviting an email that already belongs to an
// ACTIVE team member would silently log them out (their token stops
// verifying the moment middleware/teamAuth.js re-checks status against the
// DB) with no warning to the owner. POST /api/team/invite now checks for
// an existing active member first and 409s instead.
//
// Exercised directly against the router the same way
// tests/adminRoleAndReset.test.js drives routes/admin.js: services/db.js is
// substituted via require.cache, no real Postgres.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath = require.resolve('../services/db');
const teamRoutePath = require.resolve('../routes/team');

function withStubbedTeamRoutes(dbOverrides, fn) {
  const saved = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: dbOverrides };
  const savedRoute = require.cache[teamRoutePath];
  delete require.cache[teamRoutePath];

  return Promise.resolve()
    .then(() => fn(require(teamRoutePath)))
    .finally(() => {
      if (saved) require.cache[dbPath] = saved; else delete require.cache[dbPath];
      if (savedRoute) require.cache[teamRoutePath] = savedRoute; else delete require.cache[teamRoutePath];
    });
}

// Walks the middleware chain for one route the same way Express would,
// including verifyToken (part of the route's own stack, unlike adminAuth
// which is mounted separately in routes/admin.js). Resolves on res.json()
// or res.end() being called — NOT on the middleware chain's own await
// chain settling, since verifyToken is synchronous and calls next()
// without awaiting it, so a naive "await handler(...)" chain resolves
// before the async final handler actually finishes.
function invokeRoute(router, method, path, { headers = {}, params = {}, body = {} } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, params, body };

  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const res = {
      status(code) { statusCode = code; return this; },
      json(b) { resolve({ statusCode, body: b }); return this; },
      end() { resolve({ statusCode, body: null }); return this; },
    };

    const handlers = layer.route.stack.map(l => l.handle);
    let i = 0;
    const runNext = (err) => {
      if (err) return reject(err);
      if (i >= handlers.length) return resolve({ statusCode, body: null });
      const handler = handlers[i++];
      Promise.resolve(handler(req, res, runNext)).catch(reject);
    };
    runNext();
  });
}

function creatorToken(username) {
  return jwt.sign({ username, email: `${username}@example.com`, role: 'creator' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

describe('POST /api/team/invite — active-member guard', () => {
  test('re-inviting an email that already belongs to an ACTIVE member is rejected (409), never reaches createTeamInvite', async () => {
    let createTeamInviteCalled = false;
    const stubDb = {
      getTeamMemberByEmail: async (email, creatorUsername) => ({
        id: 'tm_1', email, creatorUsername, status: 'active', role: 'viewer', passwordHash: 'hash',
      }),
      createTeamInvite: async () => { createTeamInviteCalled = true; return {}; },
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/invite', {
        headers: { authorization: `Bearer ${creatorToken('creatorA')}` },
        body: { email: 'active-member@example.com', role: 'viewer' },
      });
      assert.equal(statusCode, 409);
      assert.equal(body.success, false);
      assert.match(body.message, /already an active team member/);
    });

    assert.equal(createTeamInviteCalled, false, 'createTeamInvite must not run for an already-active member');
  });

  test('re-inviting an email with no existing member, or a revoked one, proceeds normally', async () => {
    for (const existing of [null, { id: 'tm_2', status: 'revoked' }, { id: 'tm_3', status: 'invited' }]) {
      let createTeamInviteCalled = false;
      const stubDb = {
        getTeamMemberByEmail: async () => existing,
        createTeamInvite: async (creatorUsername, opts) => {
          createTeamInviteCalled = true;
          return { email: opts.email, role: opts.role, status: 'invited' };
        },
      };

      await withStubbedTeamRoutes(stubDb, async (router) => {
        const { statusCode, body } = await invokeRoute(router, 'post', '/invite', {
          headers: { authorization: `Bearer ${creatorToken('creatorA')}` },
          body: { email: 'someone@example.com', role: 'viewer' },
        });
        assert.equal(statusCode, 201);
        assert.equal(body.success, true);
      });

      assert.equal(createTeamInviteCalled, true, `createTeamInvite should run when existing status is ${existing && existing.status}`);
    }
  });
});
