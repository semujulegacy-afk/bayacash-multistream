// tests/adminRefundRoutes.test.js
//
// Covers GET /api/admin/refunds and POST /api/admin/transactions/:id/refund
// (routes/admin.js) — the validation branches around which transactions
// are refundable and how services/refunds.js's outcome maps to an HTTP
// status. services/db.js, services/refunds.js, services/auditLog.js, and
// services/notifier.js are substituted via require.cache, same convention
// as tests/adminRoleAndReset.test.js and tests/disputeRestore.test.js — no
// real Postgres/provider network calls.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_SECRET_TOKEN = process.env.ADMIN_SECRET_TOKEN || 'test-master-token';

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const auditLogPath  = require.resolve('../services/auditLog');
const refundsSvcPath = require.resolve('../services/refunds');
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

async function invokeRoute(router, method, path, { headers = {}, params = {}, query = {}, body = {}, adminActor = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, params, query, body, ip: '127.0.0.1', adminActor };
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

function noopAudit() {
  return { recordAdminAction: async () => {} };
}

const actor = { username: 'root', method: 'jwt', role: 'superadmin' };

function baseTx(overrides = {}) {
  return {
    transactionId: 'tx_1',
    type: 'tip',
    status: 'success',
    provider: 'stripe',
    providerRef: 'pi_123',
    totalCharged: '100.00',
    creator: 'alice',
    ...overrides,
  };
}

describe('GET /api/admin/refunds', () => {
  test('lists refunds using the requested status filter', async () => {
    let calledWith = null;
    await withStubbedAdminRoutes({
      [dbPath]: { listRefunds: async (args) => { calledWith = args; return [{ id: 'r1' }]; } },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [refundsSvcPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/refunds', {
        adminActor: actor,
        query: { status: 'failed' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.count, 1);
      assert.equal(calledWith.status, 'failed');
    });
  });
});

describe('POST /api/admin/transactions/:id/refund', () => {
  test('404s on an unknown transaction', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => null },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [refundsSvcPath]: { issueRefund: async () => { throw new Error('should not be called'); } },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_nope' },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('400s on a withdrawal transaction (not a tip)', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => baseTx({ type: 'withdrawal' }) },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [refundsSvcPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_1' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('400s on a non-success transaction, and points disputed ones at /disputes', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => baseTx({ status: 'disputed' }) },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [refundsSvcPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_1' },
      });
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /disputes/);
    });
  });

  test('400s when issueRefund() reports unsupported (e.g. crypto)', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => baseTx({ provider: 'nowpayments' }) },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [refundsSvcPath]: { issueRefund: async () => ({ outcome: 'unsupported', message: 'Crypto tips cannot be refunded.' }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_1' },
      });
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /Crypto/);
    });
  });

  test('409s when a refund is already active for this transaction', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => baseTx() },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
      [refundsSvcPath]: { issueRefund: async () => ({ outcome: 'already_active' }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_1' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('502s (with audit log) when the provider refund fails', async () => {
    let audited = null;
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => baseTx() },
      [auditLogPath]: { recordAdminAction: async (args) => { audited = args; } },
      [notifierPath]: {},
      [refundsSvcPath]: { issueRefund: async () => ({ outcome: 'failed', message: 'card issuer declined' }) },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_1' },
        body: { reason: 'fan asked' },
      });
      assert.equal(result.statusCode, 502);
      assert.equal(audited.action, 'refund_failed');
    });
  });

  test('200s and audits on a successful refund', async () => {
    let audited = null;
    await withStubbedAdminRoutes({
      [dbPath]: { getTransaction: async () => baseTx() },
      [auditLogPath]: { recordAdminAction: async (args) => { audited = args; } },
      [notifierPath]: {},
      [refundsSvcPath]: {
        issueRefund: async () => ({
          outcome: 'succeeded',
          refund: { id: 'r1', status: 'succeeded', creatorDebit: '88.00' },
          newBalance: '12.00',
        }),
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/transactions/:id/refund', {
        adminActor: actor,
        params: { id: 'tx_1' },
        body: { reason: 'fan asked' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(result.jsonBody.newBalance, '12.00');
      assert.equal(audited.action, 'refund_issued');
      assert.equal(audited.detail.reason, 'fan asked');
    });
  });
});
