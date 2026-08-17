// routes/referrals.js
//
// Creator self-service: get your referral code/link, see who you've
// referred and reward status. See services/referrals.js for the reward
// mechanics and routes/auth.js for where signups are actually recorded.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const referrals = require('../services/referrals');
const verifyToken = require('../middleware/auth');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// GET /api/referrals/me — your code, shareable link, and reward amount.
router.get('/me', verifyToken, asyncHandler(async (req, res) => {
  const code = await referrals.getOrCreateReferralCode(req.user.username);
  const baseUrl = process.env.APP_BASE_URL || '';
  return res.status(200).json({
    success: true,
    referralCode: code,
    referralLink: `${baseUrl}/register?ref=${code}`,
    rewardAmount: referrals.REFERRAL_REWARD_AMOUNT,
  });
}));

// GET /api/referrals/history — who you've referred and their status.
router.get('/history', verifyToken, asyncHandler(async (req, res) => {
  const list = await db.listReferralsForCreator(req.user.username);
  return res.status(200).json({ success: true, referrals: list });
}));

module.exports = router;
