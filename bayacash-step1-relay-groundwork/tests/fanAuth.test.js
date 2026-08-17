// tests/fanAuth.test.js
//
// Covers middleware/fanAuth.js directly: the required `fanAuth` gate, the
// non-blocking `optionalFanAuth` used at checkout, and — the core ask this
// was built for — that a fan token and a creator token are never
// structurally confusable even though both are signed with JWT_SECRET.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const fanAuth = require('../middleware/fanAuth');
const { optionalFanAuth } = require('../middleware/fanAuth');

function mockReqRes({ headers = {} } = {}) {
  const req = { headers };
  let statusCode = null;
  let jsonBody = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; return this; },
  };
  return { req, res, getStatus: () => statusCode, getJson: () => jsonBody };
}

function fanToken(overrides = {}) {
  return jwt.sign({ sub: 'f1', email: 'fan@example.com', role: 'fan', ...overrides }, process.env.JWT_SECRET);
}

function creatorToken() {
  return jwt.sign({ username: 'alice', email: 'alice@example.com', role: 'creator' }, process.env.JWT_SECRET);
}

describe('fanAuth (required)', () => {
  test('401s with no token', async () => {
    const { req, res, getStatus } = mockReqRes();
    let calledNext = false;
    await fanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getStatus(), 401);
  });

  test('accepts a valid fan token and sets req.fan', async () => {
    const { req, res } = mockReqRes({ headers: { authorization: `Bearer ${fanToken()}` } });
    let calledNext = false;
    await fanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true);
    assert.deepEqual(req.fan, { id: 'f1', email: 'fan@example.com' });
  });

  test('rejects a creator token — right secret, wrong role', async () => {
    const { req, res, getStatus, getJson } = mockReqRes({ headers: { authorization: `Bearer ${creatorToken()}` } });
    let calledNext = false;
    await fanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getStatus(), 403);
    assert.match(getJson().message, /not a fan session/i);
  });

  test('rejects a token with no role claim at all', async () => {
    const legacyToken = jwt.sign({ sub: 'f1', email: 'fan@example.com' }, process.env.JWT_SECRET);
    const { req, res, getStatus } = mockReqRes({ headers: { authorization: `Bearer ${legacyToken}` } });
    let calledNext = false;
    await fanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getStatus(), 403);
  });

  test('rejects an expired token with a clear message', async () => {
    const expired = jwt.sign({ sub: 'f1', email: 'fan@example.com', role: 'fan' }, process.env.JWT_SECRET, { expiresIn: -10 });
    const { req, res, getStatus, getJson } = mockReqRes({ headers: { authorization: `Bearer ${expired}` } });
    let calledNext = false;
    await fanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(getStatus(), 403);
    assert.match(getJson().message, /expired/i);
  });
});

describe('optionalFanAuth (checkout)', () => {
  test('never blocks with no token — guest checkout unaffected', async () => {
    const { req, res } = mockReqRes();
    let calledNext = false;
    await optionalFanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true);
    assert.equal(req.fan, undefined);
  });

  test('never blocks with a malformed/invalid token — falls through as guest', async () => {
    const { req, res } = mockReqRes({ headers: { authorization: 'Bearer not-a-real-jwt' } });
    let calledNext = false;
    await optionalFanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true);
    assert.equal(req.fan, undefined);
  });

  test('never blocks with a creator token sent by mistake — treated as guest, not an error', async () => {
    const { req, res } = mockReqRes({ headers: { authorization: `Bearer ${creatorToken()}` } });
    let calledNext = false;
    await optionalFanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true);
    assert.equal(req.fan, undefined);
  });

  test('sets req.fan when a valid fan token is present', async () => {
    const { req, res } = mockReqRes({ headers: { authorization: `Bearer ${fanToken()}` } });
    let calledNext = false;
    await optionalFanAuth(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true);
    assert.deepEqual(req.fan, { id: 'f1', email: 'fan@example.com' });
  });
});
