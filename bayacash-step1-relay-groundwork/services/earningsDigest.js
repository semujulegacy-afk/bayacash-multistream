// services/earningsDigest.js
//
// Sends a weekly "here's what you earned" email — see
// schema_earnings_digest_migration.sql (creators.last_digest_sent_at) and
// services/notifier.js sendWeeklyDigestEmail. Runs a daily sweep (not
// weekly) that only picks up creators whose last digest was sent more
// than 7 days ago — daily polling with a 7-day staleness check is
// simpler and more resilient to a scheduler restart than trying to run
// exactly once a week on a fixed clock.

const db = require('./db');
const { sendWeeklyDigestEmail } = require('./notifier');

const DIGEST_STALE_DAYS = 7;
const POLL_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily

async function sendDigestsToStaleCreators() {
  const due = await db.listCreatorsDueForDigest(DIGEST_STALE_DAYS);
  const end = new Date();
  const start = new Date(end.getTime() - DIGEST_STALE_DAYS * 24 * 60 * 60 * 1000);

  for (const creator of due) {
    try {
      const { totalEarnings, tipCount } = await db.getEarningsForCreatorInRange(creator.username, start, end);
      // Skip creators with zero activity this window — no point emailing
      // "$0.00 earned" every week; they'll pick back up next sweep once
      // they have something to report (last_digest_sent_at only updates
      // for creators we actually email).
      if (Number(totalEarnings) <= 0) continue;

      await sendWeeklyDigestEmail({
        creatorEmail: creator.email, creatorUsername: creator.username,
        totalEarnings, tipCount, currency: creator.currency,
      });
      await db.markDigestSent(creator.username);
    } catch (err) {
      console.error(`[earnings-digest] Failed to process @${creator.username}:`, err.message);
    }
  }
}

let intervalHandle = null;

function startEarningsDigestScheduler() {
  sendDigestsToStaleCreators().catch(err =>
    console.error('[earnings-digest] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    sendDigestsToStaleCreators().catch(err =>
      console.error('[earnings-digest] Scheduled sweep failed:', err.message)
    );
  }, POLL_INTERVAL_MS);
  console.log('[earnings-digest] Scheduler started — checking daily for creators due a weekly digest.');
  return intervalHandle;
}

function stopEarningsDigestScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  sendDigestsToStaleCreators,
  startEarningsDigestScheduler,
  stopEarningsDigestScheduler,
};
