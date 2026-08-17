// tests/teamAcceptInviteAndLogin.test.js
//
// Route-level tests for the TEAM-MEMBER-SIDE half of routes/team.js —
// POST /api/team/accept-invite and POST /api/team/login. Added alongside
// public/team.html, the first UI ever built against these two endpoints
// (the invite link previously pointed at dashboard.html, which never read
// the team_invite/creator query params — this suite exists so that gap,
// and the accept -> login handoff team.html relies on, stay covered).
//
// services/db.js is substituted via require.cache, same convention as
// tests/teamInviteActiveGuard.test.js. services/teamMembers.js (password/
// token hashing) is used for real — it's pure bcrypt/crypto, no I/O, so
// stubbing it would make the "accept, then log in with that same
// password" flow untested where it actually matters.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath = require.resolve('../services/db');
const teamRoutePath = require.resolve('../routes/team');
const teamMembers = require('../services/teamMembers');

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

// Same harness as tests/teamInviteActiveGuard.test.js — walks the route's
// own middleware stack (these two endpoints have no separate teamAuth,
// they're the routes that issue the token in the first place).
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

describe('POST /api/team/accept-invite', () => {
  test('a valid, unexpired invite with the correct token sets the password and returns 200', async () => {
    const rawToken = 'a-fresh-invite-token';
    const tokenHash = await teamMembers.hashInviteToken(rawToken);
    let acceptedWith = null;

    const stubDb = {
      getTeamMemberByInviteLookup: async (email, creatorUsername) => {
        assert.equal(email, 'newbie@example.com');
        assert.equal(creatorUsername, 'creatorA');
        return {
          id: 'tm_1',
          invite_token_hash: tokenHash,
          invite_expires_at: new Date(Date.now() + 60_000).toISOString(), // not expired
        };
      },
      acceptTeamInvite: async (id, passwordHash) => {
        acceptedWith = { id, passwordHash };
      },
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'newbie@example.com', creatorUsername: 'creatorA', token: rawToken, password: 'correct-horse-battery' },
      });
      assert.equal(statusCode, 200, JSON.stringify(body));
      assert.equal(body.success, true);
    });

    assert.ok(acceptedWith, 'acceptTeamInvite should have been called');
    assert.equal(acceptedWith.id, 'tm_1');
    // The password must actually have been hashed, not stored/forwarded in the clear.
    assert.notEqual(acceptedWith.passwordHash, 'correct-horse-battery');
  });

  test('404s when there is no pending invite for that email/creator pair', async () => {
    const stubDb = { getTeamMemberByInviteLookup: async () => null };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'ghost@example.com', creatorUsername: 'creatorA', token: 'whatever', password: 'longenoughpw' },
      });
      assert.equal(statusCode, 404);
      assert.equal(body.success, false);
    });
  });

  test('410s when the invite has expired', async () => {
    const rawToken = 'expired-token';
    const tokenHash = await teamMembers.hashInviteToken(rawToken);
    const stubDb = {
      getTeamMemberByInviteLookup: async () => ({
        id: 'tm_2',
        invite_token_hash: tokenHash,
        invite_expires_at: new Date(Date.now() - 60_000).toISOString(), // already expired
      }),
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'late@example.com', creatorUsername: 'creatorA', token: rawToken, password: 'longenoughpw' },
      });
      assert.equal(statusCode, 410);
      assert.match(body.message, /expired/i);
    });
  });

  test('401s on a wrong/tampered invite token, even with a real pending invite', async () => {
    const correctHash = await teamMembers.hashInviteToken('the-real-token');
    const stubDb = {
      getTeamMemberByInviteLookup: async () => ({
        id: 'tm_3',
        invite_token_hash: correctHash,
        invite_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'x@example.com', creatorUsername: 'creatorA', token: 'a-guessed-token', password: 'longenoughpw' },
      });
      assert.equal(statusCode, 401);
      assert.match(body.message, /invalid/i);
    });
  });

  test('400s on a password under 8 characters, before ever touching the DB', async () => {
    let dbTouched = false;
    const stubDb = {
      getTeamMemberByInviteLookup: async () => { dbTouched = true; return null; },
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'x@example.com', creatorUsername: 'creatorA', token: 'tok', password: 'short' },
      });
      assert.equal(statusCode, 400);
      assert.match(body.message, /8 characters/);
    });

    assert.equal(dbTouched, false);
  });

  test('400s when any required field is missing', async () => {
    const stubDb = {};
    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode } = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'x@example.com', creatorUsername: 'creatorA', password: 'longenoughpw' }, // no token
      });
      assert.equal(statusCode, 400);
    });
  });
});

describe('POST /api/team/login', () => {
  test('correct email/creatorUsername/password issues a team-member JWT and touches lastLogin', async () => {
    const passwordHash = await teamMembers.hashPassword('the-real-password');
    let touchedId = null;

    const stubDb = {
      getTeamMemberByEmail: async (email, creatorUsername) => {
        assert.equal(email, 'member@example.com');
        assert.equal(creatorUsername, 'creatorA');
        return { id: 'tm_9', email, creatorUsername, role: 'manager', status: 'active', passwordHash };
      },
      touchTeamMemberLastLogin: async (id) => { touchedId = id; },
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/login', {
        body: { email: 'member@example.com', creatorUsername: 'creatorA', password: 'the-real-password' },
      });
      assert.equal(statusCode, 200, JSON.stringify(body));
      assert.equal(body.success, true);
      assert.equal(body.role, 'manager');
      assert.equal(body.creatorUsername, 'creatorA');
      assert.ok(body.token, 'a JWT should be returned');

      const decoded = jwt.verify(body.token, process.env.JWT_SECRET);
      assert.equal(decoded.role, 'team_member');
      assert.equal(decoded.memberRole, 'manager');
      assert.equal(decoded.creatorUsername, 'creatorA');
    });

    assert.equal(touchedId, 'tm_9');
  });

  test('wrong password returns a generic 401, never revealing which part was wrong', async () => {
    const passwordHash = await teamMembers.hashPassword('the-real-password');
    const stubDb = {
      getTeamMemberByEmail: async () => ({ id: 'tm_9', role: 'viewer', status: 'active', passwordHash }),
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/login', {
        body: { email: 'member@example.com', creatorUsername: 'creatorA', password: 'wrong-guess' },
      });
      assert.equal(statusCode, 401);
      assert.match(body.message, /invalid credentials/i);
    });
  });

  test('a revoked (non-active) member cannot log in even with the right password', async () => {
    const passwordHash = await teamMembers.hashPassword('the-real-password');
    const stubDb = {
      getTeamMemberByEmail: async () => ({ id: 'tm_9', role: 'viewer', status: 'revoked', passwordHash }),
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/login', {
        body: { email: 'member@example.com', creatorUsername: 'creatorA', password: 'the-real-password' },
      });
      assert.equal(statusCode, 401);
      assert.equal(body.success, false);
    });
  });

  test('an unknown email/creator pair returns the same generic 401 as a wrong password', async () => {
    const stubDb = { getTeamMemberByEmail: async () => null };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const { statusCode, body } = await invokeRoute(router, 'post', '/login', {
        body: { email: 'nobody@example.com', creatorUsername: 'creatorA', password: 'whatever' },
      });
      assert.equal(statusCode, 401);
      assert.match(body.message, /invalid credentials/i);
    });
  });
});

describe('accept-invite -> login handoff (what public/team.html actually does)', () => {
  test('the password set during accept-invite is exactly the one login later verifies against', async () => {
    // This is the assumption public/team.html's accept-invite form makes:
    // it calls accept-invite, then immediately calls /login with the same
    // (email, creatorUsername, password) — no second form. Prove that
    // round-trip actually works against the real hashing functions rather
    // than just each endpoint in isolation.
    const rawToken = 'invite-token-abc';
    const tokenHash = await teamMembers.hashInviteToken(rawToken);
    let storedHash = null;

    const stubDb = {
      getTeamMemberByInviteLookup: async () => ({
        id: 'tm_5',
        invite_token_hash: tokenHash,
        invite_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
      acceptTeamInvite: async (id, passwordHash) => { storedHash = passwordHash; },
      getTeamMemberByEmail: async () => ({
        id: 'tm_5', role: 'viewer', status: 'active', passwordHash: storedHash,
      }),
      touchTeamMemberLastLogin: async () => {},
    };

    await withStubbedTeamRoutes(stubDb, async (router) => {
      const acceptRes = await invokeRoute(router, 'post', '/accept-invite', {
        body: { email: 'roundtrip@example.com', creatorUsername: 'creatorA', token: rawToken, password: 'the-chosen-password' },
      });
      assert.equal(acceptRes.statusCode, 200, JSON.stringify(acceptRes.body));
      assert.ok(storedHash, 'password hash should have been persisted');

      const loginRes = await invokeRoute(router, 'post', '/login', {
        body: { email: 'roundtrip@example.com', creatorUsername: 'creatorA', password: 'the-chosen-password' },
      });
      assert.equal(loginRes.statusCode, 200, JSON.stringify(loginRes.body));
      assert.ok(loginRes.body.token);
    });
  });
});
