// routes/fans.js
//
// Fan authentication and self-service account management. Fan accounts are
// entirely OPTIONAL — see schema_fan_accounts_migration.sql — nothing here
// is required to tip a creator; guest checkout (routes/checkout.js) works
// exactly as it always has whether or not a fan ever creates one of these.
//
// What an account buys a fan: their tip history in one place, a persistent
// leaderboard display name instead of retyping it every tip, and (later)
// one place to manage subscriptions. Signing up or logging in also
// retroactively links any past guest tips/subscriptions made under the
// same email — see linkFanGuestActivity() in services/db.js.
//
// Tokens carry an explicit `role: 'fan'` claim (middleware/fanAuth.js) so
// they're never structurally confusable with a creator or admin token,
// even though all three share JWT_SECRET.
//
// REQUIRED env vars:
//   JWT_SECRET — same one used by middleware/auth.js and middleware/adminAuth.js.

const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const router  = express.Router();

const db = require('../services/db');
const fanAuth = require('../middleware/fanAuth');
const { sendFanEmailVerificationEmail, sendFanPasswordResetEmail } = require('../services/notifier');
const fanCredit = require('../services/fanCredit');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── Fan email verification config ───────────────────────────────────────────
// See schema_fan_email_verification_migration.sql for why this gate exists.
// Same shape as the payout-destination OTP and admin password reset codes —
// a hashed 6-digit code, single active code, capped attempts and lifetime.
const EMAIL_VERIFICATION_EXPIRY_MINUTES = 15;
const EMAIL_VERIFICATION_MAX_ATTEMPTS   = 5;

function generateVerificationCode() {
  // 6-digit numeric code, zero-padded — crypto.randomInt is CSPRNG-backed,
  // same reasoning as generateOtpCode() in routes/payouts.js.
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

// ── Fan password reset config ────────────────────────────────────────────────
// See schema_creator_fan_password_reset_migration.sql. Same code shape as
// email verification above — reuses generateVerificationCode() since both
// are just "a hashed 6-digit code, capped attempts and lifetime."
const PASSWORD_RESET_EXPIRY_MINUTES = 10;
const PASSWORD_RESET_MAX_ATTEMPTS   = 5;

function validatePassword(password) {
  if (!password || password.length < 8) return 'Password must be at least 8 characters.';
  // bcrypt silently truncates at 72 bytes — same reasoning as
  // routes/auth.js: reject explicitly rather than accepting extra length
  // that's quietly ignored.
  if (password.length > 72) return 'Password must be 72 characters or fewer.';
  return null;
}

function issueFanToken(fan) {
  return jwt.sign(
    { sub: fan.id, email: fan.email, role: 'fan' },
    process.env.JWT_SECRET,
    { expiresIn: '24h' }
  );
}

// ── POST /api/fans/register ───────────────────────────────────────────────────
// Body: { email, password, displayName? }
//
// Registering does NOT prove the caller owns this email — anyone could type
// in anyone else's address. So this endpoint does the minimum needed to let
// them prove it afterwards: it creates the account in an unverified state,
// emails a 6-digit code, and stops there. No token is issued and no past
// guest tips/subscriptions are linked yet — see schema_fan_email_verification_migration.sql.
// Both of those only happen once POST /api/fans/verify-email confirms the
// code, which is also the only way login (below) is allowed to succeed.
router.post('/register', async (req, res) => {
  const { email, password, displayName } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ success: false, message: 'email and password are required.' });
  }
  if (!EMAIL_RE.test(String(email).trim())) {
    return res.status(400).json({ success: false, message: 'Invalid email address.' });
  }
  const passwordError = validatePassword(password);
  if (passwordError) {
    return res.status(400).json({ success: false, message: passwordError });
  }
  if (displayName !== undefined && displayName !== null) {
    const trimmed = String(displayName).trim();
    if (trimmed.length > 40) {
      return res.status(400).json({ success: false, message: 'displayName must be 40 characters or fewer.' });
    }
  }

  const normalizedEmail = String(email).toLowerCase().trim();

  if (await db.findFanByEmail(normalizedEmail)) {
    return res.status(409).json({ success: false, message: 'Email already registered.' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const fan = await db.createFan({
      email: normalizedEmail,
      passwordHash,
      displayName: displayName ? String(displayName).trim() : null,
    });

    const code      = generateVerificationCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MINUTES * 60 * 1000);
    await db.createFanEmailVerification(fan.id, codeHash, expiresAt);

    let emailSent = true;
    try {
      await sendFanEmailVerificationEmail(fan.email, code, EMAIL_VERIFICATION_EXPIRY_MINUTES);
    } catch (err) {
      // Same convention as routes/admin.js's forgot-password: a failed send
      // doesn't fail the whole request (the account already exists), but it
      // does mean the fan needs a different path back in — pointed at
      // /resend-verification rather than left to guess.
      emailSent = false;
      console.error(`[fans/register] Failed to send verification email to ${fan.email}:`, err.message);
    }

    console.log(`[fans/register] New fan account pending verification: ${fan.email}`);

    return res.status(201).json({
      success: true,
      requiresVerification: true,
      message: emailSent
        ? `Account created. Check ${fan.email} for a verification code and confirm it via /api/fans/verify-email.`
        : 'Account created, but the verification email could not be sent. Use /api/fans/resend-verification to get a new code.',
      fan: { email: fan.email, displayName: fan.displayName },
    });
  } catch (err) {
    // Same race-condition backstop as routes/auth.js — a concurrent
    // registration for the same email can pass the pre-check above and
    // only get caught by the DB's own UNIQUE constraint.
    if (err.code === '23505') {
      return res.status(409).json({ success: false, message: 'Email already registered.' });
    }
    console.error('[fans/register] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Registration failed — please try again.' });
  }
});

// ── POST /api/fans/login ──────────────────────────────────────────────────────
// Body: { email, password }
//
// Re-runs the same guest-activity link as registration — a fan who tips as
// a guest on a new device after already having an account isn't stranded;
// every login sweeps for newly-matching rows, not just the first one.
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ success: false, message: 'Email and password are required.' });
  }

  const normalizedEmail = String(email).toLowerCase().trim();
  const fan = await db.findFanByEmail(normalizedEmail);
  if (!fan) {
    // Generic message — don't reveal whether the email exists.
    return res.status(401).json({ success: false, message: 'Invalid email or password.' });
  }

  const isMatch = await bcrypt.compare(password, fan.passwordHash);
  if (!isMatch) {
    return res.status(401).json({ success: false, message: 'Invalid email or password.' });
  }

  // Checked only after the password matches, so a wrong password and an
  // unverified account both fail the same way to anyone who doesn't
  // already know the password — this never becomes a new way to enumerate
  // which emails have an account (see schema_fan_email_verification_migration.sql).
  if (!fan.emailVerified) {
    return res.status(403).json({
      success: false,
      message: 'Please verify your email before logging in. Request a new code via /api/fans/resend-verification if needed.',
    });
  }

  if (!process.env.JWT_SECRET) {
    console.error('[fans/login] JWT_SECRET not set — cannot issue token');
    return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
  }

  await db.touchFanLogin(fan.id);
  const linked = await db.linkFanGuestActivity(fan.id, normalizedEmail);
  if (linked.transactionsLinked > 0 || linked.subscriptionsLinked > 0) {
    console.log(
      `[fans/login] ${fan.email}: linked ${linked.transactionsLinked} new tip(s), ` +
      `${linked.subscriptionsLinked} new subscription(s)`
    );
  }

  const token = issueFanToken(fan);

  return res.status(200).json({
    success: true,
    token,
    fan: { email: fan.email, displayName: fan.displayName },
    linked,
  });
});

// ── POST /api/fans/verify-email ───────────────────────────────────────────────
// Body: { email, code }
//
// The other half of registration. Confirms the code emailed by /register
// (or /resend-verification) and, only once that succeeds, marks the email
// verified, sweeps in past guest activity, and hands back a session token —
// mirrors POST /api/admin/auth/reset-password's expiry/attempts/consume logic.
router.post('/verify-email', async (req, res) => {
  const { email, code } = req.body || {};
  if (!email || !code) {
    return res.status(400).json({ success: false, message: 'email and code are required.' });
  }
  const sanitizedCode = String(code).trim();
  if (!/^\d{6}$/.test(sanitizedCode)) {
    return res.status(400).json({ success: false, message: 'code must be a 6-digit number.' });
  }

  const normalizedEmail = String(email).toLowerCase().trim();
  const fan = await db.findFanByEmail(normalizedEmail);
  // Generic message — don't reveal whether the account exists, same
  // reasoning as /login.
  if (!fan) {
    return res.status(400).json({ success: false, message: 'Invalid or expired code.' });
  }
  if (fan.emailVerified) {
    return res.status(400).json({ success: false, message: 'This email is already verified — log in instead.' });
  }

  const verification = await db.getActiveFanEmailVerification(fan.id);
  if (!verification) {
    return res.status(400).json({
      success: false,
      message: 'No pending verification. Request a new code via /api/fans/resend-verification.',
    });
  }
  if (new Date(verification.expiresAt).getTime() <= Date.now()) {
    await db.consumeFanEmailVerification(verification.id);
    return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });
  }
  if (verification.attempts >= EMAIL_VERIFICATION_MAX_ATTEMPTS) {
    await db.consumeFanEmailVerification(verification.id);
    return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
  }

  const codeOk = await bcrypt.compare(sanitizedCode, verification.codeHash);
  if (!codeOk) {
    await db.incrementFanEmailVerificationAttempts(verification.id);
    return res.status(401).json({ success: false, message: 'Incorrect code.' });
  }

  await db.consumeFanEmailVerification(verification.id);
  await db.markFanEmailVerified(fan.id);

  // Only now — once ownership of the inbox is actually proven — do we sweep
  // in past guest activity and hand back a session token.
  const linked = await db.linkFanGuestActivity(fan.id, normalizedEmail);

  if (!process.env.JWT_SECRET) {
    console.error('[fans/verify-email] JWT_SECRET not set — cannot issue token');
    return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
  }
  const token = issueFanToken(fan);

  console.log(
    `[fans/verify-email] Verified: ${fan.email} ` +
    `(linked ${linked.transactionsLinked} past tip(s), ${linked.subscriptionsLinked} subscription(s))`
  );

  return res.status(200).json({
    success: true,
    message: 'Email verified.',
    token,
    fan: { email: fan.email, displayName: fan.displayName },
    linked,
  });
});

// ── POST /api/fans/resend-verification ────────────────────────────────────────
// Body: { email }
//
// Always returns the same generic response regardless of whether the email
// is registered, already verified, or unverified — same enumeration-safe
// convention as POST /api/admin/auth/forgot-password.
router.post('/resend-verification', async (req, res) => {
  const GENERIC_RESPONSE = {
    success: true,
    message: 'If that email is registered and not yet verified, a new verification code has been sent.',
  };
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ success: false, message: 'email is required.' });
    }
    const normalizedEmail = String(email).toLowerCase().trim();
    const fan = await db.findFanByEmail(normalizedEmail);
    if (!fan || fan.emailVerified) {
      return res.status(200).json(GENERIC_RESPONSE);
    }

    const code      = generateVerificationCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MINUTES * 60 * 1000);
    await db.createFanEmailVerification(fan.id, codeHash, expiresAt);

    try {
      await sendFanEmailVerificationEmail(fan.email, code, EMAIL_VERIFICATION_EXPIRY_MINUTES);
    } catch (err) {
      console.error(`[fans/resend-verification] Failed to send to ${fan.email}:`, err.message);
      return res.status(200).json(GENERIC_RESPONSE);
    }

    console.log(`[fans/resend-verification] New verification code sent: ${fan.email}`);
    return res.status(200).json(GENERIC_RESPONSE);
  } catch (err) {
    console.error('[fans/resend-verification] Error:', err.message);
    return res.status(200).json(GENERIC_RESPONSE);
  }
});

// ── POST /api/fans/forgot-password ────────────────────────────────────────────
// Body: { email }
// Self-serve password reset, step 1 — same generic-response convention as
// POST /api/admin/auth/forgot-password and POST /api/fans/resend-verification.
router.post('/forgot-password', async (req, res) => {
  const GENERIC_RESPONSE = {
    success: true,
    message: 'If that email is registered, a reset code has been sent.',
  };
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ success: false, message: 'email is required.' });
    }
    const normalizedEmail = String(email).toLowerCase().trim();
    const fan = await db.findFanByEmail(normalizedEmail);
    if (!fan) {
      return res.status(200).json(GENERIC_RESPONSE);
    }

    const code      = generateVerificationCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_EXPIRY_MINUTES * 60 * 1000);
    await db.createFanPasswordReset(fan.id, codeHash, expiresAt);

    try {
      await sendFanPasswordResetEmail(fan.email, code, PASSWORD_RESET_EXPIRY_MINUTES);
    } catch (err) {
      console.error(`[fans/forgot-password] Failed to send reset email to ${fan.email}:`, err.message);
      return res.status(200).json(GENERIC_RESPONSE);
    }

    console.log(`[fans/forgot-password] Reset code sent to ${fan.email}`);
    return res.status(200).json(GENERIC_RESPONSE);
  } catch (err) {
    console.error('[fans/forgot-password] Error:', err.message);
    return res.status(200).json(GENERIC_RESPONSE);
  }
});

// ── POST /api/fans/reset-password ─────────────────────────────────────────────
// Body: { email, code, newPassword }
// Self-serve password reset, step 2. Mirrors POST /api/admin/auth/reset-password's
// expiry/attempts/consume logic. Also marks the account's email verified if
// it wasn't already — see schema_creator_fan_password_reset_migration.sql
// for why a completed reset counts as the same inbox proof as
// /verify-email, and how this reclaims an account someone else registered
// (but never verified) with this email.
router.post('/reset-password', async (req, res) => {
  try {
    const { email, code, newPassword } = req.body || {};
    if (!email || !code || !newPassword) {
      return res.status(400).json({ success: false, message: 'email, code, and newPassword are required.' });
    }
    const sanitizedCode = String(code).trim();
    if (!/^\d{6}$/.test(sanitizedCode)) {
      return res.status(400).json({ success: false, message: 'code must be a 6-digit number.' });
    }
    if (newPassword.length < 8 || newPassword.length > 72) {
      return res.status(400).json({ success: false, message: 'newPassword must be 8-72 characters.' });
    }

    const normalizedEmail = String(email).toLowerCase().trim();
    const fan = await db.findFanByEmail(normalizedEmail);
    // Generic message — don't reveal whether the email exists.
    if (!fan) {
      return res.status(400).json({ success: false, message: 'Invalid or expired code.' });
    }

    const reset = await db.getActiveFanPasswordReset(fan.id);
    if (!reset) {
      return res.status(400).json({ success: false, message: 'No pending password reset. Request one via /api/fans/forgot-password first.' });
    }
    if (new Date(reset.expiresAt).getTime() <= Date.now()) {
      await db.consumeFanPasswordReset(reset.id);
      return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });
    }
    if (reset.attempts >= PASSWORD_RESET_MAX_ATTEMPTS) {
      await db.consumeFanPasswordReset(reset.id);
      return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
    }

    const codeOk = await bcrypt.compare(sanitizedCode, reset.codeHash);
    if (!codeOk) {
      await db.incrementFanPasswordResetAttempts(reset.id);
      return res.status(401).json({ success: false, message: 'Incorrect code.' });
    }

    await db.consumeFanPasswordReset(reset.id);
    const newPasswordHash = await bcrypt.hash(newPassword, 12);
    await db.setFanPassword(fan.id, newPasswordHash);

    // Proving control of the inbox via a password-reset code is the same
    // standard of proof as /verify-email — so a fan who was left
    // unverified (e.g. someone else registered this email first without
    // ever confirming it) gets reclaimed here rather than staying stuck.
    if (!fan.emailVerified) {
      await db.markFanEmailVerified(fan.id);
    }

    console.log(`[fans/reset-password] Password reset for ${fan.email}`);

    return res.status(200).json({ success: true, message: 'Password updated. You can now log in with your new password.' });
  } catch (err) {
    console.error('[fans/reset-password] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Password reset failed.' });
  }
});

// Everything below requires a logged-in fan.
router.use(fanAuth);

// ── GET /api/fans/me ───────────────────────────────────────────────────────────
router.get('/me', async (req, res) => {
  const fan = await db.getFanById(req.fan.id);
  if (!fan) {
    return res.status(404).json({ success: false, message: 'Fan account not found.' });
  }
  return res.status(200).json({
    success: true,
    fan: { email: fan.email, displayName: fan.displayName, createdAt: fan.createdAt },
  });
});

// ── PATCH /api/fans/me ──────────────────────────────────────────────────────────
// Body: { displayName }
// The only field a fan can currently self-edit. Auto-fills payer_name at
// checkout when logged in (routes/checkout.js) — still overridable per tip.
router.patch('/me', async (req, res) => {
  const { displayName } = req.body || {};
  if (displayName !== null && displayName !== undefined && String(displayName).trim().length > 40) {
    return res.status(400).json({ success: false, message: 'displayName must be 40 characters or fewer.' });
  }
  const updated = await db.setFanDisplayName(req.fan.id, displayName ? String(displayName).trim() : null);
  return res.status(200).json({ success: true, fan: { email: updated.email, displayName: updated.displayName } });
});

// ── GET /api/fans/me/credit ───────────────────────────────────────────────────
// This fan's BayaCash platform-credit balance — see services/fanCredit.js.
// Only ever funded by a cancelled PHYSICAL order refund, never a direct
// top-up; spendable toward any tip or product purchase, never withdrawable.
// Query: ?currency=USD (optional; defaults to UGX, the canonical storage
// currency) — lets the checkout/account UI show it in whatever currency
// it's already displaying prices in.
router.get('/me/credit', async (req, res) => {
  try {
    const { balanceUgx, currency, balance } = await fanCredit.getBalance({
      fanId: req.fan.id,
      currency: req.query.currency,
    });
    return res.status(200).json({ success: true, balanceUgx, currency, balance });
  } catch (err) {
    // Most likely fx.convert() failing on an unsupported/unknown currency
    // code — fall back to the raw UGX figure rather than a hard error, so
    // a bad ?currency= query param never blocks a fan from seeing they
    // have credit at all.
    console.error('[fans] GET /me/credit currency conversion failed:', err.message);
    const balanceUgx = await db.getFanCreditBalance(req.fan.id);
    return res.status(200).json({ success: true, balanceUgx, currency: 'UGX', balance: balanceUgx });
  }
});

// ── GET /api/fans/me/tips ─────────────────────────────────────────────────────
// This fan's own tip history — every tip linked to their account, whether
// it was made while logged in or swept in retroactively at signup/login.
router.get('/me/tips', async (req, res) => {
  const tips = await db.listTipsForFan(req.fan.id);
  return res.status(200).json({
    success: true,
    tips: tips.map(t => ({
      transactionId:   t.transactionId,
      creator:         t.creator,
      status:          t.status,
      tipAmount:       t.tipAmount,
      currency:        t.currency,
      giftName:        t.giftName,
      createdAt:       t.timestamp,
    })),
  });
});

// ── GET /api/fans/me/subscriptions ────────────────────────────────────────────
router.get('/me/subscriptions', async (req, res) => {
  const subs = await db.listSubscriptionsForFan(req.fan.id);
  return res.status(200).json({
    success: true,
    subscriptions: subs.map(s => ({
      subscriptionId:    s.subscriptionId,
      creator:           s.creatorUsername,
      status:            s.status,
      totalCharge:       s.totalCharge,
      currency:          s.currency,
      currentPeriodEnd:  s.currentPeriodEnd,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    })),
  });
});

// ── POST /api/fans/me/follow/:username ───────────────────────────────────────
// See schema_fan_follows_migration.sql. Idempotent — following a creator
// already followed just returns the existing relationship, same spirit as
// the rest of this file's "repeat action is a success, not an error"
// convention (e.g. re-requesting a verification code).
router.post('/me/follow/:username', async (req, res) => {
  const username = String(req.params.username || '').trim();
  const follow = await db.followCreator(req.fan.id, username);
  if (!follow) {
    return res.status(404).json({ success: false, message: `Creator @${username} not found.` });
  }
  return res.status(200).json({ success: true, message: `Now following @${username}.` });
});

// ── DELETE /api/fans/me/follow/:username ─────────────────────────────────────
router.delete('/me/follow/:username', async (req, res) => {
  const username = String(req.params.username || '').trim();
  await db.unfollowCreator(req.fan.id, username);
  // Always 200 — unfollowing a creator you weren't following (or that
  // doesn't exist) ends up in the same "not following" state either way,
  // so there's nothing worth a 404 here.
  return res.status(200).json({ success: true, message: `No longer following @${username}.` });
});

// ── GET /api/fans/me/following ────────────────────────────────────────────────
router.get('/me/following', async (req, res) => {
  const creators = await db.listFollowedCreatorsForFan(req.fan.id);
  return res.status(200).json({ success: true, following: creators });
});

// ── GET /api/fans/me/export ────────────────────────────────────────────────────
// GDPR Article 15/20 — mirrors GET /api/auth/me/export for a fan account:
// profile plus every tip/subscription linked to it. Read-only.
router.get('/me/export', async (req, res) => {
  try {
    const data = await db.exportFanData(req.fan.id);
    if (!data) {
      return res.status(404).json({ success: false, message: 'Fan account not found.' });
    }
    return res.status(200).json({ success: true, export: data });
  } catch (err) {
    console.error('[fans/me/export] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Data export failed — please try again.' });
  }
});

// ── POST /api/fans/me/delete ───────────────────────────────────────────────────
// GDPR Article 17 — self-service account deletion. Body: { password }
//
// Simpler than the creator version (routes/auth.js) — a fan account never
// holds a balance or a payout destination, so there's no money-in-flight
// case symmetric to that one. The one thing worth gating on: an active or
// past_due subscription still charging this fan. Deleting the account out
// from under that wouldn't stop the charge (Stripe keeps billing
// independent of this row), it would just take away the one place the fan
// had to see and cancel it — so this is required to be cancelled first,
// same spirit as the creator-side active-subscriptions check.
router.post('/me/delete', async (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password) {
      return res.status(400).json({ success: false, message: 'password is required to confirm account deletion.' });
    }

    const fan = await db.getFanById(req.fan.id);
    if (!fan) {
      return res.status(404).json({ success: false, message: 'Fan account not found.' });
    }

    const isMatch = await bcrypt.compare(password, fan.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Incorrect password.' });
    }

    const stillActive = (await db.listSubscriptionsForFan(req.fan.id))
      .filter(s => s.status === 'active' || s.status === 'past_due');
    if (stillActive.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Cancel your active subscriptions before deleting your account, so you aren\'t charged after it\'s gone.',
        subscriptions: stillActive.map(s => s.subscriptionId),
      });
    }

    const anonymized = await db.anonymizeFanAccount(req.fan.id);
    if (!anonymized) {
      return res.status(404).json({ success: false, message: 'Fan account not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Your account has been deleted. Past tips remain on creators\' financial records as required by law, with your personal details removed.',
    });
  } catch (err) {
    console.error('[fans/me/delete] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Account deletion failed — please try again.' });
  }
});

module.exports = router;
