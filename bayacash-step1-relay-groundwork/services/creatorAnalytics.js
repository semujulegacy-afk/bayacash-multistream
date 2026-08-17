// services/creatorAnalytics.js
//
// Creator-facing analytics — "how am I doing" for a single creator, scoped
// entirely to their own transactions. This is deliberately a SEPARATE file
// from services/analytics.js, not an extension of it: that file computes
// platform-wide totals across every creator for the admin dashboard, and
// mixing a per-creator code path into it risks a future edit accidentally
// leaking one creator's numbers into another's (or vice versa) through a
// shared accumulator. Keeping them apart means a creator-scoped query bug
// can never become a data-isolation bug.
//
// Field names match db.js's rowToTransaction() shape, same convention
// services/analytics.js uses:
//   tx.totalCharged     — what the fan paid (tip + network fee)
//   tx.creatorReceives  — creator's 88% share (what actually matters here)
//   tx.giftId/giftName  — set when the fan picked a catalog gift, else null
//   tx.payerEmail/payerName — set unless the fan tipped fully anonymously
//   tx.provider / tx.paymentMethod — which rail the tip came through

const db      = require('./db');
const Decimal = require('decimal.js');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Compiles a creator's own performance metrics over a trailing window.
 * Reads only that creator's transactions — never touches another
 * creator's data, never requires platform-wide access.
 *
 * @param {string} username
 * @param {{days?: number}} [opts] - trailing window size, default 30, capped at 365
 * @returns {Promise<object>} metrics scoped to this creator
 */
async function generateCreatorMetrics(username, { days = 30 } = {}) {
  const requestedDays = Number.isFinite(Number(days)) ? Number(days) : 30;
  const rangeDays = Math.min(Math.max(requestedDays, 1), 365);
  const sinceMs = rangeDays * DAY_MS;

  const transactions = await db.listTransactionsForCreatorSince(username, sinceMs, { type: 'tip' });

  // ── Accumulators ──────────────────────────────────────────────────────────
  let totalEarned    = new Decimal(0); // sum of creatorReceives — this creator's actual take-home
  let totalFanSpend   = new Decimal(0); // sum of totalCharged — what fans paid in gross (context, not the creator's number)
  let successCount    = 0;
  let failedCount     = 0;

  // Daily series, oldest → newest, for charting. Pre-seed every day in the
  // range with zero so a quiet day shows as a real gap, not a missing point.
  const dailyMap = new Map(); // 'YYYY-MM-DD' -> { earned, count }
  for (let i = rangeDays - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * DAY_MS);
    const key = d.toISOString().slice(0, 10);
    dailyMap.set(key, { date: key, earned: new Decimal(0), count: 0 });
  }

  const giftStats     = {}; // { giftId: { name, count, earned } }
  const supporterStats = {}; // keyed by payerEmail (falls back to payerName, else 'anonymous')
  const methodStats   = {}; // { paymentMethod: { count, earned } }
  const hourCounts    = new Array(24).fill(0); // which hour of the day tips tend to land, creator's own local framing left to the frontend

  for (const tx of transactions) {
    if (tx.status !== 'success') {
      if (tx.status === 'failed') failedCount++;
      continue;
    }
    successCount++;

    const earned = new Decimal(tx.creatorReceives || 0);
    const charged = new Decimal(tx.totalCharged || tx.tipAmount || 0);
    totalEarned   = totalEarned.plus(earned);
    totalFanSpend = totalFanSpend.plus(charged);

    // Daily bucket
    const dayKey = new Date(tx.timestamp).toISOString().slice(0, 10);
    if (dailyMap.has(dayKey)) {
      const bucket = dailyMap.get(dayKey);
      bucket.earned = bucket.earned.plus(earned);
      bucket.count++;
    }

    // Hour-of-day bucket (UTC — frontend can shift for display if desired)
    const hour = new Date(tx.timestamp).getUTCHours();
    hourCounts[hour]++;

    // Gift breakdown — only tips that used the gift catalog carry a giftId
    if (tx.giftId) {
      if (!giftStats[tx.giftId]) {
        giftStats[tx.giftId] = { giftId: tx.giftId, giftName: tx.giftName || tx.giftId, count: 0, earned: new Decimal(0) };
      }
      giftStats[tx.giftId].count++;
      giftStats[tx.giftId].earned = giftStats[tx.giftId].earned.plus(earned);
    }

    // Supporter breakdown — groups by email when given (the stable
    // identifier), falling back to name, then 'anonymous'. A guest fan who
    // never gives contact info is indistinguishable tip-to-tip by design —
    // that's the same anonymity guest checkout already promises them
    // elsewhere in the app, not a gap introduced here.
    const supporterKey = tx.payerEmail || (tx.payerName ? `name:${tx.payerName}` : 'anonymous');
    if (!supporterStats[supporterKey]) {
      supporterStats[supporterKey] = {
        displayName: tx.payerName || (tx.payerEmail ? tx.payerEmail : 'Anonymous supporter'),
        count: 0,
        earned: new Decimal(0),
      };
    }
    supporterStats[supporterKey].count++;
    supporterStats[supporterKey].earned = supporterStats[supporterKey].earned.plus(earned);

    // Payment method breakdown
    const method = tx.paymentMethod || 'UNKNOWN';
    if (!methodStats[method]) {
      methodStats[method] = { count: 0, earned: new Decimal(0) };
    }
    methodStats[method].count++;
    methodStats[method].earned = methodStats[method].earned.plus(earned);
  }

  const totalAttempts = successCount + failedCount;
  const conversionRate = totalAttempts > 0
    ? new Decimal(successCount).div(totalAttempts).times(100).toDecimalPlaces(2).toNumber()
    : 0;

  const averageTip = successCount > 0
    ? totalEarned.div(successCount).toFixed(2)
    : '0.00';

  // ── Format output ──────────────────────────────────────────────────────────
  const dailySeries = Array.from(dailyMap.values()).map(d => ({
    date:   d.date,
    earned: d.earned.toFixed(2),
    count:  d.count,
  }));

  const bestDay = dailySeries.reduce(
    (best, d) => (Number(d.earned) > Number(best?.earned || 0) ? d : best),
    null
  );

  const topGifts = Object.values(giftStats)
    .map(g => ({ giftId: g.giftId, giftName: g.giftName, count: g.count, earned: g.earned.toFixed(2) }))
    .sort((a, b) => Number(b.earned) - Number(a.earned))
    .slice(0, 10);

  const topSupporters = Object.values(supporterStats)
    .map(s => ({ displayName: s.displayName, count: s.count, earned: s.earned.toFixed(2) }))
    .sort((a, b) => Number(b.earned) - Number(a.earned))
    .slice(0, 10);

  const methodBreakdown = {};
  for (const [method, data] of Object.entries(methodStats)) {
    methodBreakdown[method] = { count: data.count, earned: data.earned.toFixed(2) };
  }

  const bestHour = hourCounts.indexOf(Math.max(...hourCounts));

  return {
    rangeDays,
    summary: {
      totalEarned:      totalEarned.toFixed(2),   // this creator's own 88% share — the number that actually matters to them
      totalFanSpend:    totalFanSpend.toFixed(2),  // gross fan payments, for context (includes network fees they don't keep)
      tipCount:         successCount,
      averageTip,
      uniqueSupporters: Object.keys(supporterStats).length,
    },
    funnel: {
      totalAttempts,
      successfulTips: successCount,
      failedTips:     failedCount,
      conversionRate: `${conversionRate}%`,
    },
    dailySeries,
    bestDay: bestDay ? { date: bestDay.date, earned: bestDay.earned } : null,
    bestHourUtc: successCount > 0 ? bestHour : null,
    topGifts,
    topSupporters,
    methodBreakdown,
    compiledAt: new Date().toISOString(),
  };
}

module.exports = { generateCreatorMetrics };
