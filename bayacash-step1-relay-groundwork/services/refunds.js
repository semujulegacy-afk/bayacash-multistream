// services/refunds.js
//
// Dispatches an admin-initiated refund for a completed tip to the correct
// payment provider, then updates the ledger (refunds table + creator
// balance + transaction status) once the provider confirms. See
// schema_refunds_migration.sql for the full design rationale.
//
// This is the ONE place that decides which provider module's refund()
// function to call for a given transaction.provider — routes/admin.js
// never talks to a provider module directly for refunds, same separation
// providerRouter.js already enforces for initiating tips.

const stripe      = require('./providers/stripe');
const paystack    = require('./providers/paystack');
const mercadopago = require('./providers/mercadopago');
const xendit      = require('./providers/xendit');
const pawapay     = require('./providers/pawapay');
const db          = require('./db');
const fanCredit   = require('./fanCredit');

// NOWPayments (crypto) is deliberately absent — see REFUND_UNSUPPORTED below.
const PROVIDER_REFUND_FNS = {
  stripe:      (ref, amount, currency) => stripe.refund(ref, amount, currency),
  paystack:    (ref, amount)           => paystack.refund(ref, amount),
  mercadopago: (ref, amount)           => mercadopago.refund(ref, amount),
  xendit:      (ref, amount, currency) => xendit.refund(ref, amount, currency),
  pawapay:     (ref, amount, currency, internalRefundId) => pawapay.refund(ref, amount, currency, internalRefundId),
};

const REFUND_UNSUPPORTED = new Set(['nowpayments']);

/**
 * @param {string} provider - transactions.provider value
 * @returns {boolean}
 */
function providerSupportsRefund(provider) {
  return Object.prototype.hasOwnProperty.call(PROVIDER_REFUND_FNS, provider);
}

/**
 * Issues a refund for a completed ('success') tip transaction: claims a
 * refund row (idempotency guard — see idx_refunds_active_per_tx), calls the
 * matching provider's refund(), and on success debits the creator's ledger
 * and flips the transaction to 'refunded'. On provider failure, the refund
 * row is marked 'failed' and the transaction is left untouched ('success')
 * so it can be retried or investigated — same "queue stays visible on
 * failure" convention as dispute_queue and payout_retry_queue.
 *
 * @param {object} params
 * @param {object} params.transaction - full transaction row (db.getTransaction() shape)
 * @param {string} [params.reason]
 * @param {string} [params.initiatedBy] - self-reported admin actor
 * @returns {{ outcome: 'succeeded'|'failed'|'already_active'|'unsupported', refund?: object, newBalance?: string, message?: string }}
 */
async function issueRefund({ transaction, reason, initiatedBy }) {
  const provider = transaction.provider;

  if (!provider || REFUND_UNSUPPORTED.has(provider) || !providerSupportsRefund(provider)) {
    return {
      outcome: 'unsupported',
      message: REFUND_UNSUPPORTED.has(provider)
        ? 'Crypto tips cannot be refunded — the on-chain transfer is irreversible. ' +
          'Contact the fan directly, or reverse the tip manually with a creator-side adjustment.'
        : `No refund path is configured for provider '${provider}'.`,
    };
  }

  const amount   = transaction.totalCharged || transaction.tipAmount;
  const currency = transaction.currency;

  const refundRow = await db.claimRefund({
    transactionId: transaction.transactionId,
    creatorUsername: transaction.creator,
    provider,
    amount,
    currency,
    reason,
    initiatedBy,
  });

  if (!refundRow) {
    return { outcome: 'already_active' };
  }

  let providerResult;
  try {
    providerResult = await PROVIDER_REFUND_FNS[provider](
      transaction.providerRef,
      amount,
      currency,
      refundRow.id
    );
  } catch (err) {
    await db.failRefund(refundRow.id, err.message).catch(() => {});
    return { outcome: 'failed', message: err.message };
  }

  if (!providerResult || !providerResult.success) {
    const failureReason = providerResult?.raw
      ? `Provider reported non-success: ${JSON.stringify(providerResult.raw).slice(0, 300)}`
      : 'Provider reported failure with no further detail.';
    await db.failRefund(refundRow.id, failureReason).catch(() => {});
    return { outcome: 'failed', message: failureReason };
  }

  const completion = await db.completeRefund(refundRow.id, {
    providerRefundId: providerResult.providerRefundId || null,
  });

  if (!completion.completed) {
    // Lost a race (extremely unlikely — refundRow was just claimed
    // exclusively above) or the refund row's state changed unexpectedly.
    // The provider-side refund DID go through at this point, so this is
    // flagged for manual reconciliation rather than silently dropped.
    console.error(
      `[refunds] Provider refund succeeded for ${transaction.transactionId} but ` +
      `completeRefund() did not apply — manual reconciliation required (refund id: ${refundRow.id}).`
    );
    return { outcome: 'failed', message: 'Provider refund succeeded but ledger update failed — needs manual reconciliation.' };
  }

  return { outcome: 'succeeded', refund: completion.refund, newBalance: completion.newBalance };
}

/**
 * Refunds a completed transaction as BayaCash platform credit instead of a
 * real charge reversal — used for PHYSICAL order cancellations (see
 * routes/products.js), where the fan already has an account (checkout
 * requires one for physical purchases — see routes/checkout.js) and the
 * cleanest outcome is "spend it on something else" rather than a 5-10 day
 * wait for money to reappear on a card.
 *
 * Reuses the exact same claimRefund/completeRefund ledger machinery as a
 * real provider refund — the creator's held/withdrawable balance is
 * debited identically either way, and the transaction flips to
 * 'refunded'. The only difference is what happens to the FAN's side: no
 * provider is called, and instead of a card reversal the amount lands as
 * spendable balance on their account.
 *
 * Requires transaction.fanId — a guest checkout has no account for the
 * credit to land on. Callers should fall back to issueRefund() (a real
 * provider refund) for any transaction with no fanId, which can only
 * happen for a legacy physical order from before checkout required an
 * account.
 *
 * @param {object} params
 * @param {object} params.transaction - full transaction row (db.getTransaction() shape)
 * @param {string} params.purchaseId - digital_product_purchases.purchase_id, used as the fan-credit idempotency key (see schema_fan_credit_migration.sql) so a retried/duplicate cancellation can never double-credit
 * @param {string} [params.reason]
 * @param {string} [params.initiatedBy]
 * @returns {Promise<{ outcome: 'succeeded'|'failed'|'already_active'|'no_fan_account', refund?: object, newBalance?: string, newCreditBalanceUgx?: string, message?: string }>}
 */
async function issueCreditRefund({ transaction, purchaseId, reason, initiatedBy }) {
  if (!transaction.fanId) {
    return {
      outcome: 'no_fan_account',
      message: 'This order has no linked fan account to credit — issue a real refund instead.',
    };
  }

  const amount   = transaction.totalCharged || transaction.tipAmount;
  const currency = transaction.currency;

  const refundRow = await db.claimRefund({
    transactionId: transaction.transactionId,
    creatorUsername: transaction.creator,
    provider: 'platform_credit',
    amount,
    currency,
    reason,
    initiatedBy,
  });

  if (!refundRow) {
    return { outcome: 'already_active' };
  }

  const completion = await db.completeRefund(refundRow.id, { providerRefundId: null });

  if (!completion.completed) {
    console.error(
      `[refunds] issueCreditRefund: completeRefund() did not apply for ${transaction.transactionId} ` +
      `(refund id: ${refundRow.id}) — no creator debit happened, so this is safe to retry, not a reconciliation case.`
    );
    return { outcome: 'failed', message: 'Could not complete the refund ledger update — please retry.' };
  }

  const credit = await fanCredit.creditFromCancelledOrder({
    fanId: transaction.fanId,
    amount,
    currency,
    purchaseId,
    reason: reason || `Cancelled order refund (tx ${transaction.transactionId})`,
  });

  if (!credit.credited && !credit.alreadyCredited) {
    // The creator has already been debited and the transaction is already
    // 'refunded' at this point — the fan-credit step failing is a partial
    // state, flagged the same way a provider-succeeded-but-ledger-failed
    // case is above, for manual reconciliation (an admin can credit the
    // fan's account by hand from the refund record).
    console.error(
      `[refunds] issueCreditRefund: creator debited and tx refunded for ${transaction.transactionId}, ` +
      `but crediting fan ${transaction.fanId} failed — manual reconciliation required (refund id: ${refundRow.id}).`
    );
  }

  return {
    outcome: 'succeeded',
    refund: completion.refund,
    newBalance: completion.newBalance,
    newCreditBalanceUgx: credit.newBalanceUgx,
  };
}

module.exports = { issueRefund, issueCreditRefund, providerSupportsRefund, REFUND_UNSUPPORTED };
