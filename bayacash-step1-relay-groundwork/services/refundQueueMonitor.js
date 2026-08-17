// services/refundQueueMonitor.js
//
// Alerts ops when the admin-initiated fan-tip refund queue is backing up,
// instead of relying on an admin remembering to open admin.html and check
// GET /api/admin/refunds. See routes/admin.js's "FAN-TIP REFUNDS" section
// and services/refunds.js: a refund is claimed as 'pending', dispatched to
// the provider, and only settles to 'succeeded' or 'failed' once that call
// resolves — for Xendit and NOWPayments specifically, services/refunds.js
// deliberately throws instead of ever completing (Invoice API limitation /
// blockchain irreversibility), so those rows can sit 'pending' indefinitely
// until an admin handles them out-of-band. Same "an admin has to actively
// work this or it quietly gets worse" shape as the KYC, withdrawal, dispute,
// and crypto-payout queues (services/kycQueueMonitor.js,
// services/withdrawalSlaMonitor.js, services/disputeQueueMonitor.js,
// services/cryptoPayoutQueueMonitor.js).
//
// LOWER URGENCY than those siblings, deliberately reflected in this
// monitor's thresholds and cadence: a stuck refund has no external
// deadline forcing it — no auto-reject, no SLA, no provider clock running
// against BayaCash. The fan already has their tip reversed from the
// creator's side in every case that matters (dispute clawback already
// happened via the webhook path); this queue is purely "did the refund
// provider call actually go through", so a slower admin response doesn't
// compound the way a missed 2FA window or SLA breach does.
//
// Two independent triggers, either one fires an alert, mirroring
// services/kycQueueMonitor.js exactly (depth + age, no deadline dimension
// — there's no equivalent of a dispute's respond_by or a crypto payout's
// auto-reject window here):
//   - queue DEPTH — pending count >= REFUND_QUEUE_ALERT_COUNT
//   - queue AGE   — the oldest pending refund has been waiting
//                    >= REFUND_QUEUE_ALERT_AGE_HOURS
//
// DETECTION ONLY — mirrors every other monitor in this family: this never
// touches a refund row itself, it only pages a human. Retrying or manually
// resolving a stuck refund is exactly the kind of reviewed action that
// belongs in an admin's own hands (POST /api/admin/transactions/:id/refund
// for a fresh attempt), not a scheduler.
//
// POLL INTERVAL / RE-ALERT COOLDOWN: the slowest-cadence monitor in this
// family (every 2 hours / 12h cooldown, vs. the KYC monitor's hourly/6h) —
// consistent with having no external clock working against it. There's no
// benefit to polling more often here, only more DB load.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

const DEFAULT_ALERT_COUNT     = parseInt(process.env.REFUND_QUEUE_ALERT_COUNT, 10) || 15;
const DEFAULT_ALERT_AGE_HOURS = parseInt(process.env.REFUND_QUEUE_ALERT_AGE_HOURS, 10) || 48;
// Every 2 hours — deliberately the slowest sweep in this monitor family,
// since nothing here is racing an external deadline the way the crypto
// payout or dispute queues are.
const DEFAULT_INTERVAL_MS  = 2 * 60 * 60 * 1000;
const RE_ALERT_COOLDOWN_MS = 12 * 60 * 60 * 1000;

// In-memory only, same tradeoff as the other monitors — worst case on a
// restart is one extra alert for a backlog that was already known about.
let lastAlertAt = null;

function hoursSince(date) {
  return (Date.now() - new Date(date).getTime()) / (60 * 60 * 1000);
}

/**
 * Runs one check of the pending-refund queue. Fires a single ops alert if
 * the queue is over-depth or has a refund that's aged past the threshold,
 * subject to the re-alert cooldown described above. Always returns the
 * current stats, whether or not an alert fired, so callers/tests can
 * assert on them without depending on Slack being configured.
 *
 * @param {{alertCount: number, alertAgeHours: number}} [opts]
 */
async function checkRefundQueueBacklog({
  alertCount = DEFAULT_ALERT_COUNT,
  alertAgeHours = DEFAULT_ALERT_AGE_HOURS,
} = {}) {
  const stats = await db.getRefundQueueStats();
  const { count, oldestCreatedAt } = stats;

  const oldestAgeHours = oldestCreatedAt ? hoursSince(oldestCreatedAt) : 0;
  const overDepth = count >= alertCount;
  const overAge   = oldestCreatedAt !== null && oldestAgeHours >= alertAgeHours;

  if (!overDepth && !overAge) {
    // Healthy again — clear the cooldown so the *next* backlog pages
    // immediately instead of possibly being swallowed by a stale window.
    lastAlertAt = null;
    return { ...stats, oldestAgeHours, overDepth, overAge, alerted: false };
  }

  const withinCooldown = lastAlertAt !== null && (Date.now() - lastAlertAt) < RE_ALERT_COOLDOWN_MS;
  if (withinCooldown) {
    return { ...stats, oldestAgeHours, overDepth, overAge, alerted: false };
  }

  const reasons = [];
  if (overDepth) reasons.push(`${count} refund(s) pending (alert threshold: ${alertCount})`);
  if (overAge)   reasons.push(`oldest refund has waited ${oldestAgeHours.toFixed(1)}h (alert threshold: ${alertAgeHours}h)`);

  try {
    await sendOpsAlert(
      'Refund queue is backing up',
      `${reasons.join('; ')}.\n\n` +
      `Xendit and NOWPayments refunds never auto-complete (see services/refunds.js's ` +
      `deliberate throw for both — Invoice API limitation and blockchain irreversibility ` +
      `respectively), so those rows only ever clear via manual admin follow-up. Review in ` +
      `admin.html → "Refunds", or GET /api/admin/refunds. Further alerts are suppressed for ` +
      `${Math.round(RE_ALERT_COOLDOWN_MS / 3600000)}h while the backlog persists.`
    );
  } finally {
    // Set the cooldown even if the alert itself failed (e.g. Slack is
    // down) — a dead webhook shouldn't turn into a retry storm on every
    // sweep. Console logging inside sendOpsAlert already fires regardless,
    // so the failure isn't silent either way.
    lastAlertAt = Date.now();
  }

  return { ...stats, oldestAgeHours, overDepth, overAge, alerted: true };
}

let intervalHandle = null;

/**
 * Starts the background backlog-check loop — runs once immediately (so a
 * restart doesn't leave an existing backlog unnoticed for a full poll
 * interval), then on a fixed schedule. Call once at boot, alongside the
 * other schedulers in server.js.
 */
function startRefundQueueMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkRefundQueueBacklog().catch(err =>
    console.error('[refund-queue-monitor] Initial check failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkRefundQueueBacklog().catch(err =>
      console.error('[refund-queue-monitor] Scheduled check failed:', err.message)
    );
  }, intervalMs);
  console.log(`[refund-queue-monitor] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopRefundQueueMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkRefundQueueBacklog,
  startRefundQueueMonitor,
  stopRefundQueueMonitor,
};
