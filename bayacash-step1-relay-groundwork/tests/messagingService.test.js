// tests/messagingService.test.js
//
// Covers services/messaging.js directly — tests/messaging.test.js exercises
// routes/messages.js with messaging.js stubbed out, so the real validation
// logic added for image attachments and abuse reports (mime/size checks,
// the blocked_by_fan/blocked_by_creator gates, report reason trimming, the
// "message must belong to this conversation" check on reportConversation)
// was never actually run anywhere. This project has no DB-mocking harness,
// so services/db.js, services/notifier.js, services/pushNotifications.js
// and services/notifications.js are substituted via require.cache before
// services/messaging.js is loaded, same convention as tests/auditLog.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath            = require.resolve('../services/db');
const notifierPath      = require.resolve('../services/notifier');
const pushPath          = require.resolve('../services/pushNotifications');
const notificationsPath = require.resolve('../services/notifications');
const messagingPath     = require.resolve('../services/messaging');

function withStubbedMessaging(overrides, fn) {
  const savedTarget = require.cache[messagingPath];
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  delete require.cache[messagingPath];

  return Promise.resolve()
    .then(() => fn(require(messagingPath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      if (savedTarget) require.cache[messagingPath] = savedTarget; else delete require.cache[messagingPath];
    });
}

// Every test that reaches sendMessage()'s notification fan-out needs these
// no-op stubs so it doesn't try to hit SendGrid/web-push for real.
const NOOP_NOTIFIERS = {
  [notifierPath]: { sendNewMessageAlertEmail: async () => {} },
  [pushPath]: { sendPush: async () => {} },
  [notificationsPath]: { notify: () => {} },
};

const CONV_ID = '11111111-1111-1111-1111-111111111111';

function baseConversation(overrides = {}) {
  return {
    id: CONV_ID,
    creatorId: 'creator-1',
    fanId: 'fan-1',
    blockedByCreator: false,
    blockedByFan: false,
    creatorUsername: 'alice',
    fanDisplayName: 'Big Fan',
    fanEmail: 'fan@example.com',
    ...overrides,
  };
}

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('sendMessage() — attachments', () => {
  test('rejects a non-image mime type', async () => {
    await withStubbedMessaging({ [dbPath]: {}, ...NOOP_NOTIFIERS }, async messaging => {
      await assert.rejects(
        () => messaging.sendMessage(baseConversation(), 'fan', null, 'data:text/plain;base64,aGVsbG8='),
        err => err.status === 400
      );
    });
  });

  test('rejects a data URL with no recognizable mime prefix', async () => {
    await withStubbedMessaging({ [dbPath]: {}, ...NOOP_NOTIFIERS }, async messaging => {
      await assert.rejects(
        () => messaging.sendMessage(baseConversation(), 'fan', null, 'not-a-data-url-at-all'),
        err => err.status === 400
      );
    });
  });

  test('rejects an attachment over the size cap', async () => {
    // 5MB cap — build a base64 payload comfortably over it without actually
    // allocating a real 5MB+ image, since only .length is being checked.
    const oversized = 'data:image/png;base64,' + 'A'.repeat(7 * 1024 * 1024);
    await withStubbedMessaging({ [dbPath]: {}, ...NOOP_NOTIFIERS }, async messaging => {
      await assert.rejects(
        () => messaging.sendMessage(baseConversation(), 'fan', null, oversized),
        err => err.status === 400
      );
    });
  });

  test('400s when neither body nor attachment is provided', async () => {
    await withStubbedMessaging({ [dbPath]: {}, ...NOOP_NOTIFIERS }, async messaging => {
      await assert.rejects(
        () => messaging.sendMessage(baseConversation(), 'fan', null, null),
        err => err.status === 400
      );
    });
  });

  test('accepts a valid small PNG and stores it via db.insertMessage', async () => {
    let insertedWith = null;
    await withStubbedMessaging({
      [dbPath]: {
        // sendMessage() looks up the creator for the email-alert fan-out
        // whenever senderType === 'fan' — see services/messaging.js.
        getCreator: async () => ({ username: 'alice', email: 'alice@example.com' }),
        insertMessage: async (conversationId, senderType, body, attachment) => {
          insertedWith = { conversationId, senderType, body, attachment };
          return { id: 'm1', conversationId, senderType, body, hasAttachment: !!attachment };
        },
      },
      ...NOOP_NOTIFIERS,
    }, async messaging => {
      const message = await messaging.sendMessage(
        baseConversation(), 'fan', null, `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`
      );
      assert.equal(message.hasAttachment, true);
      assert.equal(insertedWith.conversationId, CONV_ID);
      assert.equal(insertedWith.body, ''); // attachment-only → '' not null, see messages.body NOT NULL
      assert.ok(Buffer.isBuffer(insertedWith.attachment.data));
      assert.equal(insertedWith.attachment.mime, 'image/png');
      assert.equal(insertedWith.attachment.size, insertedWith.attachment.data.length);
    });
  });

  test('a text-only message still works with no attachment param', async () => {
    let insertedWith = null;
    await withStubbedMessaging({
      [dbPath]: {
        insertMessage: async (conversationId, senderType, body, attachment) => {
          insertedWith = { body, attachment };
          return { id: 'm2', body };
        },
      },
      ...NOOP_NOTIFIERS,
    }, async messaging => {
      await messaging.sendMessage(baseConversation(), 'creator', 'hello there');
      assert.equal(insertedWith.body, 'hello there');
      assert.equal(insertedWith.attachment, null);
    });
  });
});

describe('sendMessage() — block gates', () => {
  test('a fan sending into a creator-blocked thread is rejected with 403', async () => {
    await withStubbedMessaging({ [dbPath]: {}, ...NOOP_NOTIFIERS }, async messaging => {
      await assert.rejects(
        () => messaging.sendMessage(baseConversation({ blockedByCreator: true }), 'fan', 'hi'),
        err => err.status === 403
      );
    });
  });

  test('a creator sending into a fan-blocked thread is rejected with 403', async () => {
    await withStubbedMessaging({ [dbPath]: {}, ...NOOP_NOTIFIERS }, async messaging => {
      await assert.rejects(
        () => messaging.sendMessage(baseConversation({ blockedByFan: true }), 'creator', 'hi'),
        err => err.status === 403
      );
    });
  });

  test('a creator can still send into a thread the CREATOR blocked (only the fan side is gated by blockedByCreator)', async () => {
    await withStubbedMessaging({
      [dbPath]: { insertMessage: async () => ({ id: 'm3' }) },
      ...NOOP_NOTIFIERS,
    }, async messaging => {
      await assert.doesNotReject(
        () => messaging.sendMessage(baseConversation({ blockedByCreator: true }), 'creator', 'hi')
      );
    });
  });
});

describe('reportConversation()', () => {
  test('400s with a blank reason', async () => {
    await withStubbedMessaging({ [dbPath]: {} }, async messaging => {
      await assert.rejects(
        () => messaging.reportConversation(baseConversation(), 'fan', '   '),
        err => err.status === 400
      );
    });
  });

  test('404s when messageId does not belong to this conversation', async () => {
    await withStubbedMessaging({
      [dbPath]: { listMessages: async () => [{ id: 'some-other-message' }] },
    }, async messaging => {
      await assert.rejects(
        () => messaging.reportConversation(baseConversation(), 'fan', 'Harassment', 'msg-1'),
        err => err.status === 404
      );
    });
  });

  test('inserts a report scoped to a valid message', async () => {
    let insertedWith = null;
    await withStubbedMessaging({
      [dbPath]: {
        listMessages: async () => [{ id: 'msg-1' }, { id: 'msg-2' }],
        insertMessageReport: async (conversationId, reportedBy, reason, messageId) => {
          insertedWith = { conversationId, reportedBy, reason, messageId };
          return { id: 'report-1', status: 'open' };
        },
      },
    }, async messaging => {
      const report = await messaging.reportConversation(baseConversation(), 'creator', '  Spam  ', 'msg-1');
      assert.equal(report.status, 'open');
      assert.equal(insertedWith.reason, 'Spam'); // trimmed
      assert.equal(insertedWith.messageId, 'msg-1');
      assert.equal(insertedWith.reportedBy, 'creator');
    });
  });

  test('inserts a whole-conversation report with no messageId', async () => {
    let insertedWith = null;
    await withStubbedMessaging({
      [dbPath]: {
        insertMessageReport: async (conversationId, reportedBy, reason, messageId) => {
          insertedWith = { conversationId, reportedBy, reason, messageId };
          return { id: 'report-2', status: 'open' };
        },
      },
    }, async messaging => {
      await messaging.reportConversation(baseConversation(), 'fan', 'Persistent harassment');
      assert.equal(insertedWith.messageId, null);
    });
  });
});
