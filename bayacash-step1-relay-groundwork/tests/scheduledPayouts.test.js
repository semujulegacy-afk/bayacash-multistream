// tests/scheduledPayouts.test.js
//
// Tests the pure-logic pieces of services/scheduledPayouts.js that don't
// need a real Postgres connection: cadence date math. The full run
// orchestration (runScheduleOnce) reuses the same insert-tx →
// debit-under-lock → disburse → never-reverse-on-ledger-failure discipline
// as routes/payouts.js POST /withdraw, already covered against a real DB
// elsewhere in this suite — not duplicated here.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { addCadence } = require('../services/scheduledPayouts');

describe('addCadence', () => {
  test('weekly adds 7 days', () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const next = addCadence(start, 'weekly');
    assert.equal(next.toISOString(), '2026-01-08T00:00:00.000Z');
  });

  test('biweekly adds 14 days', () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const next = addCadence(start, 'biweekly');
    assert.equal(next.toISOString(), '2026-01-15T00:00:00.000Z');
  });

  test('monthly adds a calendar month', () => {
    const start = new Date('2026-01-15T00:00:00Z');
    const next = addCadence(start, 'monthly');
    assert.equal(next.toISOString(), '2026-02-15T00:00:00.000Z');
  });

  test('monthly correctly rolls over a year boundary', () => {
    const start = new Date('2026-12-15T00:00:00Z');
    const next = addCadence(start, 'monthly');
    assert.equal(next.toISOString(), '2027-01-15T00:00:00.000Z');
  });

  test('does not mutate the input date', () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const originalTime = start.getTime();
    addCadence(start, 'weekly');
    assert.equal(start.getTime(), originalTime);
  });
});
