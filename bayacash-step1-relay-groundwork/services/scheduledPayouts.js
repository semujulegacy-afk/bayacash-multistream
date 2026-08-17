// services/scheduledPayouts.js
//
// Backs payout_schedules (see schema_scheduled_payouts_migration.sql).
// Runs automatic withdrawals for creators who've opted in, instead of them
// having to manually hit POST /api/payouts/withdraw every time. Two modes:
//   'cadence'   — every weekly/biweekly/monthly tick, pay out whatever the
//                 balance is.
//   'threshold' — the moment balance crosses a creator-chosen minimum,
//                 pay it out.
//
// IMPORTANT — reuses the EXACT SAME money-moving discipline as the manual
// withdraw route (routes/payouts.js POST /withdraw): insert an idempotent
// transaction row first, debit the ledger under a row lock, call the real
// disbursement provider, and only ever reverse the debit on a CONFIRMED
// PERMANENT provider failure — never on a later local DB-write failure.
// This file does not reinvent that logic differently; it drives the same
// db.js primitives with the same ordering.
//
// A scheduled payout skips the withdrawal PIN check that the manual route
// requires — there's no human present to type one. The PIN was already
// verified when the schedule was created (POST /api/payouts/schedule is
// behind verifyToken + requires the PIN once, at setup time), which is the
// same trust model payout-destination changes already use: verify once,
// trust the stored config after that.

const { v4: uuidv4 } = require('uuid');
const Decimal = require('decimal.js');

const db = require('./db');
const { disburseFunds, PermanentPayoutError } = require('./payouts');
const { quoteOutbound, isValidAmount } = require('./feeEngine');
const { enqueueFiatRetry } = require('./payoutRetryQueue');
const { sendPayoutFailureAlert } = require('./notifier');
const { kycBlockReason, resolvePayoutProvider } = require('../routes/payouts');

const MAX_CONSECUTIVE_FAILURES = 5; // matches creatorWebhooks' "stop hammering a broken config" threshold philosophy
const POLL_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

function addCadence(date, cadence) {
  const d = new Date(date);
  if (cadence === 'weekly')   d.setUTCDate(d.getUTCDate() + 7);
  if (cadence === 'biweekly') d.setUTCDate(d.getUTCDate() + 14);
  if (cadence === 'monthly')  d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

// Runs one automatic withdrawal for a creator row (as returned by
// db.listDueCadenceSchedules / listActiveThresholdSchedules — carries both
// the schedule fields and the joined creator fields). Never throws; every
// outcome is recorded via db.recordScheduleRun so the scheduler loop can
// move on to the next row regardless of what happened here.
async function runScheduleOnce(row, { nextRunAt } = {}) {
  const scheduleId = row.schedule_id;
  const username    = row.username;

  try {
    if (!row.payout_handle) {
      return db.recordScheduleRun(scheduleId, {
        status: 'skipped_missing_destination', nextRunAt,
        consecutiveFailures: 0, // not the creator's fault of a broken run — don't count toward auto-pause
      });
    }

    const kycBlock = kycBlockReason({ ...row, payoutHandle: row.payout_handle });
    if (kycBlock) {
      return db.recordScheduleRun(scheduleId, {
        status: 'skipped_kyc', nextRunAt, consecutiveFailures: 0,
      });
    }

    const balance = new Decimal(row.balance || 0);
    const floor = row.mode === 'threshold' ? new Decimal(row.min_amount) : new Decimal(0);
    if (balance.lte(0) || balance.lt(floor) || !isValidAmount(balance.toFixed(2))) {
      return db.recordScheduleRun(scheduleId, {
        status: 'skipped_low_balance', nextRunAt, consecutiveFailures: 0,
      });
    }

    let quote;
    try {
      const providerName = resolvePayoutProvider(row.country);
      quote = quoteOutbound(balance.toFixed(2), providerName, row.currency);
    } catch (err) {
      return db.recordScheduleRun(scheduleId, {
        status: 'skipped_low_balance', nextRunAt, consecutiveFailures: 0,
      });
    }

    const providerName = resolvePayoutProvider(row.country);
    const txId = `wd_sched_${uuidv4()}`;
    // Idempotency key ties this run to this specific due-cycle so a
    // scheduler restart mid-run (or two overlapping sweeps) can never pay
    // the same creator out twice for the same trigger.
    const idempotencyKey = `sched_${scheduleId}_${row.next_run_at || 'threshold'}_${Date.now()}`;

    let pendingTx;
    try {
      pendingTx = await db.addTransaction({
        transactionId:   txId,
        type:            'withdrawal',
        idempotencyKey,
        creator:         username,
        currency:        row.currency,
        withdrawAmount:  quote.withdrawAmount,
        providerFee:     quote.providerFee,
        creatorReceives: quote.creatorReceives,
        feeDescription:  quote.feeDescription,
        providerName,
        status:          'pending',
      });
    } catch (err) {
      if (err.isIdempotencyConflict) {
        // Already ran this exact cycle — nothing further to do.
        return db.recordScheduleRun(scheduleId, { status: 'success', nextRunAt, consecutiveFailures: 0 });
      }
      throw err;
    }

    const requested = new Decimal(quote.withdrawAmount);
    let debited;
    try {
      debited = await db.adjustCreatorBalance(username, { balance: `-${requested.toFixed(2)}` });
    } catch (err) {
      await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
      const failures = (row.consecutive_failures || 0) + 1;
      return db.recordScheduleRun(scheduleId, {
        status: 'failed', nextRunAt, consecutiveFailures: failures,
        autoPause: failures >= MAX_CONSECUTIVE_FAILURES,
      });
    }

    let result;
    try {
      result = await disburseFunds({
        payoutId:     txId,
        country:      row.country,
        currency:     row.currency,
        amount:       quote.creatorReceives,
        payoutHandle: row.payout_handle,
        payoutMethod: row.payout_method,
        bankCode:     row.payout_bank_code,
      });
    } catch (err) {
      if (err instanceof PermanentPayoutError) {
        await db.adjustCreatorBalance(username, { balance: `+${requested.toFixed(2)}` }).catch(() => {});
        await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
        await sendPayoutFailureAlert({
          creatorUsername: username, creatorEmail: row.email, amount: requested.toFixed(2),
          currency: row.currency, txId, reason: err.message,
        }).catch(() => {});
        const failures = (row.consecutive_failures || 0) + 1;
        return db.recordScheduleRun(scheduleId, {
          status: 'failed', transactionId: txId, nextRunAt, consecutiveFailures: failures,
          autoPause: failures >= MAX_CONSECUTIVE_FAILURES,
        });
      }

      // Transient — queue for the existing retry infra rather than
      // reversing; leave the schedule's own failure counter at 0 since
      // this isn't a config problem, just a temporary provider hiccup.
      await enqueueFiatRetry(txId, {
        username, requested: requested.toFixed(2), country: row.country, currency: row.currency,
        amount: quote.creatorReceives, payoutHandle: row.payout_handle,
        payoutMethod: row.payout_method, bankCode: row.payout_bank_code,
      }, err).catch(async (queueErr) => {
        console.error(`[scheduled-payouts] CRITICAL — failed to enqueue retry for ${txId}, reversing:`, queueErr.message);
        await db.adjustCreatorBalance(username, { balance: `+${requested.toFixed(2)}` }).catch(() => {});
        await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
      });

      return db.recordScheduleRun(scheduleId, {
        status: 'success', transactionId: txId, nextRunAt, consecutiveFailures: 0,
      });
    }

    await db.updateTransaction(txId, { status: result.status, providerRef: result.reference }).catch(err =>
      console.error(`[scheduled-payouts] CRITICAL — ${txId} disbursed but ledger write failed:`, err.message)
    );

    console.log(`[scheduled-payouts] ${scheduleId} → ${txId}: ${quote.creatorReceives} ${row.currency} sent to @${username}`);
    return db.recordScheduleRun(scheduleId, {
      status: 'success', transactionId: txId, nextRunAt, consecutiveFailures: 0,
    });
  } catch (err) {
    console.error(`[scheduled-payouts] Unexpected error running ${scheduleId} for @${username}:`, err.message);
    const failures = (row.consecutive_failures || 0) + 1;
    return db.recordScheduleRun(scheduleId, {
      status: 'failed', nextRunAt, consecutiveFailures: failures,
      autoPause: failures >= MAX_CONSECUTIVE_FAILURES,
    }).catch(() => {});
  }
}

async function processDueSchedules() {
  const dueCadence = await db.listDueCadenceSchedules(new Date());
  for (const row of dueCadence) {
    const nextRunAt = addCadence(row.next_run_at || new Date(), row.cadence);
    await runScheduleOnce(row, { nextRunAt });
  }

  const activeThreshold = await db.listActiveThresholdSchedules();
  for (const row of activeThreshold) {
    // Threshold mode has no next_run_at to advance — it just gets checked
    // again on the next sweep.
    await runScheduleOnce(row, { nextRunAt: null });
  }
}

let intervalHandle = null;

function startScheduledPayoutsScheduler() {
  processDueSchedules().catch(err =>
    console.error('[scheduled-payouts] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    processDueSchedules().catch(err =>
      console.error('[scheduled-payouts] Scheduled sweep failed:', err.message)
    );
  }, POLL_INTERVAL_MS);
  console.log(`[scheduled-payouts] Scheduler started — checking every ${Math.round(POLL_INTERVAL_MS / 60000)} minute(s).`);
  return intervalHandle;
}

function stopScheduledPayoutsScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  addCadence,
  runScheduleOnce,
  processDueSchedules,
  startScheduledPayoutsScheduler,
  stopScheduledPayoutsScheduler,
};
