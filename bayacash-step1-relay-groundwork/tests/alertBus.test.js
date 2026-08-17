// tests/alertBus.test.js
//
// Covers services/alertBus.js — the in-memory SSE pub/sub that pushes live
// "tip just landed" alerts to OBS overlay widgets (routes/overlay.js
// subscribes, routes/webhooks.js publishes after a tip is credited) and
// that server.js's graceful shutdown uses to end every open overlay
// connection promptly on deploy (see DEPLOY_SAFETY.md).
//
// Pure in-memory module, no DB/network involved — each test requires a
// fresh copy via require.cache deletion first, since the module keeps its
// subscriber state in a module-level Map that would otherwise leak between
// tests.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const alertBusPath = require.resolve('../services/alertBus');

let alertBus;
beforeEach(() => {
  delete require.cache[alertBusPath];
  alertBus = require(alertBusPath);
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

describe('subscribe() / subscriberCount()', () => {
  test('a fresh username has no subscribers', () => {
    assert.equal(alertBus.subscriberCount('alice'), 0);
  });

  test('subscribing increments the count for that username only', () => {
    alertBus.subscribe('alice', fakeRes());
    assert.equal(alertBus.subscriberCount('alice'), 1);
    assert.equal(alertBus.subscriberCount('bob'), 0);
  });

  test('multiple subscribers to the same username all count', () => {
    alertBus.subscribe('alice', fakeRes());
    alertBus.subscribe('alice', fakeRes());
    assert.equal(alertBus.subscriberCount('alice'), 2);
  });

  test('the returned unsubscribe function removes only that connection', () => {
    const resA = fakeRes();
    const resB = fakeRes();
    const unsubA = alertBus.subscribe('alice', resA);
    alertBus.subscribe('alice', resB);

    unsubA();
    assert.equal(alertBus.subscriberCount('alice'), 1);

    alertBus.publish('alice', { amount: 5 });
    assert.equal(resA.writes.length, 0, 'unsubscribed connection should not receive further alerts');
    assert.equal(resB.writes.length, 1);
  });

  test('unsubscribing the last connection for a username clears it out entirely', () => {
    const res = fakeRes();
    const unsub = alertBus.subscribe('alice', res);
    unsub();
    assert.equal(alertBus.subscriberCount('alice'), 0);
  });

  test('calling unsubscribe twice is safe (no-op the second time)', () => {
    const res = fakeRes();
    const unsub = alertBus.subscribe('alice', res);
    unsub();
    assert.doesNotThrow(() => unsub());
    assert.equal(alertBus.subscriberCount('alice'), 0);
  });

  test('unsubscribing a username with no subscribers at all is safe', () => {
    // subscribe/unsubscribe once to get a real unsubscribe fn, then drop the
    // map entry out from under it isn't directly possible from the public
    // API — instead just confirm double-unsubscribe (above) and an
    // unrelated username produce no error via publish on an empty map.
    assert.doesNotThrow(() => alertBus.publish('nobody-here', { amount: 1 }));
  });
});

describe('publish()', () => {
  test('delivers a JSON-encoded SSE "data:" frame to every subscriber for that username', () => {
    const res = fakeRes();
    alertBus.subscribe('alice', res);
    alertBus.publish('alice', { amount: '5.00', currency: 'USD', txId: 'tx_1' });

    assert.equal(res.writes.length, 1);
    assert.equal(res.writes[0], `data: ${JSON.stringify({ amount: '5.00', currency: 'USD', txId: 'tx_1' })}\n\n`);
  });

  test('never delivers to a different username\'s subscribers', () => {
    const aliceRes = fakeRes();
    const bobRes = fakeRes();
    alertBus.subscribe('alice', aliceRes);
    alertBus.subscribe('bob', bobRes);

    alertBus.publish('alice', { amount: 1 });

    assert.equal(aliceRes.writes.length, 1);
    assert.equal(bobRes.writes.length, 0);
  });

  test('publishing with nobody subscribed is a safe no-op', () => {
    assert.doesNotThrow(() => alertBus.publish('ghost-town', { amount: 1 }));
  });

  test('a dead connection whose write() throws is skipped without throwing, and does not stop delivery to the other live connections', () => {
    const dead = {
      write() { throw new Error('socket hang up'); },
    };
    const alive = fakeRes();

    alertBus.subscribe('alice', dead);
    alertBus.subscribe('alice', alive);

    assert.doesNotThrow(() => alertBus.publish('alice', { amount: 1 }));
    assert.equal(alive.writes.length, 1, 'the live connection must still receive the alert even though a sibling connection threw');
  });
});

describe('closeAllConnections()', () => {
  test('ends every open connection across every username', () => {
    const res1 = fakeRes();
    const res2 = fakeRes();
    const res3 = fakeRes();
    alertBus.subscribe('alice', res1);
    alertBus.subscribe('alice', res2);
    alertBus.subscribe('bob', res3);

    const count = alertBus.closeAllConnections();

    assert.equal(count, 3);
    assert.equal(res1.ended, true);
    assert.equal(res2.ended, true);
    assert.equal(res3.ended, true);
  });

  test('clears the subscriber map — subsequent publishes reach nobody', () => {
    alertBus.subscribe('alice', fakeRes());
    alertBus.closeAllConnections();

    assert.equal(alertBus.subscriberCount('alice'), 0);
    assert.doesNotThrow(() => alertBus.publish('alice', { amount: 1 }));
  });

  test('a connection whose end() throws does not stop the rest from being closed, and is not counted', () => {
    const broken = { end() { throw new Error('already destroyed'); } };
    const fine = fakeRes();
    alertBus.subscribe('alice', broken);
    alertBus.subscribe('alice', fine);

    const count = alertBus.closeAllConnections();

    assert.equal(fine.ended, true);
    assert.equal(count, 1, 'only the successfully-ended connection should be counted');
    assert.equal(alertBus.subscriberCount('alice'), 0, 'the map is cleared regardless of individual end() failures');
  });

  test('returns 0 when nothing was ever subscribed', () => {
    assert.equal(alertBus.closeAllConnections(), 0);
  });
});
