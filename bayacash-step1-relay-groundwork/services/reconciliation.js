// services/reconciliation.js
//
// Periodic ledger reconciliation — independently re-verifies recent tip
// transactions against each payment provider's own record of the payment,
// and raises an ops alert on any mismatch. Catches "silent drift": cases
// where BayaCash's DB says one thing (success + credited, or failed) but
// the provider's truth is different — e.g. a webhook that was missed,
// delivered late, or hit by a bug that's since been fixed, leaving a
// transaction row wrong until someone happens to notice.
//
// DETECTION ONLY — this never mutates a balance or a transaction row.
// Every other money-moving path in this app (webhooks, payout retry,
// dispute clawback) goes through row-locked, idempotent primitives in
// db.js in direct response to a specific verified event. Bolting an
// automated "fix" onto a periodic sweep would be a second, less careful
// path to the same balance columns, running on a timer instead of in
// response to something confirmed — exactly what DEPLOY_SAFETY.md's
// migration-safety guidance and every hold/dispute race-condition comment
// elsewhere in this codebase argues against. When a mismatch is found,
// this pages a human with everything needed to fix it by hand, once, on
// their own terms — same philosophy as the dispute-clawback failure alert
// in routes/webhooks.js.
//
// SCOPE: only 'tip' transactions with a provider_ref, in a 'success' or
// 'failed' terminal state, from the last LOOKBACK_HOURS. Withdrawals
// already have their own retry/dead-letter path (payoutRetryQueue.js).
// 'pending' tips are excluded — this is a reconciliation sweep, not a
// stuck-pending detector.
//
// Every provider module exports verify(providerRef) -> { status, raw }
// with status already normalized to BayaCash's own vocabulary
// ('success' | 'pending' | 'failed') — see each module's own verify()
// for the provider-specific status mapping this relies on.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

const stripeProvider      = require('./providers/stripe');
const paystackProvider    = require('./providers/paystack');
const pawapayProvider     = require('./providers/pawapay');
const mercadopagoProvider = require('./providers/mercadopago');
const xenditProvider      = require('./providers/xendit');
const nowpaymentsProvider = require('./providers/nowpayments');

const LOOKBACK_HOURS      = 48;
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // hourly

const VERIFIERS = {
  stripe:      stripeProvider.verify,
  paystack:    paystackProvider.verify,
  pawapay:     pawapayProvider.verify,
  mercadopago: mercadopagoProvider.verify,
  xendit:      xenditProvider.verify,
  nowpayments: nowpaymentsProvider.verify,
};

/**
 * Runs one reconciliation pass: re-verifies every eligible recent tip
 * against its provider and reports any status mismatch. Best-effort per
 * transaction — one provider outage or one bad row can never abort the
 * whole sweep; it's just skipped and retried on the next pass.
 *
 * @param {{hoursBack: number}} opts
 * @returns {Promise<{checked: number, mismatches: object[], skipped: object[]}>}
 */
async function runReconciliationSweep({ hoursBack = LOOKBACK_HOURS } = {}) {
  const candidates = await db.listReconcilableTransactions({ hoursBack });

  const mismatches = [];
  const skipped = [];

  for (const tx of candidates) {
    const verify = VERIFIERS[tx.provider];
    if (!verify) {
      skipped.push({ transactionId: tx.transactionId, reason: `no verifier registered for provider "${tx.provider}"` });
      continue;
    }

    let result;
    try {
      result = await verify(tx.providerRef);
    } catch (err) {
      // A provider API being down, rate-limited, or the ref being stale
      // right now doesn't mean the transaction is wrong — just that this
      // sweep couldn't check it. Skip and let the next hourly pass retry,
      // rather than treating "couldn't verify" the same as "verified and
      // found wrong".
      skipped.push({ transactionId: tx.transactionId, reason: `verify() threw: ${err.message}` });
      continue;
    }

    if (result.status !== tx.status) {
      mismatches.push({
        transactionId:  tx.transactionId,
        creator:        tx.creator,
        provider:       tx.provider,
        ourStatus:      tx.status,
        providerStatus: result.status,
        credited:       tx.credited,
        amount:         tx.totalCharged || tx.tipAmount,
        currency:       tx.currency,
      });
    }
  }

  if (mismatches.length > 0) {
    const detail = mismatches
      .map(m =>
        `• ${m.transactionId} (@${m.creator}, ${m.provider}): BayaCash says '${m.ourStatus}' ` +
        `(credited=${m.credited}), provider says '${m.providerStatus}' — ${m.amount} ${m.currency}`
      )
      .join('\n');

    await sendOpsAlert(
      `Ledger reconciliation found ${mismatches.length} mismatch(es)`,
      `${detail}\n\nDetection only — no balances were changed. Each needs a manual look ` +
      `(admin transaction view + the provider's own dashboard) before touching the ledger.`
    );
  }

  return { checked: candidates.length, mismatches, skipped };
}

let intervalHandle = null;

/**
 * Starts the background reconciliation loop — runs once immediately, then
 * on a fixed schedule. Call once at boot, alongside startReleaseScheduler()
 * and startRetryScheduler().
 */
function startReconciliationScheduler(intervalMs = DEFAULT_INTERVAL_MS) {
  runReconciliationSweep().catch(err =>
    console.error('[reconciliation] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    runReconciliationSweep().catch(err =>
      console.error('[reconciliation] Scheduled sweep failed:', err.message)
    );
  }, intervalMs);
  console.log(`[reconciliation] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopReconciliationScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  runReconciliationSweep,
  startReconciliationScheduler,
  stopReconciliationScheduler,
};
