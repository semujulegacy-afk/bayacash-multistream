// services/widgetKycExpiryMonitor.js
//
// Handles stuck/abandoned Dojah eKYC widget sessions. Unlike the typed
// POST /kyc/submit flow, nothing currently moves a widget session out of
// kyc_widget_status = 'Ongoing' unless one of three things happens: Dojah
// sends the signed webhook (routes/webhooks.js POST /dojah), the creator
// reopens the dashboard and GET /kyc/widget/status does a live re-fetch,
// or an admin manually intervenes. A creator who opens the widget and
// simply never finishes — closes the tab, loses connectivity mid-flow,
// walks away — triggers none of those, so kyc_widget_status just sits at
// 'Ongoing' forever with no expiry. That's not merely cosmetic: it leaves
// admins unable to tell, from the data alone, whether a given creator is
// still actively mid-verification or gave up hours/days ago, and it means
// kyc_widget_created_at silently keeps growing for a session nobody outside
// Dojah's own systems (and, per its docs, even Dojah's stated widget
// vocabulary already has a name for this — 'Abandoned') can ever actually
// resolve.
//
// This scheduler is the fourth path: a periodic sweep that finds sessions
// stuck at 'Ongoing' past a timeout, gives each ONE last best-effort live
// check with Dojah (in case a webhook was simply missed and there's a real
// decisive result waiting), and — if that comes back with nothing new —
// marks the session 'Abandoned' locally. That term is deliberately reused
// rather than invented: schema_dojah_widget_kyc_migration.sql's
// kyc_widget_status column comment already documents Dojah's own five
// verification_status values as Ongoing/Completed/Pending/Failed/Abandoned,
// so a session this app times out reads identically to one Dojah itself
// reported as abandoned, everywhere kyc_widget_status is displayed
// (admin.html, GET /kyc/widget/status, etc).
//
// UNLIKE services/kycQueueMonitor.js and services/withdrawalSlaMonitor.js
// (detection-only — see their headers), this one DOES mutate a row: it
// writes kyc_widget_status = 'Abandoned' via the idempotent, race-guarded
// db.expireWidgetKycSession(). That's a deliberately narrow exception to
// "timer-driven jobs shouldn't touch things" (services/reconciliation.js's
// argument): this never touches money, never touches kyc_status (the
// field payouts actually gate on — see kycBlockReason() in
// routes/payouts.js), and the write itself is a no-op the instant the
// underlying row has moved on (matching reference_id + still 'Ongoing').
// The closest precedent for a mutating scheduler in this codebase is
// services/scheduledPayouts.js, which imports from routes/payouts.js the
// same way this file does.
//
// Never blocks the creator from trying again: GET /kyc/widget/config
// already re-issues a fresh reference_id regardless of the current
// kyc_widget_status (db.js createWidgetKycReference's own comment says as
// much), so expiring a stale session here is purely about giving it an
// honest, bounded status — not a gate a creator has to clear first.
//
// Best-effort throughout, same convention as every other scheduler here: a
// bad row or a Dojah outage must never crash the sweep or stop the rest of
// the batch from being processed.

const db = require('./db');
const dojah = require('./providers/dojah');
const notifications = require('./notifications');
// Shared with routes/webhooks.js POST /dojah and GET /kyc/widget/status —
// all three entry points into the widget's auto-verify decision must use
// the exact same rule (see applyWidgetKycResult's own comment in
// routes/payouts.js). Requiring a route file from a service mirrors
// services/scheduledPayouts.js's require of kycBlockReason/
// resolvePayoutProvider from the same file — routes/payouts.js does not
// require this file back, so there's no circular dependency.
const { applyWidgetKycResult } = require('../routes/payouts');

// How long a widget session can sit at 'Ongoing' before it's considered
// abandoned. Generous on purpose: the widget flow itself takes minutes,
// but a creator might open it, get distracted, and come back later the
// same day — 24h comfortably covers that without also leaving genuinely
// stuck sessions unresolved for very long.
const DEFAULT_TIMEOUT_HOURS = parseFloat(process.env.WIDGET_KYC_SESSION_TIMEOUT_HOURS) || 24;
// Caps how many stale sessions one sweep will process — each one may
// involve a live Dojah API call, so an unbounded batch on a large backlog
// could make a single sweep run long. db.getStaleWidgetKycSessions()
// orders oldest-first, so a capped sweep still always makes progress on
// the longest-stuck sessions, and any leftover just gets picked up next
// run.
const DEFAULT_BATCH_LIMIT = parseInt(process.env.WIDGET_KYC_EXPIRY_BATCH_LIMIT, 10) || 200;
// Hourly — same cadence as services/kycQueueMonitor.js. A widget session
// going stale plays out over hours, not minutes, so there's no benefit to
// polling more often, only more DB/Dojah load.
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;

// Processes a single stale ('Ongoing' past the timeout) widget session.
// Never throws — any failure is logged and treated as "nothing resolved
// this sweep", so the caller can move on to the next row.
async function expireOneSession(creator) {
  const referenceId = creator.kycWidgetReferenceId;

  // One last best-effort reconciliation before writing this off — the
  // exact same live re-fetch GET /kyc/widget/status uses, in case Dojah
  // actually has a decisive result and the only thing missing was the
  // webhook. Skipped entirely if Dojah isn't configured, matching every
  // other fallback in this codebase for that case.
  if (referenceId && dojah.isConfigured()) {
    try {
      const check = await dojah.getWidgetVerificationDetails({ referenceId });
      await applyWidgetKycResult(creator, check);
    } catch (err) {
      console.error(
        `[widget-kyc-expiry] Live re-fetch failed for @${creator.username} — proceeding to expire on the timeout alone:`,
        err.message
      );
    }
  }

  // Re-read: the reconciliation above may have moved kyc_widget_status off
  // 'Ongoing' already (Completed/Failed/Pending/a fresh 'Ongoing' if the
  // creator resumed), in which case there's nothing left to expire.
  const refreshed = await db.getCreator(creator.username);
  if (!refreshed || refreshed.kycWidgetStatus !== 'Ongoing') {
    return { username: creator.username, expired: false, resolved: !!refreshed };
  }

  const expired = await db.expireWidgetKycSession(creator.username, referenceId);
  if (!expired) {
    // Lost a race — e.g. the creator started a brand-new session (a fresh
    // reference_id) in the gap between reading the stale row and writing
    // this update. expireWidgetKycSession()'s guard makes this a safe
    // no-op rather than clobbering a session that's actively in progress.
    return { username: creator.username, expired: false, resolved: false };
  }

  console.log(
    `[widget-kyc-expiry] @${creator.username}'s eKYC widget session ` +
    `(reference_id=${referenceId}) went unresolved for ${DEFAULT_TIMEOUT_HOURS}h+ — marked Abandoned.`
  );

  // notifications.notify() never throws (see services/notifications.js),
  // so this doesn't need its own try/catch.
  notifications.notify(creator.username, {
    type: 'kyc.widget_expired',
    title: 'Identity verification session expired',
    body: "Your identity verification session timed out before finishing. Restart it anytime from your dashboard's Identity verification card.",
    data: { referenceId },
  });

  return { username: creator.username, expired: true, resolved: false };
}

/**
 * Runs one sweep: finds every widget session stuck at 'Ongoing' past
 * `timeoutHours`, gives each a last-chance live reconciliation, and
 * expires whatever's still unresolved after that. Always returns counts
 * so callers/tests can assert without depending on Dojah or Slack being
 * configured.
 *
 * @param {{timeoutHours: number, limit: number}} [opts]
 */
async function checkWidgetKycExpiry({
  timeoutHours = DEFAULT_TIMEOUT_HOURS,
  limit = DEFAULT_BATCH_LIMIT,
} = {}) {
  const stale = await db.getStaleWidgetKycSessions({ olderThanHours: timeoutHours, limit });

  let expiredCount  = 0;
  let resolvedCount = 0; // reconciled to something other than 'Ongoing' (e.g. auto-verified) instead of being expired

  for (const creator of stale) {
    try {
      const result = await expireOneSession(creator);
      if (result.expired) expiredCount++;
      if (result.resolved) resolvedCount++;
    } catch (err) {
      // One bad row must never stop the rest of the sweep — same
      // best-effort convention as every other scheduler in this codebase.
      console.error(`[widget-kyc-expiry] Failed to process @${creator.username}:`, err.message);
    }
  }

  return { checked: stale.length, expired: expiredCount, resolved: resolvedCount };
}

let intervalHandle = null;

/**
 * Starts the background expiry-sweep loop — runs once immediately (so a
 * restart doesn't leave an already-stale backlog unnoticed for a full poll
 * interval), then on a fixed schedule. Call once at boot, alongside the
 * other schedulers in server.js.
 */
function startWidgetKycExpiryMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkWidgetKycExpiry().catch(err =>
    console.error('[widget-kyc-expiry] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkWidgetKycExpiry().catch(err =>
      console.error('[widget-kyc-expiry] Scheduled sweep failed:', err.message)
    );
  }, intervalMs);
  console.log(
    `[widget-kyc-expiry] Scheduler started — sweeping every ${Math.round(intervalMs / 60000)} ` +
    `minute(s), timeout ${DEFAULT_TIMEOUT_HOURS}h.`
  );
  return intervalHandle;
}

function stopWidgetKycExpiryMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkWidgetKycExpiry,
  startWidgetKycExpiryMonitor,
  stopWidgetKycExpiryMonitor,
};
