// services/payoutRetryQueue.js
//
// Backs the payout_retry_queue table (see schema_payout_retry_migration.sql).
// A transient disbursement failure — timeout, 5xx, rate limit, anything NOT
// a PermanentPayoutError — gets enqueued here instead of immediately
// reversing the creator's balance. This scheduler wakes up periodically,
// finds due rows, and replays the exact disbursement call. Only once a row
// exhausts its attempts (or a later attempt throws PermanentPayoutError)
// does this fall back to the same immediate-reversal behavior the withdraw
// routes always had.
//
// WHY THIS MATTERS FOR LONG-RUN STABILITY:
// Without this, every transient provider hiccup — and there WILL be some,
// over years of running six different payment rails — immediately reverses
// a creator's balance and forces them to resubmit a withdrawal that would
// likely have succeeded on its own thirty seconds later. That's needless
// support burden and a worse creator experience for a class of failure
// that's genuinely temporary.

const db = require('./db');
const { disburseFunds } = require('./payouts');
const nowpayments = require('./providers/nowpayments');
const { PermanentPayoutError } = require('./payoutErrors');
const { sendPayoutFailureAlert } = require('./notifier');

// Exponential backoff: 1m, 5m, 20m, 1h, 3h, 8h, 24h, 24h... capped so a
// long-stuck provider doesn't leave a row parked for days between checks.
const BACKOFF_MINUTES = [1, 5, 20, 60, 180, 480, 1440];
const MAX_ATTEMPTS    = 8;
const POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

function nextBackoffDate(attemptCount) {
  const idx = Math.min(attemptCount, BACKOFF_MINUTES.length - 1);
  return new Date(Date.now() + BACKOFF_MINUTES[idx] * 60 * 1000);
}

/**
 * Enqueues a fiat disbursement for retry. `payload` carries exactly what
 * disburseFunds() needs to replay the original attempt.
 */
async function enqueueFiatRetry(transactionId, payload, error) {
  return db.enqueuePayoutRetry({
    transactionId,
    rail:          'fiat',
    payload,
    error:         error.message,
    nextAttemptAt: nextBackoffDate(0),
  });
}

/**
 * Enqueues a crypto (NOWPayments) disbursement for retry.
 */
async function enqueueCryptoRetry(transactionId, payload, error) {
  return db.enqueuePayoutRetry({
    transactionId,
    rail:          'crypto',
    payload,
    error:         error.message,
    nextAttemptAt: nextBackoffDate(0),
  });
}

/**
 * Reverses whatever balance was debited for a transaction that's now
 * definitively failed (permanent error or attempts exhausted), and marks
 * the transaction 'failed'. Mirrors the reversal logic that used to live
 * inline in the withdraw routes.
 *
 * `finalError` is the error from the attempt that actually tipped this row
 * into dead-letter status (a PermanentPayoutError, or a transient error on
 * the attempt that exhausted MAX_ATTEMPTS) — passed in separately because
 * `retryRow` reflects state as of the last *successful* claim, not this
 * attempt.
 *
 * Reversing the balance made the creator whole, but until this function
 * was extended, that was ALL that happened — nothing told anyone it
 * occurred. The only way this surfaced before was a creator noticing their
 * withdrawal never arrived and contacting support, possibly days later.
 * sendPayoutFailureAlert() fires a Slack alert (ops, regardless of creator
 * email) and, if the creator has an email on file, notifies them too — the
 * same dual-channel path routes/webhooks.js already uses for the PawaPay
 * payout-failure case.
 */
async function reverseAndFail(retryRow, finalError) {
  const { transactionId, rail, payload, attemptCount } = retryRow;
  const finalAttemptCount = attemptCount + 1;

  try {
    if (rail === 'fiat') {
      await db.adjustCreatorBalance(payload.username, {
        balance: `+${payload.requested}`,
        // Un-flag so the fee is retried on this creator's next actual
        // withdrawal, since this one never went through — same reasoning
        // as the immediate-reversal paths in routes/payouts.js.
        ...(payload.idVerificationFeeApplied ? { idVerificationFeeCharged: false } : {}),
      });
    } else {
      await db.refundCreatorCrypto(payload.username, payload.coin, payload.requested);
    }
  } catch (reversalErr) {
    console.error(
      `[payout-retry] CRITICAL — failed to reverse balance for ${transactionId} ` +
      `after exhausting retries — needs manual reconciliation:`, reversalErr.message
    );
  }
  await db.updateTransaction(transactionId, { status: 'failed' }).catch(() => {});
  console.error(`[payout-retry] ${transactionId} permanently failed after ${finalAttemptCount} attempt(s) — balance reversed.`);

  // ── Dead-letter alert ──────────────────────────────────────────────────
  // Best-effort: a failure here (DB lookup, Slack, email) must never mask
  // the fact that the balance reversal and transaction status update above
  // already completed.
  try {
    const creator = await db.getCreator(payload.username).catch(() => null);
    const errMessage = finalError?.message || retryRow.lastError || 'Unknown error';
    const reason = finalError instanceof PermanentPayoutError
      ? `${errMessage} (permanent error — not retried further)`
      : `${errMessage} (exhausted all ${finalAttemptCount} retry attempts)`;

    await sendPayoutFailureAlert({
      creatorUsername: payload.username,
      creatorEmail:    creator?.email || null,
      amount:          payload.requested,
      currency:        payload.currency || payload.coin,
      txId:            transactionId,
      reason,
    });
  } catch (alertErr) {
    console.error(
      `[payout-retry] Dead-letter alert failed for ${transactionId} ` +
      `(balance was already reversed successfully):`, alertErr.message
    );
  }
}

/**
 * Replays a single due retry row. On success, updates the transaction and
 * resolves the row. On failure, either reschedules (transient, attempts
 * remain) or reverses-and-fails (permanent, or attempts exhausted).
 */
async function attemptRetry(retryRow) {
  const { id, transactionId, rail, payload, attemptCount } = retryRow;

  let result;
  try {
    if (rail === 'fiat') {
      result = await disburseFunds({
        payoutId:     transactionId,
        country:      payload.country,
        currency:     payload.currency,
        amount:       payload.amount,
        payoutHandle: payload.payoutHandle,
        payoutMethod: payload.payoutMethod,
        bankCode:     payload.bankCode,
      });
    } else {
      result = await nowpayments.disburse(transactionId, payload.amount, payload.coin, payload.walletAddress);
    }
  } catch (err) {
    if (err instanceof PermanentPayoutError || attemptCount + 1 >= MAX_ATTEMPTS) {
      await db.resolvePayoutRetry(id, 'exhausted', err.message);
      await reverseAndFail(retryRow, err);
      return;
    }
    await db.bumpPayoutRetry(id, {
      nextAttemptAt: nextBackoffDate(attemptCount),
      error:         err.message,
    });
    console.warn(
      `[payout-retry] ${transactionId} attempt ${attemptCount + 1} failed (${err.message}) — ` +
      `will retry at ${nextBackoffDate(attemptCount).toISOString()}.`
    );
    return;
  }

  // Success — same ledger write the original route would have done.
  await db.updateTransaction(transactionId, {
    status:      result.status,
    providerRef: result.reference,
  });
  await db.resolvePayoutRetry(id, 'succeeded');
  console.log(`[payout-retry] ${transactionId} → ${result.status} (ref: ${result.reference}) after ${attemptCount + 1} attempt(s).`);
}

// If a process dies mid-attempt (crash, OOM kill, forced deploy) between
// claiming a row and resolving it, that row is stuck in 'processing'
// forever — claimDuePayoutRetries() will never pick it up again since it
// only looks at 'pending' rows. Over years of uptime, a crash mid-retry is
// not a hypothetical — it will happen eventually. This reclaims anything
// that's been "processing" far longer than any real attempt should take
// (network calls here have their own timeouts well under a minute) and
// puts it back in the pending pool so the next poll picks it up.
const STUCK_PROCESSING_MINUTES = 15;

async function reclaimStuckRetries() {
  try {
    const reclaimed = await db.reclaimStuckPayoutRetries(STUCK_PROCESSING_MINUTES);
    if (reclaimed > 0) {
      console.warn(`[payout-retry] Reclaimed ${reclaimed} row(s) stuck in 'processing' for >${STUCK_PROCESSING_MINUTES}m (likely a prior crash) — requeued as pending.`);
    }
  } catch (err) {
    console.error('[payout-retry] Failed to reclaim stuck retries:', err.message);
  }
}

async function processDueRetries() {
  await reclaimStuckRetries();

  let due;
  try {
    due = await db.claimDuePayoutRetries();
  } catch (err) {
    console.error('[payout-retry] Failed to claim due retries:', err.message);
    return;
  }
  for (const row of due) {
    try {
      await attemptRetry(row);
    } catch (err) {
      // A bug in the retry path itself must not crash the scheduler or
      // strand every other due row behind it.
      console.error(`[payout-retry] Unexpected error processing ${row.transactionId}:`, err.message);
    }
  }
}

let intervalHandle = null;

/**
 * Starts the background retry loop — runs once immediately (so a restart
 * doesn't leave due retries waiting a full poll interval), then on a
 * fixed schedule. Call once at boot, alongside startReleaseScheduler().
 */
function startRetryScheduler() {
  processDueRetries().catch(err =>
    console.error('[payout-retry] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    processDueRetries().catch(err =>
      console.error('[payout-retry] Scheduled sweep failed:', err.message)
    );
  }, POLL_INTERVAL_MS);
  console.log(`[payout-retry] Scheduler started — checking every ${Math.round(POLL_INTERVAL_MS / 60000)} minute(s).`);
  return intervalHandle;
}

function stopRetryScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  enqueueFiatRetry,
  enqueueCryptoRetry,
  startRetryScheduler,
  stopRetryScheduler,
  processDueRetries, // exposed for tests
  reverseAndFail,    // exposed for tests
};
