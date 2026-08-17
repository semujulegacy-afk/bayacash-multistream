// tests/payoutStatement.test.js
//
// Covers services/payoutStatement.js (pure aggregation — no DB, tested
// directly against fixture transactions) and GET /api/payouts/statement/:username
// in routes/payouts.js (services/db.js substituted via require.cache, real
// JWTs signed with the test secret so the full verifyToken middleware chain
// is actually exercised — same harness as tests/creatorProfile.test.js).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const {
  generateStatement,
  resolvePeriod,
  statementToCsv,
  statementToPdf,
  monthToRange,
  parseDateOnly,
} = require('../services/payoutStatement');

// ═══════════════════════════════════════════════════════════════════════════
// Pure aggregation / period-resolution tests — no DB, no Express involved.
// ═══════════════════════════════════════════════════════════════════════════

function tx(overrides = {}) {
  return {
    transactionId: 'tx_1',
    type: 'tip',
    status: 'success',
    tipAmount: '10.00',
    networkFee: '0.30',
    platformFee: '1.20',
    creatorReceives: '8.50',
    currency: 'USD',
    timestamp: new Date().toISOString(),
    cryptoCoin: null,
    ...overrides,
  };
}

describe('monthToRange / parseDateOnly', () => {
  test('monthToRange resolves a calendar month to a [start, end) UTC range', () => {
    const range = monthToRange('2026-02');
    assert.equal(range.start.toISOString(), '2026-02-01T00:00:00.000Z');
    assert.equal(range.end.toISOString(), '2026-03-01T00:00:00.000Z');
  });

  test('monthToRange returns null for malformed input', () => {
    assert.equal(monthToRange('2026-2'), null);
    assert.equal(monthToRange('not-a-month'), null);
    assert.equal(monthToRange('2026-13'), null);
  });

  test('parseDateOnly parses YYYY-MM-DD and rejects other formats', () => {
    const d = parseDateOnly('2026-07-04');
    assert.equal(d.toISOString(), '2026-07-04T00:00:00.000Z');
    assert.equal(parseDateOnly('07/04/2026'), null);
  });
});

describe('resolvePeriod', () => {
  test('month takes precedence and returns the month as the label', () => {
    const period = resolvePeriod({ month: '2026-05' });
    assert.equal(period.label, '2026-05');
    assert.equal(period.start.toISOString(), '2026-05-01T00:00:00.000Z');
    assert.equal(period.end.toISOString(), '2026-06-01T00:00:00.000Z');
  });

  test('rejects an invalid month', () => {
    const period = resolvePeriod({ month: 'banana' });
    assert.ok(period.error);
  });

  test('from/to defines an inclusive range ending at the start of the next day', () => {
    const period = resolvePeriod({ from: '2026-01-01', to: '2026-01-31' });
    assert.equal(period.start.toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(period.end.toISOString(), '2026-02-01T00:00:00.000Z');
    assert.equal(period.label, '2026-01-01 to 2026-01-31');
  });

  test('rejects from without to and vice versa', () => {
    assert.ok(resolvePeriod({ from: '2026-01-01' }).error);
    assert.ok(resolvePeriod({ to: '2026-01-31' }).error);
  });

  test('rejects to before from', () => {
    const period = resolvePeriod({ from: '2026-02-01', to: '2026-01-01' });
    assert.ok(period.error);
  });

  test('rejects a range over the 366-day cap', () => {
    const period = resolvePeriod({ from: '2020-01-01', to: '2026-01-01' });
    assert.ok(period.error);
    assert.match(period.error, /366/);
  });

  test('defaults to the most recently completed calendar month when nothing is given', () => {
    const now = new Date();
    const period = resolvePeriod({});
    const expectedMonthIndex = (now.getUTCMonth() - 1 + 12) % 12;
    assert.equal(period.start.getUTCDate(), 1);
    assert.equal(period.start.getUTCMonth(), expectedMonthIndex);
    // The default period must never include "now" — it's always fully in the past.
    assert.ok(period.end.getTime() <= Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  });
});

describe('generateStatement — aggregation', () => {
  const period = { start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-04-01T00:00:00Z'), label: '2026-03' };

  test('sums gross tips, fees, and net earnings from successful tips only', () => {
    const transactions = [
      tx({ transactionId: 't1', tipAmount: '10.00', networkFee: '0.30', platformFee: '1.20', creatorReceives: '8.50', timestamp: '2026-03-05T00:00:00Z' }),
      tx({ transactionId: 't2', tipAmount: '20.00', networkFee: '0.60', platformFee: '2.40', creatorReceives: '17.00', timestamp: '2026-03-10T00:00:00Z' }),
      tx({ transactionId: 't3', status: 'failed', tipAmount: '5.00', timestamp: '2026-03-11T00:00:00Z' }),
    ];
    const statement = generateStatement(transactions, { username: 'alice', currency: 'USD', ...period });

    assert.equal(statement.earnings.tipCount, 2);
    assert.equal(statement.earnings.nonSuccessfulTipCount, 1);
    assert.equal(statement.earnings.grossTipAmount, '30.00');
    assert.equal(statement.earnings.networkFee, '0.90');
    assert.equal(statement.earnings.platformFee, '3.60');
    assert.equal(statement.earnings.netEarnings, '25.50');
  });

  test('sums withdrawals separately from tips and computes net movement', () => {
    const transactions = [
      tx({ transactionId: 't1', tipAmount: '100.00', creatorReceives: '88.00', timestamp: '2026-03-02T00:00:00Z' }),
      tx({
        transactionId: 'w1', type: 'withdrawal', withdrawAmount: '50.00', providerFee: '1.50',
        creatorReceives: '48.50', timestamp: '2026-03-15T00:00:00Z',
      }),
    ];
    const statement = generateStatement(transactions, { username: 'alice', currency: 'USD', ...period });

    assert.equal(statement.withdrawals.count, 1);
    assert.equal(statement.withdrawals.grossWithdrawn, '50.00');
    assert.equal(statement.withdrawals.providerFee, '1.50');
    assert.equal(statement.withdrawals.netPaidOut, '48.50');
    // netEarnings (88.00) - grossWithdrawn (50.00) = 38.00
    assert.equal(statement.netMovementForPeriod, '38.00');
  });

  test('excludes transactions outside the requested period', () => {
    const transactions = [
      tx({ transactionId: 'in', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-15T00:00:00Z' }),
      tx({ transactionId: 'before', tipAmount: '999.00', creatorReceives: '900.00', timestamp: '2026-02-28T23:59:59Z' }),
      tx({ transactionId: 'after', tipAmount: '999.00', creatorReceives: '900.00', timestamp: '2026-04-01T00:00:00Z' }),
    ];
    const statement = generateStatement(transactions, { username: 'alice', currency: 'USD', ...period });

    assert.equal(statement.earnings.tipCount, 1);
    assert.equal(statement.earnings.netEarnings, '8.50');
    assert.equal(statement.lineItems.length, 1);
    assert.equal(statement.lineItems[0].transactionId, 'in');
  });

  test('excludes crypto transactions even if in range and type=tip', () => {
    const transactions = [
      tx({ transactionId: 'fiat', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-05T00:00:00Z' }),
      tx({ transactionId: 'crypto', tipAmount: '10.00', creatorReceives: '8.50', cryptoCoin: 'btc', timestamp: '2026-03-06T00:00:00Z' }),
    ];
    const statement = generateStatement(transactions, { username: 'alice', currency: 'USD', ...period });

    assert.equal(statement.earnings.tipCount, 1);
    assert.equal(statement.lineItems.length, 1);
    assert.equal(statement.lineItems[0].transactionId, 'fiat');
  });

  test('line items are sorted oldest to newest and labeled by type', () => {
    const transactions = [
      tx({ transactionId: 'later', tipAmount: '5.00', creatorReceives: '4.00', timestamp: '2026-03-20T00:00:00Z', giftName: 'Coffee' }),
      tx({ transactionId: 'earlier', tipAmount: '5.00', creatorReceives: '4.00', timestamp: '2026-03-02T00:00:00Z', payerName: 'Sam' }),
    ];
    const statement = generateStatement(transactions, { username: 'alice', currency: 'USD', ...period });

    assert.deepEqual(statement.lineItems.map((i) => i.transactionId), ['earlier', 'later']);
    assert.equal(statement.lineItems[0].description, 'Tip from Sam');
    assert.equal(statement.lineItems[1].description, 'Gift: Coffee');
  });

  test('returns zeroed totals for a period with no activity, not an error', () => {
    const statement = generateStatement([], { username: 'alice', currency: 'USD', ...period });
    assert.equal(statement.earnings.tipCount, 0);
    assert.equal(statement.earnings.netEarnings, '0.00');
    assert.equal(statement.withdrawals.count, 0);
    assert.equal(statement.netMovementForPeriod, '0.00');
    assert.deepEqual(statement.lineItems, []);
  });

  test('period.to is the last inclusive calendar day, not the exclusive end', () => {
    const statement = generateStatement([], { username: 'alice', currency: 'USD', ...period });
    assert.equal(statement.period.from, '2026-03-01');
    assert.equal(statement.period.to, '2026-03-31');
  });
});

describe('statementToCsv', () => {
  test('produces a header block, summary, and one row per line item', () => {
    const statement = generateStatement(
      [tx({ transactionId: 't1', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-05T00:00:00Z' })],
      { username: 'alice', currency: 'USD', start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-04-01T00:00:00Z'), label: '2026-03' }
    );
    const csv = statementToCsv(statement);
    assert.match(csv, /BayaCash payout statement/);
    assert.match(csv, /Creator,alice/);
    assert.match(csv, /t1/);
  });

  test('quotes fields containing commas', () => {
    const statement = generateStatement(
      [tx({ transactionId: 't1', tipAmount: '10.00', creatorReceives: '8.50', payerName: 'Smith, Jane', timestamp: '2026-03-05T00:00:00Z' })],
      { username: 'alice', currency: 'USD', start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-04-01T00:00:00Z'), label: '2026-03' }
    );
    const csv = statementToCsv(statement);
    assert.match(csv, /"Tip from Smith, Jane"/);
  });
});

describe('statementToPdf', () => {
  test('produces a valid PDF buffer', async () => {
    const statement = generateStatement(
      [tx({ transactionId: 't1', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-05T00:00:00Z' })],
      { username: 'alice', currency: 'USD', start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-04-01T00:00:00Z'), label: '2026-03' }
    );
    const pdf = await statementToPdf(statement);
    assert.ok(Buffer.isBuffer(pdf));
    assert.equal(pdf.slice(0, 4).toString(), '%PDF');
    assert.ok(pdf.length > 100);
  });

  test('handles an empty statement (no line items) without throwing', async () => {
    const statement = generateStatement([], { username: 'alice', currency: 'USD', start: new Date('2026-03-01T00:00:00Z'), end: new Date('2026-04-01T00:00:00Z'), label: '2026-03' });
    const pdf = await statementToPdf(statement);
    assert.ok(Buffer.isBuffer(pdf));
    assert.equal(pdf.slice(0, 4).toString(), '%PDF');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Route tests — GET /api/payouts/statement/:username
// ═══════════════════════════════════════════════════════════════════════════

const dbPath = require.resolve('../services/db');
const payoutsRoutePath = require.resolve('../routes/payouts');

function withStubbedPayoutsRoutes(overrides, fn) {
  const targets = [payoutsRoutePath];
  const savedTargets = targets.map((p) => require.cache[p]);
  const saved = {};
  for (const p of Object.keys(overrides)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: overrides[p] };
  }
  for (const p of targets) delete require.cache[p];

  return Promise.resolve()
    .then(() => fn(require(payoutsRoutePath)))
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

async function invokeRoute(router, method, path, { token, params = {}, query = {}, body = {} } = {}) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]);
  if (!layer) throw new Error(`No ${method} ${path} route registered`);

  const req = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    params,
    query,
    body,
    ip: '127.0.0.1',
  };
  let statusCode = 200;
  let jsonBody = null;
  let sentBody = null;
  const headers = {};
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  const res = {
    status(code) { statusCode = code; return this; },
    json(b) { jsonBody = b; resolveDone(); return this; },
    send(b) { sentBody = b; resolveDone(); return this; },
    setHeader(k, v) { headers[k] = v; return this; },
  };

  const handlers = layer.route.stack.map((l) => l.handle);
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

function baseCreator(overrides = {}) {
  return { username: 'alice', currency: 'USD', ...overrides };
}

describe('GET /api/payouts/statement/:username', () => {
  test('rejects a request with no token', async () => {
    await withStubbedPayoutsRoutes({ [dbPath]: {} }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        params: { username: 'alice' },
      });
      assert.equal(result.statusCode, 401);
    });
  });

  test("rejects a token whose username doesn't match the requested account", async () => {
    await withStubbedPayoutsRoutes({ [dbPath]: {} }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'bob' },
      });
      assert.equal(result.statusCode, 403);
    });
  });

  test('404s when the creator does not exist', async () => {
    await withStubbedPayoutsRoutes({ [dbPath]: { getCreator: async () => null } }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'alice' },
      });
      assert.equal(result.statusCode, 404);
    });
  });

  test('400s on an invalid month', async () => {
    await withStubbedPayoutsRoutes({ [dbPath]: { getCreator: async () => baseCreator() } }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'alice' },
        query: { month: 'not-a-month' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('400s on an unsupported format', async () => {
    await withStubbedPayoutsRoutes({ [dbPath]: { getCreator: async () => baseCreator() } }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'alice' },
        query: { format: 'xml' },
      });
      assert.equal(result.statusCode, 400);
    });
  });

  test('returns a PDF when format=pdf is requested', async () => {
    await withStubbedPayoutsRoutes({
      [dbPath]: {
        getCreator: async () => baseCreator(),
        listTransactionsForCreator: async () => [
          tx({ transactionId: 't1', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-05T00:00:00Z' }),
        ],
      },
    }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'alice' },
        query: { month: '2026-03', format: 'pdf' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers['Content-Type'], 'application/pdf');
    });
  });

  test('returns a JSON statement scoped to the requested month', async () => {
    const transactions = [
      tx({ transactionId: 't1', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-10T00:00:00Z' }),
      tx({ transactionId: 't2', tipAmount: '999.00', creatorReceives: '900.00', timestamp: '2026-04-01T00:00:00Z' }), // outside requested month
    ];
    await withStubbedPayoutsRoutes({
      [dbPath]: {
        getCreator: async () => baseCreator(),
        listTransactionsForCreator: async () => transactions,
      },
    }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'alice' },
        query: { month: '2026-03' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody.success, true);
      assert.equal(result.jsonBody.statement.period.label, '2026-03');
      assert.equal(result.jsonBody.statement.earnings.tipCount, 1);
      assert.equal(result.jsonBody.statement.earnings.netEarnings, '8.50');
    });
  });

  test('format=csv returns a CSV attachment instead of JSON', async () => {
    const transactions = [
      tx({ transactionId: 't1', tipAmount: '10.00', creatorReceives: '8.50', timestamp: '2026-03-10T00:00:00Z' }),
    ];
    await withStubbedPayoutsRoutes({
      [dbPath]: {
        getCreator: async () => baseCreator(),
        listTransactionsForCreator: async () => transactions,
      },
    }, async (router) => {
      const result = await invokeRoute(router, 'GET', '/statement/:username', {
        token: creatorToken('alice'),
        params: { username: 'alice' },
        query: { month: '2026-03', format: 'csv' },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.jsonBody, null);
      assert.match(result.sentBody, /BayaCash payout statement/);
      assert.equal(result.headers['Content-Type'], 'text/csv; charset=utf-8');
      assert.match(result.headers['Content-Disposition'], /attachment; filename="bayacash-statement-alice-2026-03\.csv"/);
    });
  });
});
