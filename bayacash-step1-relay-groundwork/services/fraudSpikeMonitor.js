// services/fraudSpikeMonitor.js
//
// Alerts ops when the flagged/blocked rate in fraud_tip_attempts spikes,
// instead of relying on an admin remembering to open admin.html and check
// GET /api/admin/fraud/attempts. See services/fraudCheck.js for the actual
// rules this log is filled by — CONTACT_DECLINE is the only thing that
// ever blocks a tip (repeated real provider declines on the same email);
// CONTACT_PER_CREATOR, CONTACT_FANOUT, and IP_FANOUT only flag, they never
// block. Flagged fans are never stopped from tipping — the whole point of
// this monitor is to make sure a human actually looks at what's piling up
// in that log, since nothing in fraudCheck.js itself acts on a flag beyond
// writing the row.
//
// DIFFERENT SHAPE from every other monitor in this family
// (services/kycQueueMonitor.js, services/withdrawalSlaMonitor.js,
// services/disputeQueueMonitor.js, services/cryptoPayoutQueueMonitor.js,
// services/refundQueueMonitor.js). Those all watch a QUEUE — rows that sit
// in a state until an admin resolves them, so depth and age are the
// meaningful signals. fraud_tip_attempts is an append-only LOG — no row is
// ever "resolved", there's no admin action that clears one — so a queue's
// depth/age framing doesn't apply here at all. What matters is the recent
// RATE: is the flagged/blocked volume spiking right now, the kind of
// pattern that's actionable in the next few minutes, not the next few
// hours.
//
// A raw total alone can hide the real signal: 30 flagged attempts spread
// evenly across 30 IPs and 30 creators over 15 minutes looks very
// different from 30 attempts hitting one creator from one IP in the same
// window — the first could just be an unusually busy period, the second
// looks like an actual attack. db.getFraudAttemptSpikeStats() already
// returns the total alongside a top-5 breakdown by IP and by creator, so
// this monitor checks both: the aggregate count AND whether any single
// IP/creator alone is responsible for an outsized share of it.
//
// DETECTION ONLY — mirrors every other monitor in this family: this never
// touches a fraud_tip_attempts row, never blocks or bans an IP/contact/
// creator, it only pages a human. Blocking already happens synchronously,
// inline, in services/fraudCheck.js at request time — deciding to act on a
// pattern this monitor surfaces (e.g. manually reviewing a creator's
// recent tips, contacting a payment provider) is a judgment call that
// belongs with an admin, not a scheduler.
//
// POLL INTERVAL / RE-ALERT COOLDOWN: the fastest cadence in this monitor
// family (every 5 minutes / 15-minute cooldown) — closer to the crypto
// payout monitor's urgency than the refund monitor's, because an actual
// attack is fast-moving and the whole point is catching it while it's
// still happening, not hours later. Same reset behavior as the others: the
// cooldown clears the moment the rate drops back under every threshold, so
// the next real spike pages immediately rather than possibly being
// swallowed by a stale window.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

const DEFAULT_WINDOW_MINUTES     = parseInt(process.env.FRAUD_SPIKE_WINDOW_MINUTES, 10) || 15;
const DEFAULT_TOTAL_ALERT_COUNT  = parseInt(process.env.FRAUD_SPIKE_TOTAL_ALERT_COUNT, 10) || 25;
// Lower than the total threshold on purpose — one IP or one creator
// accounting for a big share of the window on its own is a stronger
// signal than the aggregate crossing a higher bar spread across many.
const DEFAULT_SINGLE_ALERT_COUNT = parseInt(process.env.FRAUD_SPIKE_SINGLE_ALERT_COUNT, 10) || 10;
// Every 5 minutes — the shortest interval in this monitor family. A
// 15-minute detection window checked only every hour (the KYC monitor's
// cadence) could miss most of an attack between sweeps; 5 minutes keeps
// the sweep interval well inside the window it's evaluating.
const DEFAULT_INTERVAL_MS  = 5 * 60 * 1000;
const RE_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

let lastAlertAt = null;

/**
 * Runs one check of the recent flagged/blocked rate. Fires a single ops
 * alert if the aggregate count or any single IP/creator crosses its
 * threshold, subject to the re-alert cooldown described above. Always
 * returns the current stats so callers/tests can assert on them without
 * depending on Slack being configured.
 *
 * @param {{windowMinutes: number, totalAlertCount: number, singleAlertCount: number}} [opts]
 */
async function checkFraudAttemptSpike({
  windowMinutes = DEFAULT_WINDOW_MINUTES,
  totalAlertCount = DEFAULT_TOTAL_ALERT_COUNT,
  singleAlertCount = DEFAULT_SINGLE_ALERT_COUNT,
} = {}) {
  const stats = await db.getFraudAttemptSpikeStats({ windowMinutes });
  const { count, byIp, byCreator } = stats;

  const overTotal = count >= totalAlertCount;
  const hotIps      = byIp.filter(r => r.count >= singleAlertCount);
  const hotCreators = byCreator.filter(r => r.count >= singleAlertCount);
  const hasConcentrationRisk = hotIps.length > 0 || hotCreators.length > 0;

  if (!overTotal && !hasConcentrationRisk) {
    // Healthy again — clear the cooldown so the *next* spike pages
    // immediately instead of possibly being swallowed by a stale window.
    lastAlertAt = null;
    return { count, byIp, byCreator, overTotal, hotIps, hotCreators, alerted: false };
  }

  const withinCooldown = lastAlertAt !== null && (Date.now() - lastAlertAt) < RE_ALERT_COOLDOWN_MS;
  if (withinCooldown) {
    return { count, byIp, byCreator, overTotal, hotIps, hotCreators, alerted: false };
  }

  const lines = [];
  if (overTotal) {
    lines.push(`${count} flagged/blocked tip attempt(s) in the last ${windowMinutes}min (alert threshold: ${totalAlertCount}).`);
  }
  if (hotIps.length > 0) {
    lines.push(`Single IP(s) responsible for an outsized share:`);
    for (const r of hotIps.slice(0, 5)) {
      lines.push(`  • ${r.ip}: ${r.count} attempt(s)`);
    }
  }
  if (hotCreators.length > 0) {
    lines.push(`Single creator(s) targeted disproportionately:`);
    for (const r of hotCreators.slice(0, 5)) {
      lines.push(`  • @${r.creator}: ${r.count} attempt(s)`);
    }
  }
  lines.push(
    '',
    `Nothing here has been blocked automatically beyond what services/fraudCheck.js already does at ` +
    `request time (repeated real provider declines, same email, is the only hard block — everything ` +
    `else in this alert was allowed to proceed and only flagged for review). Review in admin.html → ` +
    `"Fraud attempts", or GET /api/admin/fraud/attempts. Further alerts are suppressed for ` +
    `${Math.round(RE_ALERT_COOLDOWN_MS / 60000)}min while the rate remains elevated.`
  );

  const title = hasConcentrationRisk
    ? `Fraud attempts concentrated on ${hotIps.length > 0 ? 'one IP' : 'one creator'}`
    : `Fraud attempt rate is spiking (${count} in ${windowMinutes}min)`;

  try {
    await sendOpsAlert(title, lines.join('\n'));
  } finally {
    // Set the cooldown even if the alert itself failed (e.g. Slack down)
    // — a dead webhook shouldn't turn into a retry storm on every sweep.
    lastAlertAt = Date.now();
  }

  return { count, byIp, byCreator, overTotal, hotIps, hotCreators, alerted: true };
}

let intervalHandle = null;

/**
 * Starts the background fraud-spike check loop — runs once immediately
 * (so a restart doesn't leave an in-progress spike unnoticed for a full
 * poll interval), then on a fixed schedule. Call once at boot, alongside
 * the other schedulers in server.js.
 */
function startFraudSpikeMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkFraudAttemptSpike().catch(err =>
    console.error('[fraud-spike-monitor] Initial check failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkFraudAttemptSpike().catch(err =>
      console.error('[fraud-spike-monitor] Scheduled check failed:', err.message)
    );
  }, intervalMs);
  console.log(`[fraud-spike-monitor] Scheduler started — checking every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopFraudSpikeMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkFraudAttemptSpike,
  startFraudSpikeMonitor,
  stopFraudSpikeMonitor,
};
