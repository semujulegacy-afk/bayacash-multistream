// services/cryptoPayoutQueueMonitor.js
//
// Alerts ops when creator crypto withdrawals are piling up waiting on the
// manual 2FA step, instead of relying on an admin remembering to open
// admin.html and check. See GET /api/admin/crypto/payouts/pending
// (routes/admin.js) and services/providers/nowpayments.js disburse(): every
// crypto withdrawal is sent to NOWPayments with 2FA enabled by default, and
// sits 'pending' until an admin reads the code NOWPayments emails to the
// account and confirms it via POST /api/admin/crypto/payouts/verify. Same
// "an admin has to actively work this or it quietly gets worse" shape as
// the KYC and dispute queues (services/kycQueueMonitor.js,
// services/disputeQueueMonitor.js) — except the failure mode here isn't a
// slow admin response costing a creator a few extra days, it's NOWPayments
// auto-rejecting the payout within ~1 hour of send. Miss the window and the
// creator's crypto balance gets refunded (routes/webhooks.js POST
// /nowpayments/payout) instead of actually paid out — a real, avoidable
// failure, not just a delay.
//
// Two independent triggers, either one fires an alert:
//   - queue DEPTH — pending count >= CRYPTO_PAYOUT_QUEUE_ALERT_COUNT. Even a
//     handful piling up matters more here than for the KYC/dispute queues,
//     because this queue is supposed to clear within an hour per item —
//     several sitting together usually means nobody's checked in a while.
//   - AUTO-REJECT window — a payout's age against NOWPayments' own ~1h
//     auto-reject deadline (CRYPTO_PAYOUT_AUTO_REJECT_MINUTES). Split into
//     "approaching" (within CRYPTO_PAYOUT_ALERT_WITHIN_MINUTES of that
//     deadline) and "breached" (already past it). A "breached" entry still
//     showing 'pending' here usually just means the auto-reject/refund
//     webhook hasn't landed yet — but it's worth flagging distinctly rather
//     than silently assumed to resolve itself, the same reasoning as the
//     withdrawal SLA monitor treating a breach as worse than "approaching".
//
// DETECTION ONLY — mirrors every other monitor in this family
// (services/kycQueueMonitor.js, services/withdrawalSlaMonitor.js,
// services/disputeQueueMonitor.js): this never touches a transaction row
// or calls NOWPayments itself, it only pages a human. Confirming or
// refunding a payout is exactly the kind of action that belongs in the
// admin-reviewed POST /api/admin/crypto/payouts/verify flow, not a
// scheduler — there's no way to read the 2FA email automatically in the
// first place (see that route's own header comment).
//
// POLL INTERVAL / RE-ALERT COOLDOWN: both far tighter than the other
// monitors in this family (5 minutes / 15 minutes vs. the KYC monitor's
// hourly/6h) because the entire window that matters here is ~1 hour long.
// Checking hourly, like the KYC monitor, could miss the risk window
// entirely between sweeps. Same reset behavior as the others: the cooldown
// clears the moment neither condition holds, so the next real backlog
// pages immediately rather than possibly being swallowed by a stale window.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

const DEFAULT_ALERT_COUNT = parseInt(process.env.CRYPTO_PAYOUT_QUEUE_ALERT_COUNT, 10) || 5;
// NOWPayments doesn't publish an exact auto-reject duration — every mention
// in this codebase (services/providers/nowpayments.js, routes/admin.js) is
// "~1 hour", so that's the default here too. Kept as its own env var rather
// than a shared constant since none of this app's other schedulers import
// from services/providers/.
const DEFAULT_AUTO_REJECT_MINUTES = parseInt(process.env.CRYPTO_PAYOUT_AUTO_REJECT_MINUTES, 10) || 60;
const DEFAULT_ALERT_WITHIN_MINUTES = parseInt(process.env.CRYPTO_PAYOUT_ALERT_WITHIN_MINUTES, 10) || 15;
// Every 5 minutes — the whole risk window is ~60 minutes, so anything
// coarser risks missing it between sweeps entirely, unlike the hourly/30-min
// cadence that's fine for the day-plus windows the other monitors watch.
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const RE_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

let lastAlertAt = null;

function minutesSince(date) {
  return (Date.now() - new Date(date).getTime()) / (60 * 1000);
}

/**
 * Runs one check of the pending crypto payout queue: backlog depth plus
 * any payout approaching or past NOWPayments' own auto-reject deadline.
 * Fires a single ops alert covering whichever condition(s) hold, subject
 * to the re-alert cooldown described above. Always returns the current
 * stats so callers/tests can assert on them without depending on Slack
 * being configured.
 *
 * @param {{alertCount: number, autoRejectMinutes: number, alertWithinMinutes: number}} [opts]
 */
async function checkCryptoPayoutQueueBacklog({
  alertCount = DEFAULT_ALERT_COUNT,
  autoRejectMinutes = DEFAULT_AUTO_REJECT_MINUTES,
  alertWithinMinutes = DEFAULT_ALERT_WITHIN_MINUTES,
} = {}) {
  const pending = await db.listPendingCryptoPayouts();

  const withAge = pending.map(tx => ({
    transactionId: tx.transactionId,
    creator:       tx.creator,
    coin:          tx.cryptoCoin,
    amount:        tx.withdrawAmount,
    ageMinutes:    minutesSince(tx.timestamp),
  }));

  const breached    = withAge.filter(tx => tx.ageMinutes >= autoRejectMinutes);
  const approaching  = withAge.filter(tx =>
    tx.ageMinutes < autoRejectMinutes && tx.ageMinutes >= autoRejectMinutes - alertWithinMinutes
  );

  const count = pending.length;
  const overDepth = count >= alertCount;
  const hasDeadlineRisk = breached.length > 0 || approaching.length > 0;

  if (!overDepth && !hasDeadlineRisk) {
    // Healthy again — clear the cooldown so the *next* incident pages
    // immediately instead of possibly being swallowed by a stale window.
    lastAlertAt = null;
    return { count, breached, approaching, overDepth, alerted: false };
  }

  const withinCooldown = lastAlertAt !== null && (Date.now() - lastAlertAt) < RE_ALERT_COOLDOWN_MS;
  if (withinCooldown) {
    return { count, breached, approaching, overDepth, alerted: false };
  }

  const lines = [];
  if (overDepth) {
    lines.push(`${count} crypto payout(s) pending 2FA confirmation (alert threshold: ${alertCount}).`);
  }
  if (breached.length > 0) {
    lines.push(`${breached.length} payout(s) are PAST NOWPayments' ~${autoRejectMinutes}min auto-reject window but still showing pending here — check whether the payout webhook has actually landed yet:`);
    for (const tx of breached.slice(0, 10)) {
      lines.push(`  • ${tx.transactionId} (@${tx.creator}): ${tx.amount} ${String(tx.coin).toUpperCase()} — ${Math.round(tx.ageMinutes)}min old`);
    }
    if (breached.length > 10) lines.push(`  ...and ${breached.length - 10} more.`);
  }
  if (approaching.length > 0) {
    lines.push(`${approaching.length} payout(s) approaching the auto-reject window within ${alertWithinMinutes}min:`);
    for (const tx of approaching.slice(0, 10)) {
      lines.push(`  • ${tx.transactionId} (@${tx.creator}): ${tx.amount} ${String(tx.coin).toUpperCase()} — ${Math.round(autoRejectMinutes - tx.ageMinutes)}min remaining`);
    }
    if (approaching.length > 10) lines.push(`  ...and ${approaching.length - 10} more.`);
  }
  lines.push(
    '',
    `Confirm with the code from the NOWPayments account email/authenticator via admin.html → "Crypto payouts", ` +
    `or GET /api/admin/crypto/payouts/pending then POST /api/admin/crypto/payouts/verify. Missing the window means ` +
    `the creator gets refunded instead of paid — not just delayed. Further alerts are suppressed for ` +
    `${Math.round(RE_ALERT_COOLDOWN_MS / 60000)}min while any condition persists.`
  );

  const title = breached.length > 0
    ? `${breached.length} crypto payout(s) past the auto-reject window`
    : approaching.length > 0
      ? `${approaching.length} crypto payout(s) approaching auto-reject`
      : `Crypto payout queue is backing up (${count} pending)`;

  try {
    await sendOpsAlert(title, lines.join('\n'));
  } finally {
    // Set the cooldown even if the alert itself failed (e.g. Slack down)
    // — a dead webhook shouldn't turn into a retry storm on every sweep.
    lastAlertAt = Date.now();
  }

  return { count, breached, approaching, overDepth, alerted: true };
}

let intervalHandle = null;

/**
 * Starts the background crypto-payout-queue check loop — runs once
 * immediately (so a restart doesn't leave an existing backlog unnoticed
 * for a full poll interval), then on a fixed schedule. Call once at boot,
 * alongside the other schedulers in server.js.
 */
function startCryptoPayoutQueueMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkCryptoPayoutQueueBacklog().catch(err =>
    console.error('[crypto-payout-queue-monitor] Initial check failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkCryptoPayoutQueueBacklog().catch(err =>
      console.error('[crypto-payout-queue-monitor] Scheduled check failed:', err.message)
    );
  }, intervalMs);
  console.log(`[crypto-payout-queue-monitor] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopCryptoPayoutQueueMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkCryptoPayoutQueueBacklog,
  startCryptoPayoutQueueMonitor,
  stopCryptoPayoutQueueMonitor,
};
