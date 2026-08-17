// services/kycQueueMonitor.js
//
// Alerts ops when the KYC manual-review queue is backing up, instead of
// relying on an admin remembering to open admin.html and check. Dojah's
// automated checks are frequently non-decisional by design — document
// analysis and the no-coverage fallback both always leave a submission
// 'pending' for a human (see README's "Identity verification" section) —
// so a meaningful share of submissions land in this queue no matter how
// well Dojah itself is behaving. If nobody's actively working it, it can
// quietly grow for days while creators sit blocked on a payout that's
// gated on kyc_status. This is the notification half of the admin
// fallback the queue exists for in the first place.
//
// DETECTION ONLY — mirrors services/reconciliation.js: this never touches
// a creator's KYC status or the queue itself, it only pages a human via
// sendOpsAlert (Slack). Best-effort throughout, same as every other
// scheduler in this codebase — a bad sweep must never crash the process
// or take down anything already running.
//
// Two independent triggers, either one fires an alert:
//   - queue DEPTH — pending count >= KYC_QUEUE_ALERT_COUNT
//   - queue AGE   — the oldest pending submission has been waiting
//                    >= KYC_QUEUE_ALERT_AGE_HOURS
// Depth alone can miss a real problem (a handful of submissions stuck for
// a week can still sit under a depth threshold sized for normal volume),
// and age alone can miss a different one (a sudden flood of same-day
// submissions where none has individually aged out yet). Checking both
// catches either failure mode.
//
// RE-ALERT COOLDOWN: once fired, this won't fire again for
// RE_ALERT_COOLDOWN_MS even if the backlog persists across further
// sweeps — an admin who's already been paged doesn't need the same page
// every hour for a queue they're presumably already working through. The
// cooldown resets the moment the queue drops back under both thresholds,
// so the *next* time it backs up pages immediately rather than possibly
// being swallowed by a stale window left over from a prior incident.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

const DEFAULT_ALERT_COUNT     = parseInt(process.env.KYC_QUEUE_ALERT_COUNT, 10) || 20;
const DEFAULT_ALERT_AGE_HOURS = parseInt(process.env.KYC_QUEUE_ALERT_AGE_HOURS, 10) || 24;
// Hourly — same cadence as services/reconciliation.js. A KYC backlog plays
// out over hours-to-days (Dojah delays, admin availability), not minutes,
// so there's no benefit to polling more often, only more DB load.
const DEFAULT_INTERVAL_MS  = 60 * 60 * 1000;
const RE_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

// In-memory only — deliberately not persisted. Worst case on a restart is
// one extra alert for a backlog that was already known about, which is a
// far safer failure mode than a persisted "don't alert" flag surviving a
// deploy and silently swallowing a real incident.
let lastAlertAt = null;

function hoursSince(date) {
  return (Date.now() - new Date(date).getTime()) / (60 * 60 * 1000);
}

/**
 * Runs one check of the pending-KYC queue. Fires a single ops alert if the
 * queue is over-depth or has a submission that's aged past the threshold,
 * subject to the re-alert cooldown described above. Always returns the
 * current stats, whether or not an alert fired, so callers/tests can
 * assert on them without depending on Slack being configured.
 *
 * @param {{alertCount: number, alertAgeHours: number}} [opts]
 */
async function checkKycQueueBacklog({
  alertCount = DEFAULT_ALERT_COUNT,
  alertAgeHours = DEFAULT_ALERT_AGE_HOURS,
} = {}) {
  const stats = await db.getKycQueueStats();
  const { count, oldestSubmittedAt } = stats;

  const oldestAgeHours = oldestSubmittedAt ? hoursSince(oldestSubmittedAt) : 0;
  const overDepth = count >= alertCount;
  const overAge   = oldestSubmittedAt !== null && oldestAgeHours >= alertAgeHours;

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
  if (overDepth) reasons.push(`${count} creator(s) pending (alert threshold: ${alertCount})`);
  if (overAge)   reasons.push(`oldest submission has waited ${oldestAgeHours.toFixed(1)}h (alert threshold: ${alertAgeHours}h)`);

  try {
    await sendOpsAlert(
      'KYC review queue is backing up',
      `${reasons.join('; ')}.\n\n` +
      `Dojah's document-analysis and no-coverage paths never auto-decide — ` +
      `every one of those submissions lands here waiting on a human (see ` +
      `README's "Identity verification" section). Review in admin.html → ` +
      `"KYC review". Further alerts are suppressed for ` +
      `${Math.round(RE_ALERT_COOLDOWN_MS / 3600000)}h while the backlog persists.`
    );
  } finally {
    // Set the cooldown even if the alert itself failed (e.g. Slack is
    // down) — a dead webhook shouldn't turn into a retry storm on every
    // hourly sweep. Console logging inside sendOpsAlert already fires
    // regardless, so the failure isn't silent either way.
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
function startKycQueueMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkKycQueueBacklog().catch(err =>
    console.error('[kyc-queue-monitor] Initial check failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkKycQueueBacklog().catch(err =>
      console.error('[kyc-queue-monitor] Scheduled check failed:', err.message)
    );
  }, intervalMs);
  console.log(`[kyc-queue-monitor] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopKycQueueMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkKycQueueBacklog,
  startKycQueueMonitor,
  stopKycQueueMonitor,
};
