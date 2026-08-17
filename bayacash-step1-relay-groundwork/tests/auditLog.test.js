// tests/auditLog.test.js
//
// Covers services/auditLog.js — the wrapper around db.insertAdminAuditLog()
// that records admin actions (starting with POST /api/admin/crypto/withdraw)
// without ever blocking or masking the outcome of the action itself.
//
// This project has no DB-mocking harness, so services/db.js and
// services/notifier.js are substituted via require.cache before
// services/auditLog.js is loaded, same convention as
// tests/payoutRetryDeadLetter.test.js and tests/reconciliation.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath        = require.resolve('../services/db');
const notifierPath  = require.resolve('../services/notifier');
const auditLogPath  = require.resolve('../services/auditLog');

function withStubbedAuditLog(overrides, fn) {
  const savedTarget = require.cache[auditLogPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[auditLogPath];

  return Promise.resolve()
    .then(() => fn(require(auditLogPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[auditLogPath] = savedTarget; else delete require.cache[auditLogPath];
    });
}

function fakeReq({ actor, ip = '203.0.113.5' } = {}) {
  return {
    headers: actor !== undefined ? { 'x-admin-actor': actor } : {},
    ip,
  };
}

describe('recordAdminAction()', () => {
  test('writes actor (from X-Admin-Actor header), ip, action, outcome, and detail to the DB', async () => {
    const inserts = [];
    const dbStub = { insertAdminAuditLog: async (entry) => inserts.push(entry) };
    const notifierStub = { sendOpsAlert: async () => { throw new Error('should not be called on success'); } };

    await withStubbedAuditLog(
      { [dbPath]: dbStub, [notifierPath]: notifierStub },
      async (auditLog) => {
        await auditLog.recordAdminAction({
          action: 'crypto_withdraw',
          req: fakeReq({ actor: 'king' }),
          outcome: 'success',
          detail: { coin: 'btc', amount: '0.5' },
        });
      }
    );

    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].action, 'crypto_withdraw');
    assert.equal(inserts[0].actor, 'king');
    assert.equal(inserts[0].ip, '203.0.113.5');
    assert.equal(inserts[0].outcome, 'success');
    assert.deepEqual(inserts[0].detail, { coin: 'btc', amount: '0.5' });
  });

  test('missing X-Admin-Actor header: defaults to "unknown" rather than throwing', async () => {
    const inserts = [];
    const dbStub = { insertAdminAuditLog: async (entry) => inserts.push(entry) };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedAuditLog(
      { [dbPath]: dbStub, [notifierPath]: notifierStub },
      async (auditLog) => {
        await auditLog.recordAdminAction({
          action: 'crypto_withdraw',
          req: fakeReq(),
          outcome: 'failure',
          detail: { error: 'insufficient balance' },
        });
      }
    );

    assert.equal(inserts[0].actor, 'unknown');
  });

  test('DB write fails: never throws back to the caller, and pages ops via Slack instead', async () => {
    const alerts = [];
    const dbStub = { insertAdminAuditLog: async () => { throw new Error('connection reset'); } };
    const notifierStub = { sendOpsAlert: async (title, detail) => alerts.push({ title, detail }) };

    await withStubbedAuditLog(
      { [dbPath]: dbStub, [notifierPath]: notifierStub },
      async (auditLog) => {
        // Must resolve, not reject — a broken audit log can never be the
        // reason an admin action's HTTP response fails.
        await auditLog.recordAdminAction({
          action: 'crypto_withdraw',
          req: fakeReq({ actor: 'king' }),
          outcome: 'success',
          detail: { coin: 'eth' },
        });
      }
    );

    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /audit log write failed/i);
    assert.match(alerts[0].detail, /crypto_withdraw/);
    assert.match(alerts[0].detail, /king/);
    assert.match(alerts[0].detail, /connection reset/);
  });

  test('no req object at all: still records with safe defaults instead of throwing', async () => {
    const inserts = [];
    const dbStub = { insertAdminAuditLog: async (entry) => inserts.push(entry) };
    const notifierStub = { sendOpsAlert: async () => {} };

    await withStubbedAuditLog(
      { [dbPath]: dbStub, [notifierPath]: notifierStub },
      async (auditLog) => {
        await auditLog.recordAdminAction({ action: 'holds_release_sweep', outcome: 'success' });
      }
    );

    assert.equal(inserts[0].actor, 'unknown');
    assert.equal(inserts[0].ip, null);
  });
});
