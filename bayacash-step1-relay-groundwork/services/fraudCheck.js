// services/fraudCheck.js
//
// Pre-charge fraud screening for POST /api/checkout/process-tip.
// Called AFTER the request has been validated and the real tip amount has
// been resolved (see resolveTipAmount() in routes/checkout.js — this runs
// on the server-authoritative amount, never the client-sent one), but
// BEFORE db.addTransaction() or any payment provider is touched. A hard
// block here means no transaction row is ever created and no provider is
// ever called — the fan gets a 429, nothing else happens.
//
// DESIGN, v2 (revised — see git history / DEPLOY_SAFETY.md era notes for
// the old velocity-counter version this replaced)
// ═════════════════════════════════════════════════════════════════════════
// The old version hard-blocked on raw attempt counts per IP (e.g. ">5 tips
// / 5min from one IP"). That measures nothing about intent — it can't tell
// a fan retrying a flaky mobile-money confirmation, a family on shared
// WiFi, or a whole neighborhood behind carrier-grade NAT (common across
// our actual markets: Africa, Southeast Asia, Latin America) apart from an
// actual attacker. Every one of those is a REAL fan, and every one of them
// got the same 429 an attacker would. Net effect: real revenue blocked,
// real fans burned, and an attacker (who doesn't care about a 429 and just
// moves to the next IP) never actually stopped by it.
//
// Buy Me a Coffee, TikTok, Revolut, and Ticketmaster all converge on the
// same three ideas instead, and this version follows them:
//   1. Never block on raw attempt/velocity count alone — count measures
//      coincidence, not intent.
//   2. Only step in when there's concrete evidence of a broken/bad
//      instrument — a card or mobile-money payment that has actually been
//      DECLINED by the provider, repeatedly, for the same payer. A decline
//      is real evidence; an attempt is not.
//   3. Everything else just logs for admin visibility (GET
//      /api/admin/fraud/attempts) rather than stopping anyone. Nobody is
//      ever blocked on their first attempt, full stop.
//
// THE ONE HARD BLOCK: CONTACT_DECLINE — the same payer email has had
// several transactions actually FAIL at the provider (transactions.status
// = 'failed', not just attempted) in a short window. This is the
// card-testing / broken-instrument signature: a real fan who mistypes a
// PIN or hits a flaky USSD prompt almost always succeeds within a try or
// two, so a run of genuine declines on one contact is a much stronger
// signal than "tried 5 times" ever was — and it doesn't fire on shared-IP
// coincidence at all, since it's keyed on the payer's own contact, not
// infrastructure.
//
// SOFT FLAGS (never block, only logged + surfaced to admins):
//   - CONTACT_PER_CREATOR — one contact hammering the same creator a lot
//   - CONTACT_FANOUT      — one contact spread across many different
//                            creators quickly (could be a generous fan,
//                            could be a rotated-IP attacker reusing stolen
//                            contact details — worth a human look, not
//                            worth blocking on its own)
//   - IP_FANOUT           — one IP hitting many different creators — kept
//                            for admin visibility only; NEVER blocks, since
//                            shared/NAT'd IPs make this common and benign
//                            in our markets
//
// Every attempt — allowed, flagged, or blocked — is still logged via
// db.recordFraudAttempt() regardless of outcome, same as before. That log
// is what lets GET /api/admin/fraud/attempts show the full picture, not
// just what got through.
//
// All thresholds are env-overridable so they can be tuned without a
// redeploy of logic — only the values, via .env.

const db = require('./db');

const THRESHOLDS = {
  // ── The only rule that can actually block a tip ─────────────────────────
  CONTACT_DECLINE_WINDOW_MS: 60 * 60 * 1000,
  CONTACT_DECLINE_MAX: Number(process.env.FRAUD_CONTACT_DECLINE_MAX) || 4, // >=4 actual provider declines / hour, same payer email → block

  // ── Soft flags — never block, surfaced for admin review only ───────────
  CONTACT_WINDOW_MS: 60 * 60 * 1000,
  CONTACT_PER_CREATOR_MAX: Number(process.env.FRAUD_CONTACT_PER_CREATOR_MAX) || 8, // attempts / hour, same contact, same creator → flag

  CONTACT_FANOUT_WINDOW_MS: 30 * 60 * 1000,
  CONTACT_FANOUT_FLAG_MAX: Number(process.env.FRAUD_CONTACT_FANOUT_FLAG_MAX) || 4, // distinct creators / 30min, same contact → flag

  IP_FANOUT_WINDOW_MS: 10 * 60 * 1000,
  IP_FANOUT_FLAG_MAX: Number(process.env.FRAUD_IP_FANOUT_FLAG_MAX) || 8, // distinct creators / 10min, one IP → flag only (never block — shared/NAT IPs are common and benign in our markets)
};

/**
 * Runs the fraud check for one incoming tip attempt, records the outcome
 * to the fraud_tip_attempts log, and returns a decision.
 *
 * Only CONTACT_DECLINE can set allow=false. Every other signal is
 * informational — it can set flagged=true (surfaced to admins) but never
 * stops the tip. A fan is never blocked on a first attempt, or on attempt
 * count/velocity alone, regardless of IP or contact.
 *
 * @param {object} params
 * @param {string|null} params.ip
 * @param {string|null} params.payerEmail
 * @param {string|null} params.payerPhone
 * @param {string} params.creatorUsername
 * @param {string} params.amount    — server-resolved tip amount (creator's currency)
 * @param {string} params.currency
 * @param {string} params.paymentMethod
 * @returns {Promise<{ allow: boolean, flagged: boolean, reason: string|null }>}
 */
async function checkVelocity({ ip, payerEmail, payerPhone, creatorUsername, amount, currency, paymentMethod }) {
  const contact = { email: payerEmail || null, phone: payerPhone || null };

  // ── Hard block — the only one ────────────────────────────────────────────
  // Real evidence (actual provider declines), not a guess. Keyed on the
  // payer's own contact so it can't be tripped by shared/NAT'd IPs.
  if (payerEmail) {
    const declineCount = await db.countFailedTransactionsByContact(
      { email: payerEmail },
      THRESHOLDS.CONTACT_DECLINE_WINDOW_MS
    );
    if (declineCount >= THRESHOLDS.CONTACT_DECLINE_MAX) {
      const reason = `contact_decline (${declineCount} failed provider charges / hour, same email)`;
      await db.recordFraudAttempt({
        ip, payerEmail, payerPhone, creatorUsername, amount, currency, paymentMethod,
        outcome: 'blocked', reason,
      });
      return { allow: false, flagged: false, reason };
    }
  }

  // ── Soft flags — allowed to proceed regardless, surfaced for admin review ─
  let flagReason = null;

  if (!flagReason && (contact.email || contact.phone)) {
    const contactCount = await db.countFraudAttemptsByContactForCreator(contact, creatorUsername, THRESHOLDS.CONTACT_WINDOW_MS);
    if (contactCount >= THRESHOLDS.CONTACT_PER_CREATOR_MAX) {
      flagReason = `contact_per_creator (${contactCount} attempts / hour, same creator)`;
    }
  }

  if (!flagReason && (contact.email || contact.phone)) {
    const contactFanout = await db.countDistinctCreatorsByContact(contact, THRESHOLDS.CONTACT_FANOUT_WINDOW_MS);
    if (contactFanout >= THRESHOLDS.CONTACT_FANOUT_FLAG_MAX) {
      flagReason = `contact_fanout (${contactFanout} distinct creators / 30min)`;
    }
  }

  if (!flagReason && ip) {
    const ipFanout = await db.countDistinctCreatorsByIp(ip, THRESHOLDS.IP_FANOUT_WINDOW_MS);
    if (ipFanout >= THRESHOLDS.IP_FANOUT_FLAG_MAX) {
      flagReason = `ip_fanout (${ipFanout} distinct creators / 10min, flag-only — shared IPs are common in our markets)`;
    }
  }

  await db.recordFraudAttempt({
    ip, payerEmail, payerPhone, creatorUsername, amount, currency, paymentMethod,
    outcome: flagReason ? 'flagged' : 'allowed',
    reason:  flagReason,
  });

  return { allow: true, flagged: !!flagReason, reason: flagReason };
}

module.exports = { checkVelocity, THRESHOLDS };
