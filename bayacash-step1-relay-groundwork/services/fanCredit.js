// services/fanCredit.js
//
// Fan platform credit — spendable balance a fan gets when a creator
// cancels a PHYSICAL order (see schema_fan_credit_migration.sql for the
// full design rationale: this is deliberately NOT a general top-up-able
// wallet, only ever funded from money BayaCash already collected and
// held, never withdrawable).
//
// Balances live in services/db.js as UGX (BayaCash's existing canonical
// currency — see services/giftCatalog.js). This module is the only place
// that converts between UGX and whatever currency a specific credit/debit
// is actually happening in, via services/fx.js — db.js itself never touches
// currency conversion, same separation feeEngine/fx already have.

'use strict';

const db = require('./db');
const fx = require('./fx');

/**
 * Read-only check: does the fan's current balance cover `amount` in
 * `currency`? Used by routes/checkout.js to decide whether to even offer
 * the "pay with balance" option before attempting it. This is advisory
 * only — debitForPurchase() re-checks under a row lock at the actual
 * moment of spending, since the balance can move between this check and
 * that debit (e.g. two concurrent credit-funded checkouts).
 *
 * @returns {Promise<{ covers: boolean, balanceInCurrency: string }>}
 */
async function checkCoverage({ fanId, amount, currency }) {
  const balanceUgx = await db.getFanCreditBalance(fanId);
  const amountUgx = await fx.convert(amount, currency, 'UGX');
  const covers = Number(balanceUgx) >= Number(amountUgx);
  const balanceInCurrency = await fx.convert(balanceUgx, 'UGX', currency);
  return { covers, balanceInCurrency };
}

/**
 * Spends platform credit toward a checkout. Called from
 * routes/checkout.js only after a transaction row already exists (same
 * "insert first, then side-effect, fail closed on error" order as every
 * other money-moving path here) — sourceTransactionId ties the debit back
 * to that transaction for audit purposes.
 *
 * @returns {Promise<{ ok: boolean, reason?: string, newBalanceUgx?: string }>}
 */
async function debitForPurchase({ fanId, amount, currency, reason, sourceTransactionId }) {
  const amountUgx = await fx.convert(amount, currency, 'UGX');
  const result = await db.debitFanAccount({
    fanId,
    amountUgx: Number(amountUgx).toFixed(2),
    reason,
    sourceTransactionId,
  });
  if (!result.debited) {
    return { ok: false, reason: result.reason };
  }
  return { ok: true, newBalanceUgx: result.newBalanceUgx };
}

/**
 * Credits a fan's balance from a cancelled PHYSICAL order. Called from
 * routes/products.js's order-cancellation handler. Idempotent per
 * purchaseId — see db.creditFanAccount()'s unique-constraint guard — so a
 * retried or double-submitted cancellation can never double-credit.
 *
 * @returns {Promise<{ credited: boolean, alreadyCredited?: boolean, newBalanceUgx?: string }>}
 */
async function creditFromCancelledOrder({ fanId, amount, currency, purchaseId, reason }) {
  const amountUgx = await fx.convert(amount, currency, 'UGX');
  return db.creditFanAccount({
    fanId,
    amountUgx: Number(amountUgx).toFixed(2),
    reason,
    sourcePurchaseId: purchaseId,
  });
}

/**
 * Fan-facing balance read, converted into whatever currency the fan's app
 * is displaying (defaults to UGX, the canonical storage currency, if none
 * given). Used by GET /api/fans/me/credit.
 */
async function getBalance({ fanId, currency }) {
  const balanceUgx = await db.getFanCreditBalance(fanId);
  const targetCurrency = currency || 'UGX';
  const balance = await fx.convert(balanceUgx, 'UGX', targetCurrency);
  return { balanceUgx, currency: targetCurrency, balance };
}

module.exports = {
  checkCoverage,
  debitForPurchase,
  creditFromCancelledOrder,
  getBalance,
};
