// tests/requestLogger.test.js
//
// Covers services/requestLogger.js in isolation — no real HTTP server or
// DB needed, just fake req/res objects shaped enough to exercise the
// middleware (req.headers/method/path/ip, a res that's an EventEmitter
// with setHeader()/statusCode, since that's the entire surface the
// middleware touches).

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const { requestLogger } = require('../services/requestLogger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fakeReq({ headers = {}, method = 'GET', path = '/api/whatever', ip = '203.0.113.7' } = {}) {
  return { headers, method, path, ip };
}

function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (k, v) => { res.headers[k] = v; };
  return res;
}

describe('requestLogger()', () => {
  let originalLog, logs;

  beforeEach(() => {
    originalLog = console.log;
    logs = [];
    console.log = (...args) => logs.push(args.join(' '));
  });

  afterEach(() => {
    console.log = originalLog;
  });

  test('assigns a v4-shaped req.id when no inbound X-Request-Id is present', () => {
    const req = fakeReq();
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    assert.match(req.id, UUID_RE);
  });

  test('reuses an inbound X-Request-Id instead of generating a new one', () => {
    const req = fakeReq({ headers: { 'x-request-id': 'upstream-id-123' } });
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    assert.equal(req.id, 'upstream-id-123');
  });

  test('echoes req.id back as the X-Request-Id response header', () => {
    const req = fakeReq();
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    assert.equal(res.headers['X-Request-Id'], req.id);
  });

  test('always calls next(), even for a skipped path', () => {
    let called = false;
    const req = fakeReq({ path: '/api/health' });
    const res = fakeRes();
    requestLogger()(req, res, () => { called = true; });
    assert.equal(called, true);
  });

  test('logs one structured JSON line on res "finish" for a normal request', () => {
    const req = fakeReq({ method: 'POST', path: '/api/checkout', ip: '198.51.100.9' });
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    res.statusCode = 201;
    res.emit('finish');

    assert.equal(logs.length, 1);
    const entry = JSON.parse(logs[0]);
    assert.equal(entry.type, 'request');
    assert.equal(entry.reqId, req.id);
    assert.equal(entry.method, 'POST');
    assert.equal(entry.path, '/api/checkout');
    assert.equal(entry.status, 201);
    assert.equal(entry.ip, '198.51.100.9');
    assert.equal(typeof entry.durationMs, 'number');
    assert.ok(entry.durationMs >= 0);
    assert.equal(typeof entry.timestamp, 'string');
  });

  test('never logs a request body or query string — only method/path/status/timing/ip', () => {
    const req = fakeReq({ method: 'POST', path: '/api/payouts/kyc/submit' });
    req.body = { idImageBase64: 'super-secret-should-never-be-logged' };
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    res.emit('finish');

    const entry = JSON.parse(logs[0]);
    const rawLine = logs[0];
    assert.ok(!rawLine.includes('super-secret-should-never-be-logged'));
    assert.deepEqual(Object.keys(entry).sort(), ['durationMs', 'ip', 'method', 'path', 'reqId', 'status', 'timestamp', 'type'].sort());
  });

  test('does not log /api/health at all, to avoid drowning out real traffic with healthcheck noise', () => {
    const req = fakeReq({ path: '/api/health' });
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    res.emit('finish');

    assert.equal(logs.length, 0);
  });

  test('still sets req.id and the response header for a skipped path (correlation still works)', () => {
    const req = fakeReq({ path: '/api/health' });
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    assert.match(req.id, UUID_RE);
    assert.equal(res.headers['X-Request-Id'], req.id);
  });

  test('a console.log failure during the finish handler does not throw', () => {
    const req = fakeReq();
    const res = fakeRes();
    requestLogger()(req, res, () => {});
    console.log = () => { throw new Error('stdout pipe broke'); };
    assert.doesNotThrow(() => res.emit('finish'));
  });
});
