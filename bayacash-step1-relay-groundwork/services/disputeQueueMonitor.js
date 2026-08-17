// services/disputeQueueMonitor.js
//
// Alerts ops when the dispute/chargeback queue needs attention, instead of
// relying on an admin remembering to open admin.html and check. Disputes
// are the sibling queue to KYC and payout retries — same "an admin has to
// actively work this or it quietly gets worse" shape, but disputes carry
// two independent risks that neither of the other two monitors combines:
//
//   - DEPTH — a growing backlog of open disputes, each one representing
//     money already clawed back from a creator's balance (amount_at_risk)
//     that's sitting unresolved.
//   - DEADLINE — each dispute optionally carries the provider's own
//     evidence-submission deadline (respond_by). Missing that deadline
//     isn't "slow", it typically means an automatic loss with the
//     provider — closer in stakes to a withdrawal SLA breach
//     (services/withdrawalSlaMonitor.js) than to a general backlog signal.
//
// Either condition alone fires an alert; when both are true the message
// reports both so ops can see the full picture in one page rather than
// two separate ones a few minutes apart.
//
// DETECTION ONLY — mirrors every other monitor in this file's family
// (services/kycQueueMonitor.js, services/withdrawalSlaMonitor.js,
// services/reconciliation.js): this never touches a dispute row itself,
// it only pages a human. Resolving a dispute (won/lost, evidence
// submitted) is exactly the kind of deliberate, reviewed action that
// belongs in POST /api/admin/disputes/:id/resolve, not a scheduler.
//
// RE-ALERT COOLDOWN: 4 hours — between the KYC monitor's 6h (a stale KYC
// submission getting slightly staler is low-stakes) and the withdrawal
// monitor's 2h (an SLA breach actively worsens by the hour). A dispute
// deadline miss is serious but, unlike a withdrawal, is usually still
// days out even when "at risk", so a 4h reminder cadence is enough to
// keep it visible without paging every sweep. Same reset behavior as the
// other monitors: the cooldown clears the moment neither condition holds,
// so the next real backlog pages immediately.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

const DEFAULT_ALERT_COUNT       = parseInt(process.env.DISPUTE_QUEUE_ALERT_COUNT, 10) || 15;
const DEFAULT_ALERT_WITHIN_HOURS = parseFloat(process.env.DISPUTE_RESPOND_ALERT_WITHIN_HOURS) || 48;
// Hourly — same cadence as the KYC monitor. Dispute evidence deadlines are
// typically days out even once "at risk" (unlike the withdrawal SLA's 6h
// warning window), so there's no benefit to polling more often here.
const DEFAULT_INTERVAL_MS  = 60 * 60 * 1000;
const RE_ALERT_COOLDOWN_MS = 4 * 60 * 60 * 1000;

let lastAlertAt = null;

/**
 * Runs one check of the dispute queue: backlog depth plus any dispute
 * approaching or past its response deadline. Fires a single ops alert
 * covering whichever condition(s) hold, subject to the re-alert cooldown
 * described above. Always returns the current stats so callers/tests can
 * assert on them without depending on Slack being configured.
 *
 * @param {{alertCount: number, alertWithinHours: number}} [opts]
 */
async function checkDisputeQueueBacklog({
  alertCount = DEFAULT_ALERT_COUNT,
  alertWithinHours = DEFAULT_ALERT_WITHIN_HOURS,
} = {}) {
  const [stats, atRiskDeadlines] = await Promise.all([
    db.getDisputeQueueStats(),
    db.getAtRiskDisputes({ withinHours: alertWithinHours }),
  ]);

  const { count, amountAtRisk } = stats;
  const breached   = atRiskDeadlines.filter(d => d.hoursRemaining < 0);
  const approaching = atRiskDeadlines.filter(d => d.hoursRemaining >= 0);

  const overDepth   = count >= alertCount;
  const hasDeadlineRisk = atRiskDeadlines.length > 0;

  if (!overDepth && !hasDeadlineRisk) {
    // Healthy again — clear the cooldown so the *next* incident pages
    // immediately instead of possibly being swallowed by a stale window.
    lastAlertAt = null;
    return { count, amountAtRisk, breached, approaching, overDepth, alerted: false };
  }

  const withinCooldown = lastAlertAt !== null && (Date.now() - lastAlertAt) < RE_ALERT_COOLDOWN_MS;
  if (withinCooldown) {
    return { count, amountAtRisk, breached, approaching, overDepth, alerted: false };
  }

  const lines = [];
  if (overDepth) {
    lines.push(`${count} dispute(s) open (alert threshold: ${alertCount}) — ${amountAtRisk} total at risk.`);
  }
  if (breached.length > 0) {
    lines.push(`${breached.length} dispute(s) have ALREADY MISSED their response deadline:`);
    for (const d of breached.slice(0, 10)) {
      lines.push(`  • ${d.transactionId} (@${d.creator}): ${d.amountAtRisk} ${d.currency} — ${Math.abs(d.hoursRemaining)}h overdue`);
    }
    if (breached.length > 10) lines.push(`  ...and ${breached.length - 10} more.`);
  }
  if (approaching.length > 0) {
    lines.push(`${approaching.length} dispute(s) approaching their response deadline within ${alertWithinHours}h:`);
    for (const d of approaching.slice(0, 10)) {
      lines.push(`  • ${d.transactionId} (@${d.creator}): ${d.amountAtRisk} ${d.currency} — ${d.hoursRemaining}h remaining`);
    }
    if (approaching.length > 10) lines.push(`  ...and ${approaching.length - 10} more.`);
  }
  lines.push(
    '',
    `Review in admin.html → "Disputes", or GET /api/admin/disputes. Missing a response deadline ` +
    `typically means an automatic loss with the provider. Further alerts are suppressed for ` +
    `${Math.round(RE_ALERT_COOLDOWN_MS / 3600000)}h while either condition persists.`
  );

  const title = breached.length > 0
    ? `${breached.length} dispute(s) have missed their response deadline`
    : overDepth
      ? `Dispute queue is backing up (${count} open)`
      : `${approaching.length} dispute(s) approaching their response deadline`;

  try {
    await sendOpsAlert(title, lines.join('\n'));
  } finally {
    // Set the cooldown even if the alert itself failed (e.g. Slack down)
    // — a dead webhook shouldn't turn into a retry storm on every sweep.
    lastAlertAt = Date.now();
  }

  return { count, amountAtRisk, breached, approaching, overDepth, alerted: true };
}

let intervalHandle = null;

/**
 * Starts the background dispute-queue check loop — runs once immediately
 * (so a restart doesn't leave an existing backlog unnoticed for a full
 * poll interval), then on a fixed schedule. Call once at boot, alongside
 * the other schedulers in server.js.
 */
function startDisputeQueueMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkDisputeQueueBacklog().catch(err =>
    console.error('[dispute-queue-monitor] Initial check failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkDisputeQueueBacklog().catch(err =>
      console.error('[dispute-queue-monitor] Scheduled check failed:', err.message)
    );
  }, intervalMs);
  console.log(`[dispute-queue-monitor] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopDisputeQueueMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkDisputeQueueBacklog,
  startDisputeQueueMonitor,
  stopDisputeQueueMonitor,
};
