// tests/messaging.test.js
//
// Covers routes/messages.js — the creator (middleware/auth.js) and fan
// (middleware/fanAuth.js) sides of creator/fan direct messaging.
// services/db.js and services/messaging.js are substituted via
// require.cache, same convention as tests/creatorSelfServeAccount.test.js
// and tests/adminRefundRoutes.test.js — no real Postgres/SendGrid/network.
// Real JWTs are signed so the actual verifyToken/fanAuth middleware in the
// route stack gets exercised, not bypassed.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const dbPath = require.resolve('../services/db');
const messagingPath = require.resolve('../services/messaging');
const messagesRoutePath = require.resolve('../routes/messages');

function withStubbedMessagesRoutes(overrides, fn) {
  const targets = [messagesRoutePath];
  const savedTargets = targets.map(p => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(messagesRoutePath)))
    .finally(() => {
      for (const p of Object.keys(overrides)) {
        if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
      }
      targets.forEach((p, i) => {
        if (savedTargets[i]) require.cache[p] = savedTargets[i]; else delete require.cache[p];
      });
    });
}

function creatorToken(username = 'alice') {
  return jwt.sign({ username, email: 'alice@example.com', role: 'creator' }, process.env.JWT_SECRET, { expiresIn: '24h' });
}

function fanToken(fanId = 'fan-1') {
  return jwt.sign({ sub: fanId, email: 'fan@example.com', role: 'fan' }, process.env.JWT_SECRET, { expiresIn: '24h' });
}

// Same harness shape as tests/creatorSelfServeAccount.test.js: resolves on
// the actual response (not the handler-chain's return value), since
// verifyToken/fanAuth are synchronous middleware that call next() without
// returning it.
async function invokeRoute(router, method, path, { token, params = {}, query = {}, body = {} } = {}) {
  const layer = router.stack.find(l =>
    l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    params, query, body,
    ip: '127.0.0.1',
  };
  let statusCode = 200;
  let jsonBody = null;
  let sentBody = null;
  let headers = {};
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });

  const res = {
    status(code) { statusCode = code; return this; },
    json(b) { jsonBody = b; resolveDone(); return this; },
    set(h) { headers = { ...headers, ...h }; return this; },
    // Used by the attachment-download routes (res.set(...).send(buffer)) —
    // json() is never called on that path, so send() needs its own
    // resolveDone() the same way json() has.
    send(b) { sentBody = b; resolveDone(); return this; },
  };

  const handlers = layer.route.stack.map(l => l.handle);
  let i = 0;
  const runNext = (err) => {
    if (err) { resolveDone(); return; }
    if (i >= handlers.length) return;
    const handler = handlers[i++];
    Promise.resolve()
      .then(() => handler(req, res, runNext))
      .catch((e) => { resolveDone(); throw e; });
  };
  runNext();
  await done;

  return { statusCode, jsonBody, sentBody, headers };
}

const CONV_ID = '11111111-1111-1111-1111-111111111111';
const MSG_ID = '22222222-2222-2222-2222-222222222222';

function baseConversation(overrides = {}) {
  return {
    id: CONV_ID,
    creatorId: 'creator-1',
    fanId: 'fan-1',
    blockedByCreator: false,
    blockedByFan: false,
    creatorUnreadCount: 0,
    fanUnreadCount: 0,
    creatorUsername: 'alice',
    fanDisplayName: 'Big Fan',
    fanEmail: 'fan@example.com',
    ...overrides,
  };
}

describe('creator side', () => {
  test('POST /start rejects a request with no token', async () => {
    await withStubbedMessagesRoutes({ [dbPath]: {}, [messagingPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/start', { body: { fanId: 'fan-1' } });
      assert.equal(result.statusCode, 401);
    });
  });

  test('POST /start 403s when the fan has never tipped this creator', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {},
      [messagingPath]: {
        startConversationWithFan: async () => {
          const err = new Error('You can only message a fan who has tipped you at least once.');
          err.status = 403;
          throw err;
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/start', {
        token: creatorToken(), body: { fanId: 'fan-1' },
      });
      assert.equal(result.statusCode, 403);
    });
  });

  test('POST /start 200s and returns the conversation for an eligible fan', async () => {
    let calledWith = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {},
      [messagingPath]: {
        startConversationWithFan: async (creatorUsername, fanId) => {
          calledWith = { creatorUsername, fanId };
          return baseConversation();
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/start', {
        token: creatorToken(), body: { fanId: 'fan-1' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.conversation.id, CONV_ID);
      assert.equal(calledWith.creatorUsername, 'alice');
      assert.equal(calledWith.fanId, 'fan-1');
    });
  });

  test('GET /conversations rejects a request with no token', async () => {
    await withStubbedMessagesRoutes({ [dbPath]: {}, [messagingPath]: {} }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations', {});
      assert.equal(result.statusCode, 401);
    });
  });

  test('GET /conversations/:id 404s when the conversation belongs to a different creator', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation({ creatorId: 'someone-else' }),
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('GET /conversations/:id 400s on a malformed id', async () => {
    await withStubbedMessagesRoutes({ [dbPath]: {}, [messagingPath]: {} }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations/:id', {
        token: creatorToken(), params: { id: 'not-a-uuid' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('GET /conversations/:id 200s and returns messages for the owning creator', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
        listMessages: async () => [{ id: 'm1', body: 'hi' }],
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.messages.length, 1);
    });
  });

  test('POST /conversations/:id 400s on an empty body', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
      },
      [messagingPath]: { sendMessage: async () => { throw new Error('should not be called'); } },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID }, body: { body: '   ' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('POST /conversations/:id 201s and calls messaging.sendMessage as the creator', async () => {
    let calledWith = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
      },
      [messagingPath]: {
        sendMessage: async (conversation, senderType, body) => {
          calledWith = { conversation, senderType, body };
          return { id: 'm1', body, senderType };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID }, body: { body: 'hey there' },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(calledWith.senderType, 'creator');
      assert.equal(calledWith.body, 'hey there');
    });
  });

  test('POST /conversations/:id/block 200s and blocks the conversation', async () => {
    let blockedArg = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
        setConversationBlocked: async (id, blocked) => { blockedArg = blocked; return baseConversation({ blockedByCreator: blocked }); },
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id/block', {
        token: creatorToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(blockedArg, true);
    });
  });

  test('POST /conversations/:id 201s with an attachment and no body text', async () => {
    let calledWith = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
      },
      [messagingPath]: {
        sendMessage: async (conversation, senderType, body, attachmentBase64) => {
          calledWith = { senderType, body, attachmentBase64 };
          return { id: 'm3', body: '', senderType, hasAttachment: true };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID },
        body: { attachmentBase64: 'data:image/png;base64,aGVsbG8=' },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(calledWith.body, null);
      assert.equal(calledWith.attachmentBase64, 'data:image/png;base64,aGVsbG8=');
    });
  });

  test('POST /conversations/:id 400s when both body and attachment are missing', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
      },
      [messagingPath]: { sendMessage: async () => { throw new Error('should not be called'); } },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID }, body: {},
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('POST /conversations/:id 403s when the fan has blocked this thread', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation({ blockedByFan: true }),
      },
      [messagingPath]: {
        sendMessage: async (conversation) => {
          if (conversation.blockedByFan) {
            const err = new Error('This fan is not accepting messages from you right now.');
            err.status = 403;
            throw err;
          }
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id', {
        token: creatorToken(), params: { id: CONV_ID }, body: { body: 'hi' },
      });
      assert.equal(result.statusCode, 403);
    });
  });

  test('GET /conversations/:id/messages/:messageId/attachment 404s when there is no attachment', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
        getMessageAttachment: async () => null,
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations/:id/messages/:messageId/attachment', {
        token: creatorToken(), params: { id: CONV_ID, messageId: MSG_ID },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('GET /conversations/:id/messages/:messageId/attachment 404s when the attachment belongs to a different conversation', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
        getMessageAttachment: async () => ({ conversationId: 'some-other-conversation', data: Buffer.from('x'), mime: 'image/png' }),
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations/:id/messages/:messageId/attachment', {
        token: creatorToken(), params: { id: CONV_ID, messageId: MSG_ID },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('GET /conversations/:id/messages/:messageId/attachment 200s and streams the image for the owning creator', async () => {
    const imageBuf = Buffer.from('fake-png-bytes');
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
        getMessageAttachment: async () => ({ conversationId: CONV_ID, data: imageBuf, mime: 'image/png' }),
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/conversations/:id/messages/:messageId/attachment', {
        token: creatorToken(), params: { id: CONV_ID, messageId: MSG_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers['Content-Type'], 'image/png');
      assert.deepEqual(result.sentBody, imageBuf);
    });
  });

  test('POST /conversations/:id/report 400s with no reason', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
      },
      [messagingPath]: {
        reportConversation: async () => { const err = new Error('A reason is required to file a report.'); err.status = 400; throw err; },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id/report', {
        token: creatorToken(), params: { id: CONV_ID }, body: {},
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('POST /conversations/:id/report 201s and calls messaging.reportConversation as the creator', async () => {
    let calledWith = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getCreator: async () => ({ id: 'creator-1', username: 'alice' }),
        getConversationById: async () => baseConversation(),
      },
      [messagingPath]: {
        reportConversation: async (conversation, reporterType, reason, messageId) => {
          calledWith = { reporterType, reason, messageId };
          return { id: 'report-1', status: 'open' };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/conversations/:id/report', {
        token: creatorToken(), params: { id: CONV_ID }, body: { reason: 'Abusive language' },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(calledWith.reporterType, 'creator');
      assert.equal(calledWith.reason, 'Abusive language');
      assert.equal(calledWith.messageId, null);
    });
  });
});

describe('fan side', () => {
  test('POST /fan/start rejects a request with no token', async () => {
    await withStubbedMessagesRoutes({ [dbPath]: {}, [messagingPath]: {} }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/start', { body: { creatorUsername: 'alice' } });
      assert.equal(result.statusCode, 401);
    });
  });

  test('POST /fan/start 403s when the fan has never tipped this creator', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {},
      [messagingPath]: {
        startConversation: async () => {
          const err = new Error('You can message a creator after tipping them at least once.');
          err.status = 403;
          throw err;
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/start', {
        token: fanToken(), body: { creatorUsername: 'alice' },
      });
      assert.equal(result.statusCode, 403);
    });
  });

  test('POST /fan/start 200s and returns the conversation for an eligible fan', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: {},
      [messagingPath]: { startConversation: async () => baseConversation() },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/start', {
        token: fanToken(), body: { creatorUsername: 'alice' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.conversation.id, CONV_ID);
    });
  });

  test('GET /fan/conversations/:id 404s when the conversation belongs to a different fan', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: { getConversationById: async () => baseConversation({ fanId: 'someone-else' }) },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/fan/conversations/:id', {
        token: fanToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('POST /fan/conversations/:id 403s when the creator has blocked this thread', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: { getConversationById: async () => baseConversation({ blockedByCreator: true }) },
      [messagingPath]: {
        sendMessage: async (conversation) => {
          if (conversation.blockedByCreator) {
            const err = new Error('This creator is not accepting messages from you right now.');
            err.status = 403;
            throw err;
          }
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id', {
        token: fanToken(), params: { id: CONV_ID }, body: { body: 'hi!' },
      });
      assert.equal(result.statusCode, 403);
    });
  });

  test('POST /fan/conversations/:id 201s and calls messaging.sendMessage as the fan', async () => {
    let calledWith = null;
    await withStubbedMessagesRoutes({
      [dbPath]: { getConversationById: async () => baseConversation() },
      [messagingPath]: {
        sendMessage: async (conversation, senderType, body) => {
          calledWith = { conversation, senderType, body };
          return { id: 'm2', body, senderType };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id', {
        token: fanToken(), params: { id: CONV_ID }, body: { body: 'hi!' },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(calledWith.senderType, 'fan');
    });
  });

  test('POST /fan/conversations/:id/read marks the fan side read', async () => {
    let markedAs = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getConversationById: async () => baseConversation(),
        markConversationRead: async (id, readerType) => { markedAs = readerType; },
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id/read', {
        token: fanToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(markedAs, 'fan');
    });
  });

  test('POST /fan/conversations/:id/block 200s and sets blocked_by_fan', async () => {
    let blockedArg = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getConversationById: async () => baseConversation(),
        setConversationBlockedByFan: async (id, blocked) => { blockedArg = blocked; return baseConversation({ blockedByFan: blocked }); },
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id/block', {
        token: fanToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(blockedArg, true);
      assert.equal(result.jsonBody.conversation.blockedByFan, true);
    });
  });

  test('POST /fan/conversations/:id/unblock 200s and clears blocked_by_fan', async () => {
    let blockedArg = null;
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getConversationById: async () => baseConversation({ blockedByFan: true }),
        setConversationBlockedByFan: async (id, blocked) => { blockedArg = blocked; return baseConversation({ blockedByFan: blocked }); },
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id/unblock', {
        token: fanToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(blockedArg, false);
    });
  });

  test('POST /fan/conversations/:id/block 404s when the conversation belongs to a different fan', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: { getConversationById: async () => baseConversation({ fanId: 'someone-else' }) },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id/block', {
        token: fanToken(), params: { id: CONV_ID },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('GET /fan/conversations/:id/messages/:messageId/attachment 200s and streams the image for the owning fan', async () => {
    const imageBuf = Buffer.from('fake-jpeg-bytes');
    await withStubbedMessagesRoutes({
      [dbPath]: {
        getConversationById: async () => baseConversation(),
        getMessageAttachment: async () => ({ conversationId: CONV_ID, data: imageBuf, mime: 'image/jpeg' }),
      },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/fan/conversations/:id/messages/:messageId/attachment', {
        token: fanToken(), params: { id: CONV_ID, messageId: MSG_ID },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers['Content-Type'], 'image/jpeg');
      assert.deepEqual(result.sentBody, imageBuf);
    });
  });

  test('GET /fan/conversations/:id/messages/:messageId/attachment 404s when the conversation belongs to a different fan', async () => {
    await withStubbedMessagesRoutes({
      [dbPath]: { getConversationById: async () => baseConversation({ fanId: 'someone-else' }) },
      [messagingPath]: {},
    }, async router => {
      const result = await invokeRoute(router, 'GET', '/fan/conversations/:id/messages/:messageId/attachment', {
        token: fanToken(), params: { id: CONV_ID, messageId: MSG_ID },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('POST /fan/conversations/:id/report 201s and calls messaging.reportConversation as the fan', async () => {
    let calledWith = null;
    await withStubbedMessagesRoutes({
      [dbPath]: { getConversationById: async () => baseConversation() },
      [messagingPath]: {
        reportConversation: async (conversation, reporterType, reason, messageId) => {
          calledWith = { reporterType, reason, messageId };
          return { id: 'report-2', status: 'open' };
        },
      },
    }, async router => {
      const result = await invokeRoute(router, 'POST', '/fan/conversations/:id/report', {
        token: fanToken(), params: { id: CONV_ID }, body: { reason: 'Spam links', messageId: MSG_ID },
      });
      assert.equal(result.statusCode, 201);
      assert.equal(calledWith.reporterType, 'fan');
      assert.equal(calledWith.messageId, MSG_ID);
    });
  });
});
