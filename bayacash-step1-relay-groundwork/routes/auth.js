// routes/auth.js
//
// Creator authentication — register and login.
// JWT tokens are valid for 24h and must be passed as:
//   Authorization: Bearer <token>
// on any protected routes (e.g. /api/payouts/withdraw).
//
// REQUIRED env vars:
//   JWT_SECRET — generate with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const router  = express.Router();

const db = require('../services/db');
const { getSupportedMethods } = require('../services/providerRouter');
const { sendCreatorPasswordResetEmail, sendCreatorEmailVerificationEmail } = require('../services/notifier');
const { recordSignupIfReferred } = require('../services/referrals');
const twoFactor = require('../services/twoFactor');
const verifyToken = require('../middleware/auth');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;
const EMAIL_RE    = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// ISO 3166-1 alpha-2 / ISO 4217 shape checks. Every country/currency this app
// actually uses is exactly this shape (see services/countryCurrency.js), and
// these values get interpolated into HTML/JS on the public /tip/:username
// overlay page (routes/overlay.js), so they must be locked down the same way
// username/email are — not just uppercased/trimmed.
const COUNTRY_RE  = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

// ── Creator password reset config ───────────────────────────────────────────
// Same shape as the admin self-serve reset (routes/admin.js) and payout
// destination OTP (routes/payouts.js) — a hashed 6-digit code, single
// active code, capped attempts and lifetime.
const PASSWORD_RESET_EXPIRY_MINUTES = 10;
const PASSWORD_RESET_MAX_ATTEMPTS   = 5;

function generateResetCode() {
  // 6-digit numeric code, zero-padded — crypto.randomInt is CSPRNG-backed,
  // same reasoning as generateOtpCode() in routes/payouts.js.
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

// ── Creator email verification config ───────────────────────────────────────
// See schema_creator_email_verification_migration.sql for why this gate
// exists. Same shape as the password reset code above and
// routes/fans.js's fan email verification — a hashed 6-digit code, single
// active code, capped attempts and lifetime. Reuses generateResetCode()
// since both are just "a hashed 6-digit code, capped attempts and
// lifetime."
const EMAIL_VERIFICATION_EXPIRY_MINUTES = 15;
const EMAIL_VERIFICATION_MAX_ATTEMPTS   = 5;

// Country → region mapping (mirrors providerRouter logic)
const COUNTRY_TO_REGION = {
  UG: 'AFRICA_EAST', KE: 'AFRICA_EAST', TZ: 'AFRICA_EAST', RW: 'AFRICA_EAST',
  NG: 'AFRICA_WEST', GH: 'AFRICA_WEST', SN: 'AFRICA_WEST', CI: 'AFRICA_WEST',
  BJ: 'AFRICA_WEST', TG: 'AFRICA_WEST', ZA: 'AFRICA_SOUTH',
  EG: 'AFRICA_NORTH',
  BR: 'LATAM', MX: 'LATAM', CO: 'LATAM', AR: 'LATAM', CL: 'LATAM', PE: 'LATAM',
  ID: 'SOUTHEAST_ASIA', PH: 'SOUTHEAST_ASIA', MY: 'SOUTHEAST_ASIA',
  TH: 'SOUTHEAST_ASIA', VN: 'SOUTHEAST_ASIA', SG: 'SOUTHEAST_ASIA',
};

// ── POST /api/auth/register ───────────────────────────────────────────────────
//
// Body: { username, email, password, country, currency, payoutHandle? }
//
// payoutHandle is optional at registration — creators can add it later.
// It's needed before they can withdraw earnings.

router.post('/register', async (req, res) => {
  const { username, email, password, country, currency, payoutHandle } = req.body;

  if (!username || !email || !password || !country || !currency) {
    return res.status(400).json({
      success: false,
      message: 'username, email, password, country, and currency are all required.',
    });
  }

  if (password.length < 8) {
    return res.status(400).json({
      success: false,
      message: 'Password must be at least 8 characters.',
    });
  }
  // bcrypt silently truncates input at 72 bytes — anything beyond that adds
  // no real entropy and just gives a false sense of a longer password.
  // Reject explicitly rather than accepting a password whose extra length
  // is quietly ignored. Every other free-text field in this app is
  // similarly length-capped (see middleware/validate.js).
  if (password.length > 72) {
    return res.status(400).json({
      success: false,
      message: 'Password must be 72 characters or fewer.',
    });
  }

  const normalizedUsername = username.toLowerCase().trim();

  if (!USERNAME_RE.test(normalizedUsername)) {
    return res.status(400).json({
      success: false,
      message: 'Username must be 3-32 characters and contain only letters, numbers, and underscores.',
    });
  }
  if (!EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ success: false, message: 'Invalid email address.' });
  }

  const normalizedEmail    = email.toLowerCase().trim();
  const normalizedCountry  = String(country).toUpperCase().trim();
  const normalizedCurrency = String(currency).toUpperCase().trim();

  if (!COUNTRY_RE.test(normalizedCountry)) {
    return res.status(400).json({
      success: false,
      message: 'Country must be a 2-letter ISO code (e.g. UG, NG, BR).',
    });
  }
  if (!CURRENCY_RE.test(normalizedCurrency)) {
    return res.status(400).json({
      success: false,
      message: 'Currency must be a 3-letter ISO code (e.g. UGX, NGN, USD).',
    });
  }

  // Uniqueness check — block duplicate username or email
  if (await db.getCreator(normalizedUsername)) {
    return res.status(409).json({ success: false, message: 'Username already taken.' });
  }
  if (await db.findCreatorByEmail(normalizedEmail)) {
    return res.status(409).json({ success: false, message: 'Email already registered.' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);

    const newCreator = {
      username:         normalizedUsername,
      email:            normalizedEmail,
      passwordHash,
      country:          normalizedCountry,
      currency:         normalizedCurrency,
      region:           COUNTRY_TO_REGION[normalizedCountry] || 'GLOBAL',
      balance:          '0.00',
      heldBalance:      '0.00',
      payoutHandle:     payoutHandle || null,
      payoutPin:        null, // set separately via /api/payouts/set-pin
      // Derive supported payment methods from country at registration time
      // so the DB record always reflects what the creator can accept,
      // even if providerRouter logic changes later.
      supportedMethods: getSupportedMethods(normalizedCountry),
    };

    const created = await db.createCreator(newCreator);

    console.log(`[auth] New creator registered (pending email verification): @${normalizedUsername} (${normalizedCountry})`);

    // Referral capture — never blocks or fails registration itself; see
    // services/referrals.js recordSignupIfReferred for why this is
    // fire-and-forget with its own internal error handling.
    const referralCode = req.query.ref || req.body.ref;
    if (referralCode) {
      recordSignupIfReferred(String(referralCode).trim().toUpperCase(), normalizedUsername)
        .catch(() => {}); // recordSignupIfReferred already logs its own errors
    }

    // The account exists but is unverified — see
    // schema_creator_email_verification_migration.sql. Login (below) is
    // refused until POST /api/auth/verify-email confirms this code.
    const code      = generateResetCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MINUTES * 60 * 1000);
    await db.createCreatorEmailVerification(created.id, codeHash, expiresAt);

    let emailSent = true;
    try {
      await sendCreatorEmailVerificationEmail(created.email, normalizedUsername, code, EMAIL_VERIFICATION_EXPIRY_MINUTES);
    } catch (sendErr) {
      // Same convention as routes/fans.js register: a failed send doesn't
      // fail the whole request (the account already exists), but it does
      // mean the creator needs a different path back in — pointed at
      // /resend-verification rather than left to guess.
      emailSent = false;
      console.error(`[auth/register] Failed to send verification email to ${created.email}:`, sendErr.message);
    }

    return res.status(201).json({
      success:  true,
      requiresVerification: true,
      message: emailSent
        ? `Account created. Check ${created.email} for a verification code and confirm it via /api/auth/verify-email.`
        : 'Account created, but the verification email could not be sent. Use /api/auth/resend-verification to get a new code.',
      username: normalizedUsername,
      country:  normalizedCountry,
      currency: normalizedCurrency,
    });

  } catch (err) {
    // The uniqueness pre-checks above (getCreator/findCreatorByEmail) are a
    // plain read followed by a separate INSERT — a concurrent registration
    // for the same username/email that lands in between can still pass
    // both pre-checks and only get caught here, by the DB's own UNIQUE
    // constraint. Surface that as the same friendly 409 the pre-check path
    // above returns, instead of a generic 500.
    if (err.code === '23505') {
      if (err.constraint === 'creators_username_key') {
        return res.status(409).json({ success: false, message: 'Username already taken.' });
      }
      if (err.constraint === 'creators_email_key') {
        return res.status(409).json({ success: false, message: 'Email already registered.' });
      }
    }
    console.error('[auth/register] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Registration failed — please try again.' });
  }
});

// ── POST /api/auth/login ──────────────────────────────────────────────────────
//
// Body: { email, password }
// Returns: { token, creator: { username, country, currency, balance } }

router.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ success: false, message: 'Email and password are required.' });
  }

  const creator = await db.findCreatorByEmail(email.toLowerCase().trim());
  if (!creator || !creator.passwordHash) {
    // Generic message — don't reveal whether email exists
    return res.status(401).json({ success: false, message: 'Invalid email or password.' });
  }

  const isMatch = await bcrypt.compare(password, creator.passwordHash);
  if (!isMatch) {
    return res.status(401).json({ success: false, message: 'Invalid email or password.' });
  }

  // Checked only after the password matches, so a wrong password and an
  // unverified account both fail the same way to anyone who doesn't
  // already know the password — this never becomes a new way to enumerate
  // which emails have an account (see
  // schema_creator_email_verification_migration.sql, same reasoning as
  // routes/fans.js login).
  if (!creator.emailVerified) {
    return res.status(403).json({
      success: false,
      message: 'Please verify your email before logging in. Request a new code via /api/auth/resend-verification if needed.',
    });
  }

  // 2FA gate — see services/twoFactor.js. Only applies once a creator has
  // completed setup (POST /api/auth/2fa/verify flips totp_enabled to
  // true); a pending-but-unconfirmed secret never blocks login.
  const totpConfig = await db.getTotpConfig(creator.username);
  if (totpConfig && totpConfig.enabled) {
    const { totpCode } = req.body;
    if (!totpCode) {
      // Distinct response code so the frontend knows to prompt for a code
      // rather than showing "invalid email or password" for a correct
      // password that just hasn't supplied 2FA yet.
      return res.status(200).json({ success: false, requiresTotp: true, message: '2FA code required.' });
    }

    const validTotp = twoFactor.verifyToken(totpConfig.secret, totpCode);
    if (!validTotp) {
      const backupIndex = await twoFactor.findMatchingBackupCodeIndex(totpCode, totpConfig.backupCodes);
      if (backupIndex === -1) {
        return res.status(401).json({ success: false, message: 'Invalid 2FA code.' });
      }
      // Postgres arrays are 1-indexed — backupIndex from
      // findMatchingBackupCodeIndex is a plain 0-indexed JS array position.
      await db.consumeBackupCodeAt(creator.username, backupIndex + 1);
      console.log(`[auth] @${creator.username} logged in using a 2FA backup code — ${totpConfig.backupCodes.length - 1} remaining.`);
    }
  }

  if (!process.env.JWT_SECRET) {
    console.error('[auth] JWT_SECRET not set — cannot issue token');
    return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
  }

  const token = jwt.sign(
    // `role: 'creator'` lets middleware/auth.js reject a fan or admin token
    // that happens to verify against the same JWT_SECRET — added alongside
    // fan accounts (middleware/fanAuth.js) so creator/fan/admin tokens are
    // all explicitly self-describing rather than relying on which fields
    // happen to be present. Tokens issued before this change won't carry
    // the claim and will need a fresh login — acceptable given the normal
    // 24h expiry already in place.
    { username: creator.username, email: creator.email, role: 'creator' },
    process.env.JWT_SECRET,
    { expiresIn: '24h' }
  );

  console.log(`[auth] Login: @${creator.username}`);

  return res.status(200).json({
    success: true,
    token,
    creator: {
      username:     creator.username,
      country:      creator.country,
      currency:     creator.currency,
      balance:      creator.balance,
      payoutHandle: creator.payoutHandle || null,
    },
  });
});

// ── POST /api/auth/forgot-password ────────────────────────────────────────────
// Body: { email }
// Self-serve password reset, step 1 — mirrors POST
// /api/admin/auth/forgot-password. ALWAYS returns a generic 200 regardless
// of whether the email exists — a distinguishing error here would let an
// attacker enumerate registered creator emails.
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

    const creator = await db.findCreatorByEmail(String(email).toLowerCase().trim());
    if (!creator) {
      return res.status(200).json(GENERIC_RESPONSE);
    }

    const code      = generateResetCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_EXPIRY_MINUTES * 60 * 1000);

    await db.createCreatorPasswordReset(creator.id, codeHash, expiresAt);

    try {
      await sendCreatorPasswordResetEmail(creator.email, creator.username, code, PASSWORD_RESET_EXPIRY_MINUTES);
    } catch (err) {
      // Same convention as admin/auth/forgot-password: a failed send means
      // this attempt has no working path back in via email, so it's
      // logged — but still a generic 200 so delivery failure can't be
      // distinguished from "no such email" either.
      console.error(`[auth/forgot-password] Failed to send reset email to @${creator.username}:`, err.message);
      return res.status(200).json(GENERIC_RESPONSE);
    }

    console.log(`[auth/forgot-password] Reset code sent to @${creator.username}`);
    return res.status(200).json(GENERIC_RESPONSE);
  } catch (err) {
    console.error('[auth/forgot-password] Error:', err.message);
    return res.status(200).json(GENERIC_RESPONSE);
  }
});

// ── POST /api/auth/reset-password ─────────────────────────────────────────────
// Body: { email, code, newPassword }
// Self-serve password reset, step 2 — mirrors POST
// /api/admin/auth/reset-password's expiry/attempts/consume logic exactly.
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

    const creator = await db.findCreatorByEmail(String(email).toLowerCase().trim());
    // Generic message — don't reveal whether the email exists.
    if (!creator) {
      return res.status(400).json({ success: false, message: 'Invalid or expired code.' });
    }

    const reset = await db.getActiveCreatorPasswordReset(creator.id);
    if (!reset) {
      return res.status(400).json({ success: false, message: 'No pending password reset. Request one via /api/auth/forgot-password first.' });
    }
    if (new Date(reset.expiresAt).getTime() <= Date.now()) {
      await db.consumeCreatorPasswordReset(reset.id);
      return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });
    }
    if (reset.attempts >= PASSWORD_RESET_MAX_ATTEMPTS) {
      await db.consumeCreatorPasswordReset(reset.id);
      return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
    }

    const codeOk = await bcrypt.compare(sanitizedCode, reset.codeHash);
    if (!codeOk) {
      await db.incrementCreatorPasswordResetAttempts(reset.id);
      return res.status(401).json({ success: false, message: 'Incorrect code.' });
    }

    await db.consumeCreatorPasswordReset(reset.id);
    const newPasswordHash = await bcrypt.hash(newPassword, 12);
    await db.setCreatorPassword(creator.username, newPasswordHash);

    console.log(`[auth/reset-password] Password reset for @${creator.username}`);

    return res.status(200).json({ success: true, message: 'Password updated. You can now log in with your new password.' });
  } catch (err) {
    console.error('[auth/reset-password] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Password reset failed.' });
  }
});

// ── POST /api/auth/verify-email ───────────────────────────────────────────────
// Body: { email, code }
//
// The other half of registration. Confirms the code emailed by /register
// (or /resend-verification) and, only once that succeeds, marks the email
// verified — mirrors POST /api/fans/verify-email's expiry/attempts/consume
// logic exactly.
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
  const creator = await db.findCreatorByEmail(normalizedEmail);
  // Generic message — don't reveal whether the account exists, same
  // reasoning as /login.
  if (!creator) {
    return res.status(400).json({ success: false, message: 'Invalid or expired code.' });
  }
  if (creator.emailVerified) {
    return res.status(400).json({ success: false, message: 'This email is already verified — log in instead.' });
  }

  const verification = await db.getActiveCreatorEmailVerification(creator.id);
  if (!verification) {
    return res.status(400).json({
      success: false,
      message: 'No pending verification. Request a new code via /api/auth/resend-verification.',
    });
  }
  if (new Date(verification.expiresAt).getTime() <= Date.now()) {
    await db.consumeCreatorEmailVerification(verification.id);
    return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });
  }
  if (verification.attempts >= EMAIL_VERIFICATION_MAX_ATTEMPTS) {
    await db.consumeCreatorEmailVerification(verification.id);
    return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
  }

  const codeOk = await bcrypt.compare(sanitizedCode, verification.codeHash);
  if (!codeOk) {
    await db.incrementCreatorEmailVerificationAttempts(verification.id);
    return res.status(401).json({ success: false, message: 'Incorrect code.' });
  }

  await db.consumeCreatorEmailVerification(verification.id);
  await db.markCreatorEmailVerified(creator.id);

  console.log(`[auth/verify-email] Verified: @${creator.username}`);

  return res.status(200).json({
    success: true,
    message: 'Email verified. You can now log in.',
    username: creator.username,
  });
});

// ── POST /api/auth/resend-verification ────────────────────────────────────────
// Body: { email }
//
// Always returns the same generic response regardless of whether the email
// is registered, already verified, or unverified — same enumeration-safe
// convention as POST /api/auth/forgot-password / POST
// /api/fans/resend-verification.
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
    const creator = await db.findCreatorByEmail(normalizedEmail);
    if (!creator || creator.emailVerified) {
      return res.status(200).json(GENERIC_RESPONSE);
    }

    const code      = generateResetCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MINUTES * 60 * 1000);
    await db.createCreatorEmailVerification(creator.id, codeHash, expiresAt);

    try {
      await sendCreatorEmailVerificationEmail(creator.email, creator.username, code, EMAIL_VERIFICATION_EXPIRY_MINUTES);
    } catch (err) {
      console.error(`[auth/resend-verification] Failed to send to ${creator.email}:`, err.message);
      return res.status(200).json(GENERIC_RESPONSE);
    }

    console.log(`[auth/resend-verification] New verification code sent: @${creator.username}`);
    return res.status(200).json(GENERIC_RESPONSE);
  } catch (err) {
    console.error('[auth/resend-verification] Error:', err.message);
    return res.status(200).json(GENERIC_RESPONSE);
  }
});

// ── GET /api/auth/me ───────────────────────────────────────────────────────────
// Requires a logged-in creator (Authorization: Bearer <token>).
// Returns the creator's own profile. Deliberately omits passwordHash,
// payoutPin, and KYC internals — this mirrors what /api/auth/login already
// hands back on success, not the full DB row.
router.get('/me', verifyToken, async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator account not found.' });
  }
  return res.status(200).json({
    success: true,
    creator: {
      username:     creator.username,
      email:        creator.email,
      emailVerified: creator.emailVerified,
      country:      creator.country,
      currency:     creator.currency,
      region:       creator.region,
      balance:      creator.balance,
      heldBalance:  creator.heldBalance,
      payoutHandle: creator.payoutHandle || null,
      createdAt:    creator.createdAt,
      displayName:  creator.displayName,
      bio:          creator.bio,
      avatarUrl:    creator.avatarUrl,
      discoverable: creator.discoverable,
    },
  });
});

// ── POST /api/auth/change-password ─────────────────────────────────────────────
// Requires a logged-in creator. Body: { currentPassword, newPassword }
// Distinct from /forgot-password + /reset-password (the out-of-session,
// emailed-code flow for a creator who's locked out) — this is for a
// creator who's already authenticated and just wants to rotate their
// password. Same length rules as registration/reset (8-72 chars, bcrypt's
// own 72-byte truncation limit).
router.post('/change-password', verifyToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'currentPassword and newPassword are required.',
      });
    }
    if (newPassword.length < 8 || newPassword.length > 72) {
      return res.status(400).json({ success: false, message: 'newPassword must be 8-72 characters.' });
    }

    const creator = await db.getCreator(req.user.username);
    if (!creator || !creator.passwordHash) {
      return res.status(404).json({ success: false, message: 'Creator account not found.' });
    }

    const isMatch = await bcrypt.compare(currentPassword, creator.passwordHash);
    if (!isMatch) {
      // Generic wording, same as /login — don't confirm/deny anything beyond "wrong".
      return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: 'New password must be different from the current password.' });
    }

    const newPasswordHash = await bcrypt.hash(newPassword, 12);
    await db.setCreatorPassword(creator.username, newPasswordHash);

    console.log(`[auth/change-password] Password changed for @${creator.username}`);
    return res.status(200).json({ success: true, message: 'Password updated.' });
  } catch (err) {
    console.error('[auth/change-password] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Password change failed — please try again.' });
  }
});

// ── PATCH /api/auth/me/email ────────────────────────────────────────────────────
// Requires a logged-in creator. Body: { newEmail, currentPassword }
// Gated on currentPassword rather than an emailed confirmation code —
// there's already an authenticated session, and email is how
// forgot-password codes and payout/KYC notices get delivered, so changing
// it is treated with the same weight as changing a password.
router.patch('/me/email', verifyToken, async (req, res) => {
  try {
    const { newEmail, currentPassword } = req.body || {};
    if (!newEmail || !currentPassword) {
      return res.status(400).json({
        success: false,
        message: 'newEmail and currentPassword are required.',
      });
    }
    const normalizedEmail = String(newEmail).toLowerCase().trim();
    if (!EMAIL_RE.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Invalid email address.' });
    }

    const creator = await db.getCreator(req.user.username);
    if (!creator || !creator.passwordHash) {
      return res.status(404).json({ success: false, message: 'Creator account not found.' });
    }

    const isMatch = await bcrypt.compare(currentPassword, creator.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
    }

    if (normalizedEmail === creator.email) {
      return res.status(400).json({ success: false, message: 'That is already your current email address.' });
    }

    // Pre-check for a friendly 409, same reasoning as /register — the
    // UNIQUE constraint below is still the final word on a race.
    const existing = await db.findCreatorByEmail(normalizedEmail);
    if (existing) {
      return res.status(409).json({ success: false, message: 'That email is already registered to another account.' });
    }

    const updated = await db.setCreatorEmail(creator.username, normalizedEmail);

    console.log(`[auth/me/email] Email changed for @${creator.username}`);
    return res.status(200).json({ success: true, message: 'Email updated.', email: updated.email });
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'creators_email_key') {
      return res.status(409).json({ success: false, message: 'That email is already registered to another account.' });
    }
    console.error('[auth/me/email] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Email change failed — please try again.' });
  }
});

const MAX_DISPLAY_NAME_LEN = 40; // same cap as middleware/validate.js's MAX_PAYER_NAME_LEN
const MAX_BIO_LEN          = 160;
const MAX_AVATAR_URL_LEN   = 500;

// Only http(s) URLs are accepted — avatarUrl is rendered as an <img src>
// on checkout.html, so a javascript:/data: URL here would be a stored-XSS
// vector on a payment page. A malformed or unreachable-but-well-formed
// URL isn't validated further (no fetch/HEAD check) — the frontend simply
// falls back to the letter-avatar if the image fails to load, same as
// having none set.
function isSafeAvatarUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

// ── PATCH /api/auth/me/profile ──────────────────────────────────────────────────
// Requires a logged-in creator. Body: { displayName?, bio?, avatarUrl? }
// Unlike change-password/me-email, no currentPassword required — these
// are public, non-sensitive fields (they're shown on the creator's own
// checkout/tip page to fans, not used for account recovery or security).
// Any field can be omitted (left unchanged) or sent as an empty string /
// null (cleared).
router.patch('/me/profile', verifyToken, async (req, res) => {
  try {
    const body = req.body || {};
    const update = {};

    if (Object.prototype.hasOwnProperty.call(body, 'displayName')) {
      const raw = body.displayName;
      if (raw === null || raw === '') {
        update.displayName = null;
      } else {
        const trimmed = String(raw).trim();
        if (trimmed.length > MAX_DISPLAY_NAME_LEN) {
          return res.status(400).json({ success: false, message: `displayName must be ${MAX_DISPLAY_NAME_LEN} characters or fewer.` });
        }
        update.displayName = trimmed || null;
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, 'bio')) {
      const raw = body.bio;
      if (raw === null || raw === '') {
        update.bio = null;
      } else {
        const trimmed = String(raw).trim();
        if (trimmed.length > MAX_BIO_LEN) {
          return res.status(400).json({ success: false, message: `bio must be ${MAX_BIO_LEN} characters or fewer.` });
        }
        update.bio = trimmed || null;
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, 'avatarUrl')) {
      const raw = body.avatarUrl;
      if (raw === null || raw === '') {
        update.avatarUrl = null;
      } else {
        const trimmed = String(raw).trim();
        if (trimmed.length > MAX_AVATAR_URL_LEN) {
          return res.status(400).json({ success: false, message: `avatarUrl must be ${MAX_AVATAR_URL_LEN} characters or fewer.` });
        }
        if (!isSafeAvatarUrl(trimmed)) {
          return res.status(400).json({ success: false, message: 'avatarUrl must be a valid http:// or https:// link.' });
        }
        update.avatarUrl = trimmed;
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, 'discoverable')) {
      if (typeof body.discoverable !== 'boolean') {
        return res.status(400).json({ success: false, message: 'discoverable must be true or false.' });
      }
      update.discoverable = body.discoverable;
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update — provide displayName, bio, avatarUrl, and/or discoverable.' });
    }

    const updated = await db.setCreatorProfile(req.user.username, update);

    return res.status(200).json({
      success: true,
      message: 'Profile updated.',
      creator: { displayName: updated.displayName, bio: updated.bio, avatarUrl: updated.avatarUrl, discoverable: updated.discoverable },
    });
  } catch (err) {
    console.error('[auth/me/profile] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Profile update failed — please try again.' });
  }
});

// ── GET /api/auth/me/export ───────────────────────────────────────────────────
// GDPR Article 15/20 (right of access / data portability) — a creator's
// full copy of the personal data BayaCash holds against their account:
// profile, KYC submission, and every transaction/dispute/subscription/
// co-stream tied to it. Read-only, no side effects. See
// db.exportCreatorData() for exact scope.
router.get('/me/export', verifyToken, async (req, res) => {
  try {
    const data = await db.exportCreatorData(req.user.username);
    if (!data) {
      return res.status(404).json({ success: false, message: 'Creator account not found.' });
    }
    return res.status(200).json({ success: true, export: data });
  } catch (err) {
    console.error('[auth/me/export] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Data export failed — please try again.' });
  }
});

// ── POST /api/auth/me/delete ──────────────────────────────────────────────────
// GDPR Article 17 (right to erasure) — self-service account deletion.
// Body: { password }
//
// This does NOT drop the row — see schema_account_deletion_migration.sql
// for why (transactions.creator_id is a NOT NULL FK, and financial records
// have their own legal retention requirement independent of this account
// existing). It anonymizes every directly-identifying field and disables
// login permanently; historical transactions/disputes/payouts remain
// intact and referentially valid, just no longer traceable back to a real
// name, email, or payout destination.
//
// Financial safeguards, in order — each protects a different way real
// money could otherwise be stranded or made unaccountable by this action:
//   1. balance/heldBalance must both be zero — otherwise money owed to
//      this creator becomes unclaimable the moment login is disabled.
//   2. no open disputes — a dispute mid-flight still needs a real,
//      reachable account behind it for evidence/response and any
//      eventual restoreDisputeWin() credit.
//   3. no active/past_due subscriptions — fans are still being charged
//      on this creator's behalf; deleting out from under that would leave
//      their payments crediting an anonymized, unreachable account.
//   4. no in-flight payout retry — a disbursement attempt is still being
//      retried against this exact creator; deleting mid-retry risks the
//      final successful attempt crediting/notifying an account that no
//      longer has any of its original identity attached.
// Any one of these failing returns 409 with guidance on what to resolve
// first, rather than silently blocking or (worse) proceeding anyway.
router.post('/me/delete', verifyToken, async (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password) {
      return res.status(400).json({ success: false, message: 'password is required to confirm account deletion.' });
    }

    const creator = await db.getCreator(req.user.username);
    if (!creator) {
      return res.status(404).json({ success: false, message: 'Creator account not found.' });
    }
    if (!creator.passwordHash) {
      return res.status(400).json({ success: false, message: 'This account has no password set — contact support to delete it.' });
    }

    const isMatch = await bcrypt.compare(password, creator.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Incorrect password.' });
    }

    const available = Number(creator.balance || '0');
    const held      = Number(creator.heldBalance || '0');
    if (available > 0 || held > 0) {
      return res.status(409).json({
        success: false,
        message: 'Withdraw your full balance before deleting your account.',
        balance: creator.balance,
        heldBalance: creator.heldBalance,
      });
    }

    const openDisputes = (await db.listDisputesForCreator(req.user.username))
      .filter(d => !['won', 'lost'].includes(d.status));
    if (openDisputes.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'You have an open payment dispute — it must be resolved before your account can be deleted.',
      });
    }

    const activeSubs = await db.listActiveSubscriptionsForCreator(req.user.username);
    if (activeSubs.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'You have active fan subscriptions — cancel them before deleting your account, so fans stop being charged on your behalf.',
      });
    }

    const pendingRetries = (await db.listPendingPayoutRetries())
      .filter(r => r.creatorUsername === req.user.username);
    if (pendingRetries.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'A payout is still being processed for your account — try again once it finishes.',
      });
    }

    const anonymized = await db.anonymizeCreatorAccount(req.user.username);
    if (!anonymized) {
      return res.status(404).json({ success: false, message: 'Creator account not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Your account has been deleted. Historical transaction records are retained as required for financial/tax compliance, with your personal details removed.',
    });
  } catch (err) {
    console.error('[auth/me/delete] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Account deletion failed — please try again.' });
  }
});

// ── 2FA (TOTP) management ─────────────────────────────────────────────────────
// See services/twoFactor.js for the setup → verify → enabled flow.

// POST /api/auth/2fa/setup — generates a new secret (NOT yet enabled) and
// returns a QR code to scan into an authenticator app.
router.post('/2fa/setup', verifyToken, async (req, res) => {
  try {
    const secret = twoFactor.generateSecret();
    await db.setPendingTotpSecret(req.user.username, secret);
    const qrCodeDataUrl = await twoFactor.buildQrCodeDataUrl(req.user.username, secret);
    return res.status(200).json({
      success: true, secret, qrCodeDataUrl,
      message: 'Scan this QR code in your authenticator app, then confirm with POST /api/auth/2fa/verify.',
    });
  } catch (err) {
    console.error('[auth/2fa/setup] Error:', err.message);
    return res.status(500).json({ success: false, message: '2FA setup failed — please try again.' });
  }
});

// POST /api/auth/2fa/verify — body: { totpCode }. Confirms the creator's
// authenticator app is correctly configured and flips 2FA on, issuing
// one-time backup codes.
router.post('/2fa/verify', verifyToken, async (req, res) => {
  try {
    const totpConfig = await db.getTotpConfig(req.user.username);
    if (!totpConfig || !totpConfig.secret) {
      return res.status(400).json({ success: false, message: 'No pending 2FA setup — call POST /api/auth/2fa/setup first.' });
    }
    if (!twoFactor.verifyToken(totpConfig.secret, req.body.totpCode)) {
      return res.status(401).json({ success: false, message: 'Invalid code — check your authenticator app and try again.' });
    }

    const backupCodes = twoFactor.generateBackupCodes();
    const hashedBackupCodes = await twoFactor.hashBackupCodes(backupCodes);
    await db.enableTotp(req.user.username, hashedBackupCodes);

    console.log(`[auth] @${req.user.username} enabled 2FA.`);
    return res.status(200).json({
      success: true, backupCodes,
      message: 'Save these backup codes somewhere safe — each can be used once if you lose access to your authenticator app. They will not be shown again.',
    });
  } catch (err) {
    console.error('[auth/2fa/verify] Error:', err.message);
    return res.status(500).json({ success: false, message: '2FA verification failed — please try again.' });
  }
});

// POST /api/auth/2fa/disable — body: { password } — requires re-entering
// the account password (not just an already-live JWT) since disabling 2FA
// is a meaningful security downgrade.
router.post('/2fa/disable', verifyToken, async (req, res) => {
  try {
    const creator = await db.getCreator(req.user.username);
    if (!creator || !(await bcrypt.compare(req.body.password || '', creator.passwordHash))) {
      return res.status(401).json({ success: false, message: 'Incorrect password.' });
    }
    await db.disableTotp(req.user.username);
    console.log(`[auth] @${req.user.username} disabled 2FA.`);
    return res.status(200).json({ success: true, message: '2FA disabled.' });
  } catch (err) {
    console.error('[auth/2fa/disable] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to disable 2FA — please try again.' });
  }
});

// GET /api/auth/2fa/status
router.get('/2fa/status', verifyToken, async (req, res) => {
  const totpConfig = await db.getTotpConfig(req.user.username);
  return res.status(200).json({
    success: true,
    enabled: !!(totpConfig && totpConfig.enabled),
    backupCodesRemaining: totpConfig ? totpConfig.backupCodes.length : 0,
  });
});

module.exports = router;
