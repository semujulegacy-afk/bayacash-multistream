// tests/messageBus.test.js
//
// Covers services/messageBus.js — the in-memory SSE pub/sub that pushes
// live message/block events to the creator dashboard and fan inbox
// (routes/messages.js subscribes, services/messaging.js and
// routes/messages.js's block/unblock handlers publish) and that
// server.js's graceful shutdown uses to end every open connection
// promptly on deploy. Same shape as tests/alertBus.test.js — see that
// file for why each test resets the module's in-memory state first.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const messageBusPath = require.resolve('../services/messageBus');

let messageBus;
beforeEach(() => {
  delete require.cache[messageBusPath];
  messageBus = require(messageBusPath);
});

function fakeRes() {
  const writes = [];
  return {
    writes,
    ended: false,
    write(data) { writes.push(data); },
    end() { this.ended = true; },
  };
}

describe('creator side', () => {
  test('a fresh username has no subscribers', () => {
    assert.equal(messageBus.creatorSubscriberCount('alice'), 0);
  });

  test('subscribeCreator() increments the count for that username only', () => {
    messageBus.subscribeCreator('alice', fakeRes());
    assert.equal(messageBus.creatorSubscriberCount('alice'), 1);
    assert.equal(messageBus.creatorSubscriberCount('bob'), 0);
  });

  test('publishToCreator() delivers a JSON-encoded SSE frame to every subscriber', () => {
    const res = fakeRes();
    messageBus.subscribeCreator('alice', res);
    messageBus.publishToCreator('alice', { type: 'message', conversationId: 'c1' });

    assert.equal(res.writes.length, 1);
    assert.equal(res.writes[0], `data: ${JSON.stringify({ type: 'message', conversationId: 'c1' })}\n\n`);
  });

  test('publishToCreator() never delivers to a different username\'s subscribers', () => {
    const res = fakeRes();
    messageBus.subscribeCreator('alice', res);
    messageBus.publishToCreator('bob', { type: 'message' });
    assert.equal(res.writes.length, 0);
  });

  test('publishToCreator() with no subscribers is a safe no-op', () => {
    assert.doesNotThrow(() => messageBus.publishToCreator('nobody-here', { type: 'message' }));
  });

  test('the returned unsubscribe function removes only that connection', () => {
    const resA = fakeRes();
    const resB = fakeRes();
    const unsubA = messageBus.subscribeCreator('alice', resA);
    messageBus.subscribeCreator('alice', resB);

    unsubA();
    assert.equal(messageBus.creatorSubscriberCount('alice'), 1);

    messageBus.publishToCreator('alice', { type: 'message' });
    assert.equal(resA.writes.length, 0);
    assert.equal(resB.writes.length, 1);
  });

  test('unsubscribing the last connection clears the username out entirely', () => {
    const res = fakeRes();
    const unsub = messageBus.subscribeCreator('alice', res);
    unsub();
    assert.equal(messageBus.creatorSubscriberCount('alice'), 0);
  });

  test('calling unsubscribe twice is safe', () => {
    const res = fakeRes();
    const unsub = messageBus.subscribeCreator('alice', res);
    unsub();
    assert.doesNotThrow(() => unsub());
  });

  test('a dead connection (write throws) is skipped without affecting other subscribers', () => {
    const dead = { write() { throw new Error('client gone'); }, end() {} };
    const alive = fakeRes();
    messageBus.subscribeCreator('alice', dead);
    messageBus.subscribeCreator('alice', alive);

    assert.doesNotThrow(() => messageBus.publishToCreator('alice', { type: 'message' }));
    assert.equal(alive.writes.length, 1);
  });
});

describe('fan side', () => {
  test('subscribeFan() / publishToFan() are keyed independently of the creator maps', () => {
    const creatorRes = fakeRes();
    const fanRes = fakeRes();
    messageBus.subscribeCreator('alice', creatorRes);
    messageBus.subscribeFan('fan-1', fanRes);

    messageBus.publishToFan('fan-1', { type: 'message' });
    assert.equal(fanRes.writes.length, 1);
    assert.equal(creatorRes.writes.length, 0, 'a fan publish must never reach a creator subscriber');
  });

  test('a fan id and a creator username with the same string value never collide', () => {
    const creatorRes = fakeRes();
    const fanRes = fakeRes();
    messageBus.subscribeCreator('shared-id', creatorRes);
    messageBus.subscribeFan('shared-id', fanRes);

    messageBus.publishToFan('shared-id', { type: 'blocked' });
    assert.equal(fanRes.writes.length, 1);
    assert.equal(creatorRes.writes.length, 0);
  });

  test('fanSubscriberCount() tracks fan subscriptions', () => {
    assert.equal(messageBus.fanSubscriberCount('fan-1'), 0);
    messageBus.subscribeFan('fan-1', fakeRes());
    assert.equal(messageBus.fanSubscriberCount('fan-1'), 1);
  });
});

describe('closeAllConnections()', () => {
  test('ends every open connection across both creator and fan subscribers', () => {
    const resA = fakeRes();
    const resB = fakeRes();
    messageBus.subscribeCreator('alice', resA);
    messageBus.subscribeFan('fan-1', resB);

    const count = messageBus.closeAllConnections();

    assert.equal(count, 2);
    assert.equal(resA.ended, true);
    assert.equal(resB.ended, true);
  });

  test('clears the subscriber maps so a later publish reaches nobody', () => {
    const res = fakeRes();
    messageBus.subscribeCreator('alice', res);
    messageBus.closeAllConnections();

    assert.equal(messageBus.creatorSubscriberCount('alice'), 0);
    messageBus.publishToCreator('alice', { type: 'message' });
    assert.equal(res.writes.length, 0);
  });

  test('is a safe no-op with nothing subscribed', () => {
    assert.equal(messageBus.closeAllConnections(), 0);
  });

  test('a connection whose end() throws is still counted correctly for the others', () => {
    const broken = { write() {}, end() { throw new Error('already gone'); } };
    const fine = fakeRes();
    messageBus.subscribeCreator('alice', broken);
    messageBus.subscribeCreator('bob', fine);

    const count = messageBus.closeAllConnections();
    assert.equal(count, 1);
    assert.equal(fine.ended, true);
  });
});
