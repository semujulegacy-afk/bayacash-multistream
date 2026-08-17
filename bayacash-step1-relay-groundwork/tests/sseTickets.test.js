// tests/sseTickets.test.js
//
// Covers services/sseTickets.js — the one-time, short-lived tickets that
// authenticate the messaging SSE endpoints in routes/messages.js (native
// EventSource can't send an Authorization header, so a plain JWT can't be
// used directly — see that file's header comment for the full reasoning).
//
// Uses node:test's built-in fake timers to control TTL expiry
// deterministically rather than sleeping in real time.

const { test, describe, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const sseTicketsPath = require.resolve('../services/sseTickets');

let sseTickets;
beforeEach(() => {
  delete require.cache[sseTicketsPath];
  sseTickets = require(sseTicketsPath);
  mock.timers.enable({ apis: ['setInterval', 'Date'] });
});

afterEach(() => {
  mock.timers.reset();
});

describe('issueTicket() / consumeTicket()', () => {
  test('a freshly issued ticket is consumable for the matching kind and identity', () => {
    const ticket = sseTickets.issueTicket('creator', 'alice');
    assert.equal(sseTickets.consumeTicket('creator', ticket), 'alice');
  });

  test('two issued tickets are distinct strings', () => {
    const a = sseTickets.issueTicket('creator', 'alice');
    const b = sseTickets.issueTicket('creator', 'alice');
    assert.notEqual(a, b);
  });

  test('a ticket is single-use — consuming it twice fails the second time', () => {
    const ticket = sseTickets.issueTicket('fan', 'fan-1');
    assert.equal(sseTickets.consumeTicket('fan', ticket), 'fan-1');
    assert.equal(sseTickets.consumeTicket('fan', ticket), null);
  });

  test('consuming with the wrong kind fails, and also burns the ticket', () => {
    const ticket = sseTickets.issueTicket('creator', 'alice');
    assert.equal(sseTickets.consumeTicket('fan', ticket), null);
    // Single-use regardless of outcome — a mismatched-kind attempt still
    // consumes it, so a leaked ticket can't be probed against both kinds.
    assert.equal(sseTickets.consumeTicket('creator', ticket), null);
  });

  test('an unknown ticket value returns null', () => {
    assert.equal(sseTickets.consumeTicket('creator', 'not-a-real-ticket'), null);
  });

  test('a falsy ticket value returns null without touching the store', () => {
    assert.equal(sseTickets.consumeTicket('creator', ''), null);
    assert.equal(sseTickets.consumeTicket('creator', undefined), null);
    assert.equal(sseTickets.consumeTicket('creator', null), null);
  });

  test('creator and fan tickets never satisfy each other even with identical identity strings', () => {
    const creatorTicket = sseTickets.issueTicket('creator', 'shared-id');
    assert.equal(sseTickets.consumeTicket('fan', creatorTicket), null);
  });
});

describe('expiry', () => {
  test('a ticket consumed after its 30s TTL is rejected', (t) => {
    const ticket = sseTickets.issueTicket('creator', 'alice');
    mock.timers.tick(30_001);
    assert.equal(sseTickets.consumeTicket('creator', ticket), null);
  });

  test('a ticket consumed just under the TTL still works', (t) => {
    const ticket = sseTickets.issueTicket('creator', 'alice');
    mock.timers.tick(29_000);
    assert.equal(sseTickets.consumeTicket('creator', ticket), 'alice');
  });
});

describe('ticketCount()', () => {
  test('reflects issued-but-not-yet-consumed tickets', () => {
    assert.equal(sseTickets.ticketCount(), 0);
    sseTickets.issueTicket('creator', 'alice');
    sseTickets.issueTicket('fan', 'fan-1');
    assert.equal(sseTickets.ticketCount(), 2);
  });

  test('drops by one on consume', () => {
    const ticket = sseTickets.issueTicket('creator', 'alice');
    sseTickets.consumeTicket('creator', ticket);
    assert.equal(sseTickets.ticketCount(), 0);
  });

  test('the periodic sweep clears an issued-but-never-consumed ticket after TTL', (t) => {
    sseTickets.issueTicket('creator', 'alice');
    assert.equal(sseTickets.ticketCount(), 1);
    // Sweep runs on the same interval as the TTL — advance one full cycle.
    mock.timers.tick(30_001);
    assert.equal(sseTickets.ticketCount(), 0);
  });
});
