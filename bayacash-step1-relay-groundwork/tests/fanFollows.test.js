// tests/fanFollows.test.js
//
// Covers schema_fan_follows_migration.sql end to end at the unit level:
//   - services/notifications.js notifyFan() never-throws contract (same
//     shape as tests/notifications.test.js's coverage of notify()).
//   - services/fanFollows.js fan-out — notifies every follower in-app and
//     via push, tolerates a missing/failing db or push call without
//     throwing, and no-ops cleanly when a creator has zero followers.
//   - routes/fans.js follow/unfollow/following endpoints, driven directly
//     against the router the same way tests/fanAccounts.test.js does —
//     services/db.js substituted via require.cache, no real Postgres.
//
// Real Postgres-backed persistence (the actual fan_follows/fan_notifications/
// fan_push_subscriptions INSERTs) needs a live DB and is out of scope here,
// same limitation noted in tests/notifications.test.js and
// tests/creatorWebhooks.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const originalDb = require('../services/db');

describe('notifyFan() — never throws', () => {
  test('resolves the created notification when the DB write succeeds', async () => {
    const original = originalDb.createFanNotification;
    originalDb.createFanNotification = async (fanId, params) => ({ id: 'fn-1', ...params });
    delete require.cache[require.resolve('../services/notifications')];
    const notifications = require('../services/notifications');

    try {
      const result = await notifications.notifyFan('fan-1', { type: 'creator.live', title: '@alice is live!' });
      assert.equal(result.id, 'fn-1');
      assert.equal(result.title, '@alice is live!');
    } finally {
      originalDb.createFanNotification = original;
    }
  });

  test('resolves null instead of throwing when the DB write fails', async () => {
    const original = originalDb.createFanNotification;
    originalDb.createFanNotification = async () => { throw new Error('connection lost'); };
    delete require.cache[require.resolve('../services/notifications')];
    const notifications = require('../services/notifications');

    try {
      const result = await notifications.notifyFan('fan-1', { type: 'creator.live', title: '@alice is live!' });
      assert.equal(result, null);
    } finally {
      originalDb.createFanNotification = original;
    }
  });
});

describe('services/fanFollows.js — notification fan-out', () => {
  function stub(overrides) {
    const originalDbFns = {};
    const dbFnNames = ['listFollowerFanIdsForCreator', 'createFanNotification'];
    for (const name of dbFnNames) originalDbFns[name] = originalDb[name];

    const originalPush = require('../services/pushNotifications');
    const originalSendPushToFan = originalPush.sendPushToFan;

    Object.assign(originalDb, overrides.db || {});
    if (overrides.sendPushToFan) originalPush.sendPushToFan = overrides.sendPushToFan;

    delete require.cache[require.resolve('../services/notifications')];
    delete require.cache[require.resolve('../services/fanFollows')];
    const fanFollows = require('../services/fanFollows');

    return {
      fanFollows,
      restore() {
        for (const name of dbFnNames) originalDb[name] = originalDbFns[name];
        originalPush.sendPushToFan = originalSendPushToFan;
      },
    };
  }

  test('notifyFollowersOfLiveStream writes an in-app notification and sends push to every follower', async () => {
    const notified = [];
    const pushed = [];
    const { fanFollows, restore } = stub({
      db: {
        listFollowerFanIdsForCreator: async (username) => {
          assert.equal(username, 'alice');
          return ['fan-1', 'fan-2'];
        },
        createFanNotification: async (fanId, params) => { notified.push(fanId); return { id: `fn-${fanId}`, ...params }; },
      },
      sendPushToFan: async (fanId, payload) => { pushed.push(fanId); return { sent: 1, total: 1 }; },
    });

    try {
      const result = await fanFollows.notifyFollowersOfLiveStream('alice', { platform: 'Twitch' });
      assert.equal(result.notified, 2);
      assert.deepEqual(notified.sort(), ['fan-1', 'fan-2']);
      assert.deepEqual(pushed.sort(), ['fan-1', 'fan-2']);
    } finally {
      restore();
    }
  });

  test('no-ops cleanly (no error, notified: 0) when the creator has zero followers', async () => {
    const { fanFollows, restore } = stub({
      db: { listFollowerFanIdsForCreator: async () => [] },
    });

    try {
      const result = await fanFollows.notifyFollowersOfLiveStream('alice', { platform: 'Twitch' });
      assert.equal(result.notified, 0);
    } finally {
      restore();
    }
  });

  test('never throws when the follower lookup itself fails', async () => {
    const { fanFollows, restore } = stub({
      db: { listFollowerFanIdsForCreator: async () => { throw new Error('db down'); } },
    });

    try {
      const result = await fanFollows.notifyFollowersOfLiveStream('alice', { platform: 'Twitch' });
      assert.equal(result.notified, 0);
    } finally {
      restore();
    }
  });

  test('never throws when a single follower\'s push send fails — other followers still notified', async () => {
    const notified = [];
    const { fanFollows, restore } = stub({
      db: {
        listFollowerFanIdsForCreator: async () => ['fan-1', 'fan-2'],
        createFanNotification: async (fanId, params) => { notified.push(fanId); return { id: `fn-${fanId}`, ...params }; },
      },
      sendPushToFan: async (fanId) => {
        if (fanId === 'fan-1') throw new Error('push provider timeout');
        return { sent: 1, total: 1 };
      },
    });

    try {
      const result = await fanFollows.notifyFollowersOfGoalReached('alice', {
        goalId: 'g1', label: 'New setup', targetAmount: 500, currency: 'USD',
      });
      assert.equal(result.notified, 2);
      assert.deepEqual(notified.sort(), ['fan-1', 'fan-2']); // in-app write still happened for both
    } finally {
      restore();
    }
  });
});

// ── routes/fans.js follow/unfollow/following ────────────────────────────────
// Same require.cache substitution + invokeRoute helper as
// tests/fanAccounts.test.js, duplicated locally to keep this file
// self-contained.

const dbPath = require.resolve('../services/db');
const fanAuthPath = require.resolve('../middleware/fanAuth');
const fansRoutePath = require.resolve('../routes/fans');

function withStubbedFanRoutes(overrides, fn) {
  const targets = [fansRoutePath, fanAuthPath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(fansRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

async function invokeRoute(router, method, path, { headers = {}, body = {}, params = {}, fan = null } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = { headers, body, params, ip: '127.0.0.1', fan };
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

describe('POST /api/fans/me/follow/:username', () => {
  test('returns 404 when the creator does not exist', async () => {
    await withStubbedFanRoutes({
      [dbPath]: { followCreator: async () => null },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/me/follow/:username', {
        params: { username: 'nobody' },
        fan: { id: 'fan-1' },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('returns 200 and follows the creator', async () => {
    let followedWith = null;
    await withStubbedFanRoutes({
      [dbPath]: {
        followCreator: async (fanId, username) => { followedWith = { fanId, username }; return { fan_id: fanId }; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/me/follow/:username', {
        params: { username: 'alice' },
        fan: { id: 'fan-1' },
      });
      assert.equal(result.statusCode, 200);
      assert.deepEqual(followedWith, { fanId: 'fan-1', username: 'alice' });
    });
  });
});

describe('DELETE /api/fans/me/follow/:username', () => {
  test('always returns 200, whether or not the fan was following', async () => {
    await withStubbedFanRoutes({
      [dbPath]: { unfollowCreator: async () => false },
    }, async router => {
      const result = await invokeRoute(router, 'DELETE', '/me/follow/:username', {
        params: { username: 'alice' },
        fan: { id: 'fan-1' },
      });
      assert.equal(result.statusCode, 200);
    });
  });
});

describe('GET /api/fans/me/following', () => {
  test('returns the fan\'s followed creators', async () => {
    await withStubbedFanRoutes({
      [dbPath]: {
        listFollowedCreatorsForFan: async (fanId) => {
          assert.equal(fanId, 'fan-1');
          return [{ username: 'alice', displayName: 'Alice', followedAt: '2026-01-01T00:00:00Z' }];
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/me/following', { fan: { id: 'fan-1' } });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.following.length, 1);
      assert.equal(result.jsonBody.following[0].username, 'alice');
    });
  });
});
