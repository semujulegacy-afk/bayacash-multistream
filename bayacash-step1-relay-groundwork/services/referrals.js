// services/referrals.js
//
// Backs creator_referrals / creators.referral_code (see
// schema_referrals_migration.sql). A creator gets a shareable code/link;
// when a new creator signs up with ?ref=<code>, the referral is recorded
// (routes/auth.js registration). Once the referred creator completes their
// first successful payout — proof they're a real, active creator rather
// than a throwaway signup — the referrer is granted a flat reward credit.
//
// REWARD MECHANICS: a flat credit added directly to the referrer's
// balance via db.adjustCreatorBalance, same primitive every other credit
// in this codebase uses. Deliberately NOT a percentage of the referred
// creator's earnings (that would need ongoing tracking and is a much
// bigger scope) — a flat one-time bonus, paid once, is the simplest thing
// that actually motivates a creator to share their link.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');
const notifications = require('./notifications');

const REFERRAL_REWARD_AMOUNT = process.env.REFERRAL_REWARD_AMOUNT || '5.00';
const POLL_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous chars (0/O, 1/I)

function generateReferralCode() {
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

async function getOrCreateReferralCode(username) {
  return db.ensureReferralCode(username, generateReferralCode);
}

// Called from routes/auth.js registration when a new creator signed up
// with ?ref=<code>. Never throws — a bad/expired/self referral code should
// never block a signup.
async function recordSignupIfReferred(referralCode, newUsername) {
  if (!referralCode) return;
  try {
    const referrerUsername = await db.getCreatorByReferralCode(referralCode);
    if (!referrerUsername || referrerUsername === newUsername) return;
    await db.recordReferralSignup(referrerUsername, newUsername);
    console.log(`[referrals] @${newUsername} signed up via @${referrerUsername}'s referral link.`);
  } catch (err) {
    console.error(`[referrals] Failed to record referral signup for @${newUsername}:`, err.message);
  }
}

async function processPendingRewards() {
  const eligible = await db.getPendingUnrewardedReferrals();
  for (const ref of eligible) {
    try {
      await db.adjustCreatorBalance(ref.referrer_username, { balance: `+${REFERRAL_REWARD_AMOUNT}` });
      await db.markReferralRewardGranted(ref.id);
      console.log(`[referrals] Granted ${REFERRAL_REWARD_AMOUNT} ${ref.referrer_currency} to @${ref.referrer_username} for referring @${ref.referred_username}.`);

      // In-app notification only — this is a nice-to-know, not a
      // money-moving or compliance event, so it doesn't warrant an email or
      // push notification of its own (unlike kyc.decision/payout.failed).
      notifications.notify(ref.referrer_username, {
        type: 'referral.rewarded',
        title: 'Referral reward earned',
        body: `@${ref.referred_username} completed their first payout — you earned ${REFERRAL_REWARD_AMOUNT} ${ref.referrer_currency}.`,
        data: { referredUsername: ref.referred_username, amount: REFERRAL_REWARD_AMOUNT, currency: ref.referrer_currency },
      });
    } catch (err) {
      console.error(`[referrals] Failed to grant reward for referral ${ref.id}:`, err.message);
      await sendOpsAlert('Referral reward grant failed', `Referral ${ref.id} (@${ref.referrer_username} → @${ref.referred_username}): ${err.message}`).catch(() => {});
    }
  }
}

let intervalHandle = null;

function startReferralRewardScheduler() {
  processPendingRewards().catch(err => console.error('[referrals] Initial sweep failed:', err.message));
  intervalHandle = setInterval(() => {
    processPendingRewards().catch(err => console.error('[referrals] Scheduled sweep failed:', err.message));
  }, POLL_INTERVAL_MS);
  console.log(`[referrals] Reward scheduler started — checking every ${Math.round(POLL_INTERVAL_MS / 60000)} minute(s).`);
  return intervalHandle;
}

function stopReferralRewardScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  REFERRAL_REWARD_AMOUNT,
  generateReferralCode,
  getOrCreateReferralCode,
  recordSignupIfReferred,
  processPendingRewards,
  startReferralRewardScheduler,
  stopReferralRewardScheduler,
};
