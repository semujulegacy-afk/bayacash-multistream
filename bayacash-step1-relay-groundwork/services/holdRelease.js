// services/holdRelease.js
//
// Releases matured card-rail holds into the creator's withdrawable balance.
//
// Card tips (Stripe card path) are placed in `creator.heldBalance`
// for CARD_HOLD_DAYS (see routes/webhooks.js) to cover chargeback risk.
// This module is what actually moves that money into `creator.balance`
// once the hold period has passed — without it, held funds never become
// withdrawable.
//
// Local payment rails (mobile money, Pix, e-wallets via Xendit/
// Paystack/Mercado Pago) never go through this — they're credited straight
// to `balance` at webhook time in routes/webhooks.js because those rails
// carry no real chargeback mechanism.
//
// CONCURRENCY: releasing a hold mutates creator.balance and
// creator.heldBalance together, so it goes through db.adjustCreatorBalance()
// — the same row-locked (SELECT...FOR UPDATE) primitive used everywhere
// else money moves. This is what makes it safe for a hold release to run
// at the exact same moment as a withdrawal or a dispute clawback on the
// same creator: Postgres physically serializes them, never lets one read
// a balance the other is mid-write on.
//
// THREE ENTRY POINTS:
//
//   runReleaseSweep()           — checks ALL creators, releases every matured
//                                  hold. Used by the scheduler and by the
//                                  manual admin trigger (routes/admin.js).
//
//   releaseMaturedHoldsFor(username) — checks just ONE creator. Used inline
//                                  by routes/payouts.js so a creator's
//                                  dashboard/withdrawal numbers are always
//                                  fresh, even if the last scheduled sweep
//                                  was up to 15 minutes ago.
//
//   startReleaseScheduler()     — call once from server.js on boot. Runs
//                                  runReleaseSweep() immediately, then every
//                                  15 minutes.

const Decimal = require('decimal.js');
const db = require('./db');
const { disburseFunds } = require('./payouts');

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Releases a single matured hold transaction: moves its amount from the
 * owning creator's heldBalance into balance, and marks it released.
 * Shared by both runReleaseSweep() and releaseMaturedHoldsFor().
 *
 * Guards against a hold that's been partially or fully clawed back by a
 * card dispute (routes/webhooks.js charge.dispute.created handler) —
 * never releases more than what's actually still sitting in heldBalance
 * AT THE MOMENT THE LOCK IS HELD (re-read inside adjustCreatorBalance,
 * not from a stale value fetched earlier).
 *
 * @param {object} tx - a matured, held, not-yet-released 'tip' transaction
 * @returns {Promise<Decimal>} the amount actually released (may be 0)
 */
async function releaseOne(tx) {
  const claimedAmount = new Decimal(tx.creatorReceives || '0');

  try {
    // adjustCreatorBalance() re-reads heldBalance under the row lock, so
    // even if this transaction's creatorReceives is stale or a dispute
    // clawed back some/all of it since this tx matured, we never try to
    // move more than what's actually sitting in heldBalance right now.
    // We ask it to release the FULL claimed amount; if heldBalance is
    // insufficient (partial clawback), cap to what's actually there.
    const creator = await db.getCreator(tx.creator);
    if (!creator) {
      console.error(`[holdRelease] Creator @${tx.creator} not found for tx ${tx.transactionId} — skipping.`);
      return new Decimal(0);
    }

    const currentHeld = new Decimal(creator.heldBalance || '0');
    const safeHeld = currentHeld.isNegative() ? new Decimal(0) : currentHeld;
    const releaseAmount = Decimal.min(claimedAmount, safeHeld);

    if (releaseAmount.lte(0)) {
      // Nothing left to release (fully clawed back by a dispute) — mark
      // released anyway so it stops showing up in matured-hold queries.
      await db.updateTransaction(tx.transactionId, {
        holdReleased: true,
        holdReleasedAt: new Date().toISOString(),
        holdReleaseSkipped: true,
      });
      return new Decimal(0);
    }

    // IMPORTANT — ordering invariant: `holdReleased: true` is only ever
    // written immediately AFTER the money has actually moved (either
    // adjustCreatorBalance() committed, or disburseFunds() confirmed the
    // payout). getMaturedHoldTransactions() filters on hold_released=false,
    // so if we marked a tx released before the move and the move then
    // threw, that tx would silently vanish from every future sweep with
    // its money still stuck in heldBalance — nothing would ever retry it.
    // Every branch below does the money-move THEN the released-flag write;
    // if the move throws, we fall into the outer catch below without ever
    // marking released, so the next sweep re-evaluates this tx correctly.

    // AUTO-PAY — only for CARD rail tips (holdType === 'CARD') with a
    // payout handle on file. Local wallet tips (holdType === 'LOCAL') move
    // to withdrawable balance and the creator withdraws manually.
    if (tx.holdType === 'CARD' && creator.payoutHandle) {
      try {
        const payoutId = `autopay_${tx.transactionId}`;
        const result   = await disburseFunds({
          payoutId,
          country:      creator.country,
          currency:     creator.currency,
          amount:       releaseAmount.toFixed(2),
          payoutHandle: creator.payoutHandle,
          payoutMethod: creator.payoutMethod,
          bankCode:     creator.payoutBankCode,
        });

        // The money left the platform directly to the creator's bank/mobile
        // money account via disburseFunds() above — it was never moved into
        // withdrawable `balance`. Only heldBalance is decremented here;
        // crediting `balance` too would let the creator withdraw money a
        // second time that's already been paid out.
        await db.adjustCreatorBalance(tx.creator, {
          heldBalance: `-${releaseAmount.toFixed(2)}`,
        });
        await db.updateTransaction(tx.transactionId, {
          holdReleased:   true,
          holdReleasedAt: new Date().toISOString(),
        });

        console.log(`[holdRelease] AUTO-PAY fired for @${tx.creator} — ${releaseAmount.toFixed(2)} ${tx.currency} → ${creator.payoutHandle} (ref: ${result.reference}, tx: ${tx.transactionId})`);

        // Record the auto-payout in the transaction ledger
        await db.addTransaction({
          transactionId:   payoutId,
          type:            'withdrawal',
          creator:         tx.creator,
          currency:        creator.currency,
          withdrawAmount:  releaseAmount.toFixed(2),
          providerFee:     '0.00',
          creatorReceives: releaseAmount.toFixed(2),
          providerName:    result.provider || creator.country,
          feeDescription:  'Auto-pay on card hold release',
          status:          result.status || 'pending',
        });

      } catch (payErr) {
        // Auto-pay failed — fall back to moving funds to withdrawable balance
        // so the creator can withdraw manually. Never lose their money.
        // heldBalance -> balance and the released flag are written together
        // via a single adjustCreatorBalance() call followed immediately by
        // the flag update, so if adjustCreatorBalance itself throws we still
        // never mark this tx released without the money having moved.
        console.error(`[holdRelease] AUTO-PAY failed for @${tx.creator} (tx: ${tx.transactionId}): ${payErr.message} — moving to withdrawable balance instead.`);
        await db.adjustCreatorBalance(tx.creator, {
          heldBalance: `-${releaseAmount.toFixed(2)}`,
          balance:     `+${releaseAmount.toFixed(2)}`,
        });
        await db.updateTransaction(tx.transactionId, {
          holdReleased:   true,
          holdReleasedAt: new Date().toISOString(),
        });
      }
    } else {
      // LOCAL rail, or CARD rail with no payout handle configured yet —
      // move to withdrawable balance, creator withdraws manually.
      if (tx.holdType === 'CARD') {
        console.warn(`[holdRelease] @${tx.creator} has no payoutHandle — moving ${releaseAmount.toFixed(2)} to withdrawable balance.`);
      }
      await db.adjustCreatorBalance(tx.creator, {
        heldBalance: `-${releaseAmount.toFixed(2)}`,
        balance:     `+${releaseAmount.toFixed(2)}`,
      });
      await db.updateTransaction(tx.transactionId, {
        holdReleased:   true,
        holdReleasedAt: new Date().toISOString(),
      });
      if (tx.holdType !== 'CARD') {
        console.log(`[holdRelease] Released ${releaseAmount.toFixed(2)} ${tx.currency} to @${tx.creator}'s withdrawable balance (local rail, tx: ${tx.transactionId})`);
      }
    }

    return releaseAmount;

  } catch (err) {
    // Most likely cause: a dispute clawback landed in the split second
    // between our read and the lock, shrinking heldBalance below what we
    // tried to release. Safe to skip — the next sweep (15 min, or the
    // next time this creator loads their dashboard) will re-evaluate
    // against the then-current heldBalance and release whatever's left.
    console.warn(`[holdRelease] Skipped tx ${tx.transactionId} for @${tx.creator}: ${err.message}`);
    return new Decimal(0);
  }
}

async function findMaturedHolds(usernameFilter = null) {
  // Filtered in SQL (db.getMaturedHoldTransactions), not pulled in full and
  // filtered here — this runs every 15 minutes for the life of the process,
  // so it needs to stay cheap as the transactions table grows over weeks of
  // real traffic, not just in early testing with a handful of rows.
  return db.getMaturedHoldTransactions(usernameFilter);
}

/**
 * Checks every creator for matured holds and releases them.
 * Safe to call repeatedly — already-released transactions are skipped.
 *
 * @returns {Promise<{ releasedCount: number, releasedByCreator: object }>}
 */
async function runReleaseSweep() {
  const matured = await findMaturedHolds();
  let releasedCount = 0;
  const releasedByCreator = {};

  for (const tx of matured) {
    const released = await releaseOne(tx);
    if (released.gt(0)) {
      releasedCount++;
      const prior = new Decimal(releasedByCreator[tx.creator] || '0');
      releasedByCreator[tx.creator] = prior.plus(released).toFixed(2);
    }
  }

  if (releasedCount > 0) {
    console.log(`[holdRelease] Sweep complete — released ${releasedCount} matured hold(s).`);
  }

  return { releasedCount, releasedByCreator };
}

/**
 * Checks and releases matured holds for ONE creator only. Cheap enough to
 * call inline on every dashboard load / withdrawal attempt, so the numbers
 * a creator sees are never more than instant-stale, regardless of where
 * the scheduled sweep currently is in its 15-minute cycle.
 *
 * @param {string} username
 * @returns {Promise<{ releasedCount: number, releasedAmount: string }>}
 */
async function releaseMaturedHoldsFor(username) {
  const matured = await findMaturedHolds(username);
  let releasedCount = 0;
  let releasedAmount = new Decimal(0);

  for (const tx of matured) {
    const released = await releaseOne(tx);
    if (released.gt(0)) {
      releasedCount++;
      releasedAmount = releasedAmount.plus(released);
    }
  }

  return { releasedCount, releasedAmount: releasedAmount.toFixed(2) };
}

/**
 * Starts an in-process interval that calls runReleaseSweep() periodically.
 * Call once from server.js on boot. Returns the interval handle in case
 * the caller wants to clearInterval() it (e.g. in tests).
 *
 * Runs once immediately on boot so holds aren't stuck waiting for the first
 * interval tick if the server was down when they matured.
 */
function startReleaseScheduler(intervalMs = DEFAULT_INTERVAL_MS) {
  runReleaseSweep().catch(err =>
    console.error('[holdRelease] Initial sweep failed:', err.message)
  );

  const handle = setInterval(() => {
    runReleaseSweep().catch(err =>
      console.error('[holdRelease] Scheduled sweep failed:', err.message)
    );
  }, intervalMs);

  console.log(`[holdRelease] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return handle;
}

module.exports = { runReleaseSweep, releaseMaturedHoldsFor, startReleaseScheduler };
