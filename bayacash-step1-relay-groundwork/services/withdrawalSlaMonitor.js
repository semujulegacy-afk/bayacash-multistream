// services/withdrawalSlaMonitor.js
//
// Alerts ops when pending withdrawals are approaching, or have already
// breached, the 48h processing SLA (see the slaDeadline computed at
// creation time in routes/payouts.js). GET /api/admin/withdrawals/at-risk
// already computed this exact "at risk" set — but only when an admin
// happened to load it. This runs the same check on a timer and pages
// Slack instead, same reasoning as services/kycQueueMonitor.js: a queue
// that only gets checked when someone remembers to look isn't actually
// being monitored.
//
// This one is a step more urgent than the KYC queue: a breached
// withdrawal SLA isn't "might cause a problem eventually" the way a
// growing KYC backlog is — it's a creator who was told 48 hours and has
// now waited longer, an SLA violation that has already happened, not one
// that's merely approaching. Every check run therefore separates
// "breached" from "approaching" in the alert so ops can triage by
// severity rather than treating the whole set as equally urgent.
//
// DETECTION ONLY — mirrors services/reconciliation.js and
// services/kycQueueMonitor.js: this never touches a transaction row or
// pushes a withdrawal through, it only pages a human. Pushing a stuck
// withdrawal through by hand is exactly the kind of one-off action that
// belongs in an admin's own hands (see reconciliation.js's header comment
// for the general argument against a timer-driven job touching balances).
//
// RE-ALERT COOLDOWN: shorter than the KYC monitor's (2h vs 6h) — a
// breached SLA is actively getting worse for the creator every hour it's
// unresolved, so ops should be reminded more often than for a KYC
// submission that's merely waiting. Same reset behavior as the KYC
// monitor: the cooldown clears the moment nothing is at risk anymore, so
// the *next* time something crosses into the risk window it pages
// immediately rather than possibly being swallowed by a stale window.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

// Matches the SLA_HOURS constant in routes/admin.js's /withdrawals/at-risk
// and the 48h window computed in routes/payouts.js — kept as its own
// constant here (rather than importing across a route file) since none of
// this app's other schedulers import from routes/.
const DEFAULT_SLA_HOURS         = 48;
const DEFAULT_ALERT_WITHIN_HOURS = parseFloat(process.env.WITHDRAWAL_SLA_ALERT_WITHIN_HOURS) || 6;
// Every 30 minutes — closer to real-time than the KYC monitor's hourly
// cadence, since the risk window itself defaults to 6 hours; checking
// only hourly would mean up to a sixth of that warning window could pass
// unnoticed between sweeps.
const DEFAULT_INTERVAL_MS  = 30 * 60 * 1000;
const RE_ALERT_COOLDOWN_MS = 2 * 60 * 60 * 1000;

let lastAlertAt = null;

/**
 * Runs one check of pending withdrawals against the SLA window. Fires a
 * single ops alert, split into breached vs. approaching, if anything is
 * at risk — subject to the re-alert cooldown described above. Always
 * returns the current at-risk set, whether or not an alert fired, so
 * callers/tests can assert on it without depending on Slack being
 * configured.
 *
 * @param {{withinHours: number, slaHours: number}} [opts]
 */
async function checkWithdrawalSla({
  withinHours = DEFAULT_ALERT_WITHIN_HOURS,
  slaHours = DEFAULT_SLA_HOURS,
} = {}) {
  const atRisk = await db.getAtRiskWithdrawals({ withinHours, slaHours });

  const breached    = atRisk.filter(w => w.hoursRemaining < 0);
  const approaching  = atRisk.filter(w => w.hoursRemaining >= 0);

  if (atRisk.length === 0) {
    // Healthy again — clear the cooldown so the *next* risk window entry
    // pages immediately instead of possibly being swallowed by a stale
    // window left over from a prior incident.
    lastAlertAt = null;
    return { atRisk, breached, approaching, alerted: false };
  }

  const withinCooldown = lastAlertAt !== null && (Date.now() - lastAlertAt) < RE_ALERT_COOLDOWN_MS;
  if (withinCooldown) {
    return { atRisk, breached, approaching, alerted: false };
  }

  const lines = [];
  if (breached.length > 0) {
    lines.push(`${breached.length} withdrawal(s) have ALREADY BREACHED the ${slaHours}h SLA:`);
    for (const w of breached.slice(0, 10)) {
      lines.push(`  • ${w.transactionId} (@${w.creator}): ${w.amount} ${w.currency} — ${Math.abs(w.hoursRemaining)}h overdue`);
    }
    if (breached.length > 10) lines.push(`  ...and ${breached.length - 10} more.`);
  }
  if (approaching.length > 0) {
    lines.push(`${approaching.length} withdrawal(s) approaching the deadline within ${withinHours}h:`);
    for (const w of approaching.slice(0, 10)) {
      lines.push(`  • ${w.transactionId} (@${w.creator}): ${w.amount} ${w.currency} — ${w.hoursRemaining}h remaining`);
    }
    if (approaching.length > 10) lines.push(`  ...and ${approaching.length - 10} more.`);
  }
  lines.push(
    '',
    `Review in admin.html → "Withdrawals at risk", or GET /api/admin/withdrawals/at-risk. ` +
    `Further alerts are suppressed for ${Math.round(RE_ALERT_COOLDOWN_MS / 3600000)}h while any withdrawal remains at risk.`
  );

  const title = breached.length > 0
    ? `${breached.length} withdrawal(s) have breached the processing SLA`
    : `${approaching.length} withdrawal(s) approaching the processing SLA`;

  try {
    await sendOpsAlert(title, lines.join('\n'));
  } finally {
    // Set the cooldown even if the alert itself failed (e.g. Slack down)
    // — a dead webhook shouldn't turn into a retry storm on every sweep.
    lastAlertAt = Date.now();
  }

  return { atRisk, breached, approaching, alerted: true };
}

let intervalHandle = null;

/**
 * Starts the background SLA-check loop — runs once immediately (so a
 * restart doesn't leave an existing breach unnoticed for a full poll
 * interval), then on a fixed schedule. Call once at boot, alongside the
 * other schedulers in server.js.
 */
function startWithdrawalSlaMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkWithdrawalSla().catch(err =>
    console.error('[withdrawal-sla-monitor] Initial check failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkWithdrawalSla().catch(err =>
      console.error('[withdrawal-sla-monitor] Scheduled check failed:', err.message)
    );
  }, intervalMs);
  console.log(`[withdrawal-sla-monitor] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopWithdrawalSlaMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkWithdrawalSla,
  startWithdrawalSlaMonitor,
  stopWithdrawalSlaMonitor,
};
