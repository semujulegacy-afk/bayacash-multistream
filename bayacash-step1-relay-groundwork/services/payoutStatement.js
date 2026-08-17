// services/payoutStatement.js
//
// Creator-facing payout statement — a period-bounded accounting summary of
// tips earned and withdrawals paid out, formatted for a creator's own
// bookkeeping/tax records. Same isolation principle as
// services/creatorAnalytics.js: reads exactly one creator's own
// transactions, never platform-wide totals, never another creator's data.
//
// SCOPE — fiat only. This mirrors the `fiatTx = allTx.filter(t => !t.cryptoCoin)`
// convention routes/payouts.js's GET /earnings/:username already uses.
// Crypto has its own per-coin, no-shared-currency history at
// GET /api/payouts/config — combining it into one statement total would
// mean adding, e.g., USD and BTC together, which is meaningless. A crypto
// statement is a reasonable future addition but needs its own per-coin
// shape, not a bolt-on to this one.
//
// Refunds and disputes live in separate tables (`refunds`, `dispute_queue`)
// with their own lifecycle, not `transactions` — they are NOT netted into
// this statement's numbers. A creator reconciling a shortfall should use
// GET /api/payouts/earnings (which does surface open disputes) alongside
// this statement, not instead of it.
//
// generateStatement() is a pure function — no DB access — so it is unit
// tested directly against fixture transactions (tests/payoutStatement.test.js),
// same convention as routes/payouts.js's exported kycBlockReason(): the
// route handler alone is responsible for fetching the data and wiring this
// in, so the actual accounting logic can be tested without a database.

const Decimal = require('decimal.js');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366; // matches the "a statement covers at most a year" expectation; also bounds worst-case lineItems size

const MONTH_RE = /^(\d{4})-(\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parses a 'YYYY-MM' string into a [start, end) UTC range covering that
 * calendar month. Returns null on anything malformed rather than throwing,
 * so callers can turn it into a clean 400.
 */
function monthToRange(monthStr) {
  const m = MONTH_RE.exec(String(monthStr || ''));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]); // 1-12
  if (month < 1 || month > 12) return null;
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0)); // exclusive
  return { start, end };
}

/** Parses 'YYYY-MM-DD' into a UTC midnight Date, or null if malformed. */
function parseDateOnly(str) {
  const m = DATE_RE.exec(String(str || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Resolves the requested period into a concrete [start, end) range plus a
 * human-readable label. Returns { error } (never throws) so route handlers
 * can turn a bad period straight into a 400 response.
 *
 * Precedence: `month` wins if given; else `from`/`to` (both required
 * together); else defaults to the most recently completed calendar month
 * — i.e. asking with no period never returns a partial in-progress month.
 */
function resolvePeriod({ month, from, to } = {}) {
  if (month) {
    const range = monthToRange(month);
    if (!range) return { error: 'month must be in YYYY-MM format.' };
    return { start: range.start, end: range.end, label: month };
  }

  if (from || to) {
    if (!from || !to) return { error: 'Both from and to are required when not using month.' };
    const start = parseDateOnly(from);
    const toDayStart = parseDateOnly(to);
    if (!start || !toDayStart) return { error: 'from and to must be in YYYY-MM-DD format.' };
    // `to` is inclusive of that whole calendar day — end is the exclusive
    // start of the following day, same +1-day convention monthToRange uses.
    const end = new Date(toDayStart.getTime() + MS_PER_DAY);
    if (end <= start) return { error: 'to must be on or after from.' };
    if ((end - start) / MS_PER_DAY > MAX_RANGE_DAYS) {
      return { error: `Date range cannot exceed ${MAX_RANGE_DAYS} days.` };
    }
    return { start, end, label: `${from} to ${to}` };
  }

  const now = new Date();
  const firstOfThisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const start = new Date(Date.UTC(firstOfThisMonth.getUTCFullYear(), firstOfThisMonth.getUTCMonth() - 1, 1));
  const end = firstOfThisMonth;
  const label = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start, end, label };
}

/**
 * Pure aggregation. Builds a statement from an already-fetched list of a
 * single creator's transactions (any shape db.js's rowToTransaction()
 * produces — e.g. the output of db.listTransactionsForCreator()).
 *
 * @param {object[]} transactions
 * @param {{username: string, currency: string, start: Date, end: Date, label: string}} meta
 */
function generateStatement(transactions, { username, currency, start, end, label }) {
  const inRange = (tx) => {
    const t = new Date(tx.timestamp).getTime();
    return t >= start.getTime() && t < end.getTime();
  };

  const fiatTx = (transactions || []).filter((t) => !t.cryptoCoin && inRange(t));

  const tips = fiatTx.filter((t) => t.type === 'tip');
  const withdrawals = fiatTx.filter((t) => t.type === 'withdrawal');

  const successfulTips = tips.filter((t) => t.status === 'success');
  const successfulWithdrawals = withdrawals.filter((t) => t.status === 'success');

  const sum = (list, field) =>
    list.reduce((acc, t) => acc.plus(new Decimal(t[field] || 0)), new Decimal(0));

  const grossTipAmount = sum(successfulTips, 'tipAmount');
  const inboundNetworkFee = sum(successfulTips, 'networkFee');
  const platformFee = sum(successfulTips, 'platformFee');
  const netEarnings = sum(successfulTips, 'creatorReceives');

  const withdrawalGross = sum(successfulWithdrawals, 'withdrawAmount');
  const withdrawalProviderFee = sum(successfulWithdrawals, 'providerFee');
  const withdrawalNetPaid = sum(successfulWithdrawals, 'creatorReceives');

  // Net change to the creator's withdrawable balance during this period —
  // NOT the account's closing balance (holds, refunds, and activity from
  // before/after the window all affect that too). Deliberately named to
  // avoid implying it reconciles to a live balance figure.
  const netMovementForPeriod = netEarnings.minus(withdrawalGross);

  const lineItems = [...tips, ...withdrawals]
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
    .map((t) => ({
      date: t.timestamp,
      transactionId: t.transactionId,
      type: t.type,
      status: t.status,
      description: t.type === 'tip'
        ? (t.giftName ? `Gift: ${t.giftName}` : (t.payerName ? `Tip from ${t.payerName}` : 'Tip'))
        : `Withdrawal to ${t.providerName || 'payout provider'}`,
      grossAmount: t.type === 'tip' ? t.tipAmount : t.withdrawAmount,
      fee: t.type === 'tip' ? t.networkFee : t.providerFee,
      netAmount: t.creatorReceives,
    }));

  return {
    username,
    currency,
    period: {
      from: start.toISOString().slice(0, 10),
      to: new Date(end.getTime() - MS_PER_DAY).toISOString().slice(0, 10), // last inclusive day
      label,
    },
    earnings: {
      tipCount: successfulTips.length,
      nonSuccessfulTipCount: tips.length - successfulTips.length,
      grossTipAmount: grossTipAmount.toFixed(2),
      networkFee: inboundNetworkFee.toFixed(2),
      platformFee: platformFee.toFixed(2),
      netEarnings: netEarnings.toFixed(2),
    },
    withdrawals: {
      count: successfulWithdrawals.length,
      nonSuccessfulCount: withdrawals.length - successfulWithdrawals.length,
      grossWithdrawn: withdrawalGross.toFixed(2),
      providerFee: withdrawalProviderFee.toFixed(2),
      netPaidOut: withdrawalNetPaid.toFixed(2),
    },
    netMovementForPeriod: netMovementForPeriod.toFixed(2),
    lineItems,
    note: 'Fiat only — crypto earnings have their own per-coin history at GET /api/payouts/config. ' +
      'Refunds and disputes are tracked separately and are not netted into this statement; ' +
      'see GET /api/payouts/earnings for any open disputes.',
    generatedAt: new Date().toISOString(),
  };
}

/** Renders a generateStatement() result as CSV, header block + line items. */
function statementToCsv(statement) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [
    ['BayaCash payout statement'],
    ['Creator', statement.username],
    ['Currency', statement.currency],
    ['Period', `${statement.period.from} to ${statement.period.to}`],
    [],
    ['Summary'],
    ['Gross tips', statement.earnings.grossTipAmount],
    ['Network fee', statement.earnings.networkFee],
    ['Platform fee', statement.earnings.platformFee],
    ['Net earnings', statement.earnings.netEarnings],
    ['Gross withdrawn', statement.withdrawals.grossWithdrawn],
    ['Withdrawal provider fee', statement.withdrawals.providerFee],
    ['Net paid out', statement.withdrawals.netPaidOut],
    ['Net movement for period', statement.netMovementForPeriod],
    [],
    ['Date', 'Type', 'Transaction ID', 'Description', 'Status', 'Gross', 'Fee', 'Net'],
    ...statement.lineItems.map((item) => [
      item.date, item.type, item.transactionId, item.description,
      item.status, item.grossAmount, item.fee, item.netAmount,
    ]),
  ];
  return rows.map((r) => r.map(esc).join(',')).join('\n');
}

// Renders the same statement data as statementToCsv() above into a
// downloadable PDF, using pdfkit. Returns a Promise<Buffer> since pdfkit
// streams its output rather than returning a string synchronously.
function statementToPdf(statement) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).text('BayaCash Payout Statement', { align: 'left' });
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor('#555555');
    doc.text(`Creator: @${statement.username}`);
    doc.text(`Currency: ${statement.currency}`);
    doc.text(`Period: ${statement.period.from} to ${statement.period.to}`);
    doc.moveDown();

    doc.fillColor('#000000').fontSize(13).text('Summary');
    doc.moveDown(0.3);
    doc.fontSize(10);
    const summaryRows = [
      ['Gross tips',              statement.earnings.grossTipAmount],
      ['Network fee',             statement.earnings.networkFee],
      ['Platform fee',            statement.earnings.platformFee],
      ['Net earnings',            statement.earnings.netEarnings],
      ['Gross withdrawn',         statement.withdrawals.grossWithdrawn],
      ['Withdrawal provider fee', statement.withdrawals.providerFee],
      ['Net paid out',            statement.withdrawals.netPaidOut],
      ['Net movement for period', statement.netMovementForPeriod],
    ];
    summaryRows.forEach(([label, value]) => {
      doc.text(`${label}: ${value} ${statement.currency}`);
    });

    doc.moveDown();
    doc.fontSize(13).text('Transactions');
    doc.moveDown(0.3);
    doc.fontSize(8);
    statement.lineItems.forEach((item) => {
      doc.text(
        `${item.date}  ${item.type.padEnd(10)}  ${item.transactionId}  ${item.status.padEnd(10)}  ` +
        `gross ${item.grossAmount}  fee ${item.fee}  net ${item.netAmount}`
      );
    });
    if (statement.lineItems.length === 0) {
      doc.text('No transactions in this period.');
    }

    doc.end();
  });
}

module.exports = {
  generateStatement,
  resolvePeriod,
  statementToCsv,
  statementToPdf,
  monthToRange,
  parseDateOnly,
};
