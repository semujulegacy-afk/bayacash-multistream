// tests/disputeRestore.test.js
//
// Covers POST /api/admin/disputes/:id/restore (routes/admin.js) and the
// validation branches around db.restoreDisputeWin() — see
// schema_dispute_restore_migration.sql for why this exists: resolveDispute()
// marking a dispute 'won' was never enough on its own to actually credit
// the creator back, and this endpoint is the deliberate action that does.
//
// services/db.js and services/auditLog.js are substituted via
// require.cache, same convention as tests/adminRoleAndReset.test.js — no
// real Postgres connection. db.restoreDisputeWin() itself (the atomic
// UPDATE...WHERE claim + balance credit) is a transactional pool.connect()
// function like adjustCreatorBalance()/claimTransactionForDispute(), which
// this project has no harness to unit-test directly (see
// tests/reconciliation.test.js's header comment) — it was exercised
// against a real database as part of the live end-to-end review instead.
// This file covers the route's own logic: which states are restorable,
// and that a losing idempotency race is surfaced as a 409, not a 500.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_SECRET_TOKEN = process.env.ADMIN_SECRET_TOKEN || 'test-master-token';

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const auditLogPath  = require.resolve('../services/auditLog');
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

async function invokeRoute(router, method, path, { headers = {}, params = {}, body = {}, adminActor = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, params, body, ip: '127.0.0.1', adminActor };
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

describe('POST /api/admin/disputes/:id/restore', () => {
  test('404s on an unknown dispute', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: { getDispute: async () => null },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/disputes/:id/restore', {
        adminActor: actor,
        params: { id: 'nope' },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('400s when the dispute is not yet marked won', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getDispute: async () => ({ id: 'd1', status: 'open', restored: false }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/disputes/:id/restore', {
        adminActor: actor,
        params: { id: 'd1' },
      });
      assert.equal(result.statusCode, 400);
      assert.match(result.jsonBody.message, /must be marked 'won'/);
    });
  });

  test('409s when the dispute was already restored', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getDispute: async () => ({ id: 'd1', status: 'won', restored: true }),
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/disputes/:id/restore', {
        adminActor: actor,
        params: { id: 'd1' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('409s (not 500) when restoreDisputeWin loses the idempotency race', async () => {
    await withStubbedAdminRoutes({
      [dbPath]: {
        getDispute: async () => ({ id: 'd1', status: 'won', restored: false, transactionId: 'tx_1' }),
        restoreDisputeWin: async () => ({ restored: false }), // some concurrent call already claimed it
      },
      [auditLogPath]: noopAudit(),
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/disputes/:id/restore', {
        adminActor: actor,
        params: { id: 'd1' },
      });
      assert.equal(result.statusCode, 409);
    });
  });

  test('happy path: won + not-yet-restored credits the creator and returns 200', async () => {
    let auditDetail = null;
    await withStubbedAdminRoutes({
      [dbPath]: {
        getDispute: async () => ({
          id: 'd1', status: 'won', restored: false,
          transactionId: 'tx_1', creator: 'alice', amountAtRisk: '42.00',
        }),
        restoreDisputeWin: async (id, restoredBy) => ({
          restored: true,
          dispute: { id, status: 'won', restored: true, restoredBy },
          newBalance: '142.00',
        }),
      },
      [auditLogPath]: { recordAdminAction: async ({ detail }) => { auditDetail = detail; } },
      [notifierPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/disputes/:id/restore', {
        adminActor: actor,
        params: { id: 'd1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(result.jsonBody.newBalance, '142.00');
      assert.equal(result.jsonBody.amountRestored, '42.00');
      assert.equal(auditDetail.disputeId, 'd1');
      assert.equal(auditDetail.amountRestored, '42.00');
    });
  });
});
