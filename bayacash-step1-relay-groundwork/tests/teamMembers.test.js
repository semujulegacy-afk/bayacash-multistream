// tests/teamMembers.test.js
//
// Tests the pure-logic pieces of services/teamMembers.js: role → permission
// mapping (the actual security boundary team members are gated by) and the
// invite-token/password hashing helpers. DB-backed flows (invite/accept/
// login/revoke in routes/team.js) need a real Postgres connection, out of
// scope here — same limitation noted in tests/creatorWebhooks.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const teamMembers = require('../services/teamMembers');

describe('permissionsForRole / hasPermission — the security boundary', () => {
  test('viewer gets exactly the read-only permissions', () => {
    const perms = teamMembers.permissionsForRole('viewer');
    assert.deepEqual([...perms].sort(), ['view_analytics', 'view_disputes', 'view_transactions']);
  });

  test('manager is a strict superset of viewer', () => {
    const viewerPerms = teamMembers.permissionsForRole('viewer');
    const managerPerms = teamMembers.permissionsForRole('manager');
    for (const perm of viewerPerms) {
      assert.ok(managerPerms.includes(perm), `manager should include everything viewer has ('${perm}' missing)`);
    }
    assert.ok(managerPerms.includes('respond_disputes'));
    assert.ok(!viewerPerms.includes('respond_disputes'));
  });

  test('unknown role gets zero permissions rather than throwing', () => {
    assert.deepEqual(teamMembers.permissionsForRole('owner'), []);
    assert.deepEqual(teamMembers.permissionsForRole(undefined), []);
  });

  test('hasPermission matches permissionsForRole', () => {
    assert.equal(teamMembers.hasPermission('viewer', 'view_analytics'), true);
    assert.equal(teamMembers.hasPermission('viewer', 'respond_disputes'), false);
    assert.equal(teamMembers.hasPermission('manager', 'respond_disputes'), true);
  });

  // The whole point of this table: no role should ever be able to move
  // money, change a payout destination, or rotate a credential. Locking
  // this down as an explicit test means a future addition to
  // ROLE_PERMISSIONS that crosses that line fails loudly here instead of
  // silently shipping.
  test('no role ever includes a money-moving or credential-rotating permission', () => {
    const forbidden = [
      'withdraw', 'payout', 'change_payout_destination', 'rotate_api_key',
      'rotate_webhook_secret', 'change_password', 'delete_account', 'crypto_withdraw',
    ];
    for (const role of Object.keys(teamMembers.ROLE_PERMISSIONS)) {
      const perms = teamMembers.permissionsForRole(role);
      for (const bad of forbidden) {
        assert.ok(!perms.includes(bad), `role '${role}' must never include '${bad}'`);
      }
    }
  });
});

describe('invite token lifecycle', () => {
  test('generateInviteToken produces long, random hex tokens', () => {
    const a = teamMembers.generateInviteToken();
    const b = teamMembers.generateInviteToken();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, b);
  });

  test('hashInviteToken / verifyInviteToken round-trip correctly', async () => {
    const token = teamMembers.generateInviteToken();
    const hash = await teamMembers.hashInviteToken(token);
    assert.notEqual(hash, token); // never store the raw token
    assert.equal(await teamMembers.verifyInviteToken(token, hash), true);
    assert.equal(await teamMembers.verifyInviteToken('wrong-token', hash), false);
  });

  test('verifyInviteToken is false (not throwing) for missing token or hash', async () => {
    assert.equal(await teamMembers.verifyInviteToken(null, 'somehash'), false);
    assert.equal(await teamMembers.verifyInviteToken('sometoken', null), false);
  });

  test('inviteExpiryDate is roughly 72 hours in the future', () => {
    const expiry = teamMembers.inviteExpiryDate();
    const hoursFromNow = (expiry.getTime() - Date.now()) / (60 * 60 * 1000);
    assert.ok(hoursFromNow > 71 && hoursFromNow < 73, `expected ~72h, got ${hoursFromNow}h`);
  });
});

describe('password hashing', () => {
  test('hashPassword / verifyPassword round-trip correctly', async () => {
    const hash = await teamMembers.hashPassword('correct horse battery staple');
    assert.equal(await teamMembers.verifyPassword('correct horse battery staple', hash), true);
    assert.equal(await teamMembers.verifyPassword('wrong password', hash), false);
  });

  test('two hashes of the same password are not identical (salted)', async () => {
    const hash1 = await teamMembers.hashPassword('same-password');
    const hash2 = await teamMembers.hashPassword('same-password');
    assert.notEqual(hash1, hash2);
  });
});
