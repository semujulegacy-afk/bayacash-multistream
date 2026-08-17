// tests/creatorAnalytics.test.js
//
// Covers services/creatorAnalytics.js — the creator-facing dashboard
// aggregation. This project has no DB-mocking harness, so services/db.js
// is substituted via require.cache before services/creatorAnalytics.js is
// loaded — same convention as tests/reconciliation.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const dbPath = require.resolve('../services/db');
const creatorAnalyticsPath = require.resolve('../services/creatorAnalytics');

function withStubbedAnalytics(dbStub, fn) {
  const savedTarget = require.cache[creatorAnalyticsPath];
  const savedDb = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: dbStub };
  delete require.cache[creatorAnalyticsPath];

  return Promise.resolve()
    .then(() => fn(require(creatorAnalyticsPath)))
    .finally(() => {
      if (savedDb) require.cache[dbPath] = savedDb; else delete require.cache[dbPath];
      if (savedTarget) require.cache[creatorAnalyticsPath] = savedTarget; else delete require.cache[creatorAnalyticsPath];
    });
}

function tx(overrides = {}) {
  return {
    status: 'success',
    creatorReceives: '10.00',
    totalCharged: '11.50',
    tipAmount: '11.00',
    giftId: null,
    giftName: null,
    payerEmail: null,
    payerName: null,
    paymentMethod: 'CARD',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

describe('generateCreatorMetrics — basic aggregation', () => {
  test('sums creatorReceives (not totalCharged) into totalEarned', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [
        tx({ creatorReceives: '10.00', totalCharged: '11.50' }),
        tx({ creatorReceives: '20.00', totalCharged: '23.00' }),
      ],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.equal(metrics.summary.totalEarned, '30.00');
      assert.equal(metrics.summary.totalFanSpend, '34.50');
      assert.equal(metrics.summary.tipCount, 2);
      assert.equal(metrics.summary.averageTip, '15.00');
    });
  });

  test('failed tips count toward the funnel but never toward earnings', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [
        tx({ status: 'success', creatorReceives: '5.00' }),
        tx({ status: 'failed', creatorReceives: '0' }),
        tx({ status: 'failed', creatorReceives: '0' }),
      ],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.equal(metrics.summary.totalEarned, '5.00');
      assert.equal(metrics.funnel.successfulTips, 1);
      assert.equal(metrics.funnel.failedTips, 2);
      assert.equal(metrics.funnel.totalAttempts, 3);
    });
  });

  test('an empty history returns zeroed-out metrics, not an error', () => {
    const stub = { listTransactionsForCreatorSince: async () => [] };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('newcreator', { days: 30 });
      assert.equal(metrics.summary.totalEarned, '0.00');
      assert.equal(metrics.summary.tipCount, 0);
      assert.equal(metrics.summary.uniqueSupporters, 0);
      assert.equal(metrics.bestDay, null);
      assert.equal(metrics.bestHourUtc, null);
      assert.deepEqual(metrics.topGifts, []);
      assert.deepEqual(metrics.topSupporters, []);
    });
  });
});

describe('generateCreatorMetrics — gift and supporter breakdowns', () => {
  test('groups by giftId and sorts top gifts by earnings descending', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [
        tx({ giftId: 'g1', giftName: 'Rose', creatorReceives: '2.00' }),
        tx({ giftId: 'g1', giftName: 'Rose', creatorReceives: '2.00' }),
        tx({ giftId: 'g2', giftName: 'Galaxy', creatorReceives: '50.00' }),
      ],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.equal(metrics.topGifts[0].giftId, 'g2');
      assert.equal(metrics.topGifts[0].earned, '50.00');
      assert.equal(metrics.topGifts[1].giftId, 'g1');
      assert.equal(metrics.topGifts[1].count, 2);
      assert.equal(metrics.topGifts[1].earned, '4.00');
    });
  });

  test('a tip with no giftId is not counted in topGifts at all', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [tx({ giftId: null })],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.deepEqual(metrics.topGifts, []);
    });
  });

  test('groups supporters by email, counts unique supporters correctly', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [
        tx({ payerEmail: 'a@example.com', creatorReceives: '5.00' }),
        tx({ payerEmail: 'a@example.com', creatorReceives: '5.00' }),
        tx({ payerEmail: 'b@example.com', creatorReceives: '100.00' }),
      ],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.equal(metrics.summary.uniqueSupporters, 2);
      assert.equal(metrics.topSupporters[0].earned, '100.00'); // top spender sorted first
      assert.equal(metrics.topSupporters[1].count, 2);
    });
  });

  test('fully anonymous tips (no email, no name) collapse into one bucket, not one-per-tip', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [
        tx({ payerEmail: null, payerName: null, creatorReceives: '5.00' }),
        tx({ payerEmail: null, payerName: null, creatorReceives: '5.00' }),
      ],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.equal(metrics.summary.uniqueSupporters, 1);
      assert.equal(metrics.topSupporters[0].displayName, 'Anonymous supporter');
      assert.equal(metrics.topSupporters[0].count, 2);
    });
  });
});

describe('generateCreatorMetrics — daily series and range clamping', () => {
  test('dailySeries has exactly `days` entries, zero-filled for quiet days', () => {
    const stub = { listTransactionsForCreatorSince: async () => [] };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 14 });
      assert.equal(metrics.dailySeries.length, 14);
      assert.ok(metrics.dailySeries.every(d => d.earned === '0.00' && d.count === 0));
    });
  });

  test('a tip today lands in the last bucket of the series', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [tx({ creatorReceives: '9.00', timestamp: new Date().toISOString() })],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      const todayKey = new Date().toISOString().slice(0, 10);
      const todayBucket = metrics.dailySeries.find(d => d.date === todayKey);
      assert.ok(todayBucket);
      assert.equal(todayBucket.earned, '9.00');
    });
  });

  test('days is clamped between 1 and 365', () => {
    const stub = { listTransactionsForCreatorSince: async () => [] };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const tooMany = await generateCreatorMetrics('alice', { days: 9999 });
      assert.equal(tooMany.rangeDays, 365);

      const zero = await generateCreatorMetrics('alice', { days: 0 });
      assert.equal(zero.rangeDays, 1);

      const negative = await generateCreatorMetrics('alice', { days: -5 });
      assert.equal(negative.rangeDays, 1);
    });
  });

  test('defaults to 30 days when no option is given', () => {
    const stub = { listTransactionsForCreatorSince: async () => [] };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice');
      assert.equal(metrics.rangeDays, 30);
      assert.equal(metrics.dailySeries.length, 30);
    });
  });
});

describe('generateCreatorMetrics — payment method breakdown', () => {
  test('groups earnings by paymentMethod', () => {
    const stub = {
      listTransactionsForCreatorSince: async () => [
        tx({ paymentMethod: 'MOBILE_MONEY', creatorReceives: '5.00' }),
        tx({ paymentMethod: 'MOBILE_MONEY', creatorReceives: '5.00' }),
        tx({ paymentMethod: 'CARD', creatorReceives: '20.00' }),
      ],
    };
    return withStubbedAnalytics(stub, async ({ generateCreatorMetrics }) => {
      const metrics = await generateCreatorMetrics('alice', { days: 7 });
      assert.equal(metrics.methodBreakdown.MOBILE_MONEY.count, 2);
      assert.equal(metrics.methodBreakdown.MOBILE_MONEY.earned, '10.00');
      assert.equal(metrics.methodBreakdown.CARD.earned, '20.00');
    });
  });
});
