// tests/adminAuth.test.js
//
// Covers middleware/adminAuth.js — the per-admin JWT + legacy master token
// gate added on top of the old single-shared-token admin auth (see
// schema_admin_users_migration.sql for why). services/db.js is substituted
// via require.cache before the middleware is loaded — same convention as
// tests/webhookSplitCredit.test.js and tests/reconciliation.test.js — so
// this runs with no real Postgres connection.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_SECRET_TOKEN = process.env.ADMIN_SECRET_TOKEN || 'test-master-token';

const dbPath = require.resolve('../services/db');
const adminAuthPath = require.resolve('../middleware/adminAuth');

function withStubbedAdminAuth(dbOverrides, fn) {
  const savedTarget = require.cache[adminAuthPath];
  const saved = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: dbOverrides };
  delete require.cache[adminAuthPath];

  return Promise.resolve()
    .then(() => fn(require(adminAuthPath)))
    .finally(() => {
      if (saved) require.cache[dbPath] = saved; else delete require.cache[dbPath];
      if (savedTarget) require.cache[adminAuthPath] = savedTarget; else delete require.cache[adminAuthPath];
    });
}

function mockReqRes({ headers = {} } = {}) {
  const req = { headers, ip: '127.0.0.1' };
  let statusCode = null;
  let jsonBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; return this; },
  };
  return { req, res, getResult: () => ({ statusCode, jsonBody }) };
}

describe('adminAuth — master token path', () => {
  test('valid X-Admin-Token is accepted and sets req.adminActor', async () => {
    await withStubbedAdminAuth({}, async adminAuth => {
      const { req, res } = mockReqRes({ headers: { 'x-admin-token': 'test-master-token' } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, true);
      assert.deepEqual(req.adminActor, { username: 'master-token', method: 'master_token', role: 'superadmin' });
    });
  });

  test('wrong X-Admin-Token is rejected with 403', async () => {
    await withStubbedAdminAuth({}, async adminAuth => {
      const { req, res, getResult } = mockReqRes({ headers: { 'x-admin-token': 'wrong' } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, false);
      assert.equal(getResult().statusCode, 403);
    });
  });

  test('missing credentials entirely is rejected with 403', async () => {
    await withStubbedAdminAuth({}, async adminAuth => {
      const { req, res, getResult } = mockReqRes();
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, false);
      assert.equal(getResult().statusCode, 403);
    });
  });
});

describe('adminAuth — per-admin JWT path', () => {
  test('a valid admin-role JWT for an active admin is accepted', async () => {
    const token = jwt.sign({ sub: 'alice', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    await withStubbedAdminAuth({
      getAdminUserByUsername: async username => (username === 'alice' ? { username: 'alice', active: true, role: 'admin' } : null),
    }, async adminAuth => {
      const { req, res } = mockReqRes({ headers: { authorization: `Bearer ${token}` } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, true);
      assert.deepEqual(req.adminActor, { username: 'alice', method: 'jwt', role: 'admin' });
    });
  });

  test('a deactivated admin\'s otherwise-valid JWT is rejected', async () => {
    const token = jwt.sign({ sub: 'alice', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    await withStubbedAdminAuth({
      getAdminUserByUsername: async () => ({ username: 'alice', active: false }),
    }, async adminAuth => {
      const { req, res, getResult } = mockReqRes({ headers: { authorization: `Bearer ${token}` } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, false);
      assert.equal(getResult().statusCode, 403);
    });
  });

  test('a creator JWT (no role:admin claim) is never accepted as an admin session', async () => {
    // Same secret as a real creator login token (routes/auth.js) — the
    // role claim, not the signing key, is what must gate this.
    const creatorToken = jwt.sign({ username: 'alice', email: 'a@x.com' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    await withStubbedAdminAuth({
      getAdminUserByUsername: async () => ({ username: 'alice', active: true }),
    }, async adminAuth => {
      const { req, res, getResult } = mockReqRes({ headers: { authorization: `Bearer ${creatorToken}` } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, false);
      assert.equal(getResult().statusCode, 403);
    });
  });

  test('a JWT signed with the wrong secret is rejected', async () => {
    const forged = jwt.sign({ sub: 'alice', role: 'admin' }, 'not-the-real-secret', { expiresIn: '1h' });
    await withStubbedAdminAuth({
      getAdminUserByUsername: async () => ({ username: 'alice', active: true }),
    }, async adminAuth => {
      const { req, res, getResult } = mockReqRes({ headers: { authorization: `Bearer ${forged}` } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, false);
      assert.equal(getResult().statusCode, 403);
    });
  });

  test('an admin username that no longer exists is rejected', async () => {
    const token = jwt.sign({ sub: 'ghost', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    await withStubbedAdminAuth({
      getAdminUserByUsername: async () => null,
    }, async adminAuth => {
      const { req, res, getResult } = mockReqRes({ headers: { authorization: `Bearer ${token}` } });
      let calledNext = false;
      await adminAuth(req, res, () => { calledNext = true; });
      assert.equal(calledNext, false);
      assert.equal(getResult().statusCode, 403);
    });
  });
});
