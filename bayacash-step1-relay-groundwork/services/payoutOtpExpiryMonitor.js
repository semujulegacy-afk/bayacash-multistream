// services/payoutOtpExpiryMonitor.js
//
// Closes a gap in the payout-destination-change OTP flow
// (schema_payout_otp_migration.sql, routes/payouts.js POST /configure +
// POST /configure/verify): a row only ever gets `consumed = true` written
// in three places — a fresh code request invalidating the previous one
// (db.createPayoutOtp), a successful confirmation, or the creator actually
// attempting to confirm an already-expired code (the `if (expiresAt <=
// now())` branch in POST /configure/verify). A creator who requests a
// code and never comes back to enter it hits none of those, so the row
// just sits at `consumed = false` forever — long after `expires_at` has
// passed, functionally dead, but indistinguishable from a code someone is
// actively about to enter without cross-checking the timestamp yourself.
// routes/admin.js's GET /payout-otp-activity?pendingOnly=true doc comment
// already names this ambiguity explicitly ("only rows still awaiting
// confirmation (or expired but never confirmed)").
//
// This scheduler is the fourth path: a periodic sweep that does, in bulk
// and proactively, exactly what POST /configure/verify already does one
// row at a time when it happens to be hit after expiry —
// db.expireStalePayoutOtps() marks every `consumed = false` row past
// `expires_at` as consumed. No live external state to reconcile first
// (unlike services/widgetKycExpiryMonitor.js's Dojah re-check): expiry
// here is a pure local timestamp comparison, so there's nothing to check
// before writing it off, and the single bulk UPDATE is naturally
// idempotent — a sweep with nothing to do just returns an empty set.
//
// SECURITY NOTE: this is a hygiene fix, not a security fix. The gate that
// actually matters — POST /configure/verify already rejecting an expired
// code — was already correct before this file existed (see that route's
// own expiry check). What this adds is making the *stored state* honest
// on the same timeline, mainly so the admin OTP-activity view can tell "a
// creator is mid-confirmation right now" apart from "this request went
// nowhere hours ago" without every reader doing their own expires_at
// math.
//
// Best-effort throughout, same convention as every other scheduler here:
// a bad sweep must never crash the process or block anything already
// running, and it never touches a creator's actual payout destination —
// only the audit-trail `consumed` flag on already-unusable codes.

const db = require('./db');

// Matches OTP_EXPIRY_MINUTES in routes/payouts.js (10 minutes) — kept as
// its own constant here rather than importing across a route file, same
// reasoning services/withdrawalSlaMonitor.js gives for not importing
// routes/admin.js's SLA_HOURS.
//
// Every 5 minutes — tight relative to the 10-minute code lifetime, same
// reasoning as services/cryptoPayoutQueueMonitor.js's 5-minute cadence
// against its own ~1h window: an hourly check, like the KYC queue
// monitor, could leave a whole batch of expired-but-unswept rows sitting
// for most of an hour on a flow whose entire lifetime is 10 minutes.
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_BATCH_LIMIT = parseInt(process.env.PAYOUT_OTP_EXPIRY_BATCH_LIMIT, 10) || 500;

/**
 * Runs one sweep: marks every unconsumed payout-OTP row past its
 * expires_at as consumed. Always returns the count, whether or not
 * anything needed expiring, so callers/tests can assert on it.
 *
 * @param {{limit: number}} [opts]
 */
async function checkPayoutOtpExpiry({ limit = DEFAULT_BATCH_LIMIT } = {}) {
  const expired = await db.expireStalePayoutOtps({ limit });

  if (expired.length > 0) {
    console.log(`[payout-otp-expiry] Marked ${expired.length} unconfirmed payout OTP code(s) as expired.`);
  }

  return { expired: expired.length };
}

let intervalHandle = null;

/**
 * Starts the background expiry-sweep loop — runs once immediately (so a
 * restart doesn't leave an already-stale backlog unswept for a full poll
 * interval), then on a fixed schedule. Call once at boot, alongside the
 * other schedulers in server.js.
 */
function startPayoutOtpExpiryMonitor(intervalMs = DEFAULT_INTERVAL_MS) {
  checkPayoutOtpExpiry().catch(err =>
    console.error('[payout-otp-expiry] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    checkPayoutOtpExpiry().catch(err =>
      console.error('[payout-otp-expiry] Scheduled sweep failed:', err.message)
    );
  }, intervalMs);
  console.log(`[payout-otp-expiry] Scheduler started — sweeping every ${Math.round(intervalMs / 60000)} minute(s).`);
  return intervalHandle;
}

function stopPayoutOtpExpiryMonitor() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  checkPayoutOtpExpiry,
  startPayoutOtpExpiryMonitor,
  stopPayoutOtpExpiryMonitor,
};
