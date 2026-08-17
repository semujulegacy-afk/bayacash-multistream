// routes/admin.js
//
// Administrative endpoints. Protected by middleware/adminAuth.js — either a
// per-admin JWT (POST /api/admin/auth/login) or the legacy shared
// ADMIN_SECRET_TOKEN as a bootstrap/break-glass fallback. See that file for
// the full auth contract, and schema_admin_users_migration.sql for why a
// per-admin login exists on top of the single shared token.
// Mount at /api/admin in server.js.
//
// ⚠️  NEVER expose this route without ADMIN_SECRET_TOKEN and JWT_SECRET set
//     in .env. Add IP allowlisting in production (nginx/firewall level).
//
// Endpoints:
//   POST /api/admin/auth/login            — admin login, issues a per-admin JWT (no auth required)
//   POST /api/admin/auth/forgot-password  — request a password-reset code (no auth required)
//   POST /api/admin/auth/reset-password   — confirm code + set new password (no auth required)
//   POST /api/admin/auth/2fa/setup        — begin TOTP 2FA setup (per-admin JWT session required)
//   POST /api/admin/auth/2fa/verify       — confirm setup code, enable 2FA, issue backup codes
//   POST /api/admin/auth/2fa/disable      — disable 2FA (requires re-entering password)
//   GET  /api/admin/auth/2fa/status       — whether 2FA is enabled + backup codes remaining
//   GET  /api/admin/admins                — list admin accounts
//   POST /api/admin/admins                — create an admin account (superadmin only)
//   POST /api/admin/admins/:username/deactivate — deactivate an admin account (superadmin only)
//   POST /api/admin/admins/:username/role — promote/demote an admin's role (superadmin only)
//   GET  /api/admin/metrics               — platform-wide financial metrics
//   GET  /api/admin/transactions          — full transaction ledger
//   GET  /api/admin/creators              — all creator accounts + balances
//   GET  /api/admin/payout-otp-activity   — payout destination-change OTP audit trail
//   GET  /api/admin/fraud/attempts        — velocity/fraud check log (blocked + flagged tip attempts)
//   GET  /api/admin/payout-retries        — payout retry queue (stuck/pending disbursement retries)
//   GET  /api/admin/audit-log             — admin action audit trail (crypto withdrawals, etc.)
//   GET  /api/admin/disputes              — dispute/chargeback queue (amount at risk, deadlines)
//   POST /api/admin/disputes/:id/resolve  — move a dispute through needs_response/under_review/won/lost
//   POST /api/admin/disputes/:id/restore  — credit the creator back after a 'won' dispute (separate, deliberate action)
//   GET  /api/admin/message-reports       — creator/fan messaging abuse-report queue (?status=open|resolved|all)
//   POST /api/admin/message-reports/:id/resolve — close a message report, with an optional note
//   GET  /api/admin/kyc/pending           — creators awaiting identity-verification review
//   POST /api/admin/kyc/:username/review  — approve/reject a pending KYC submission
//   POST /api/admin/kyc/:username/recheck-dojah — re-run the automated Dojah check (e.g. after a transient provider outage)
//   GET  /api/admin/kyc/:username/widget-images — fresh (never-stored) ID/selfie image links for a creator who used the eKYC widget
//   GET  /api/admin/refunds               — refund queue (?status=pending|succeeded|failed|all)
//   POST /api/admin/transactions/:id/refund — issue a fan-tip refund (reverses the provider charge + debits the creator)
//   GET  /api/admin/referrals             — referral activity + reward-sweep visibility (?status=pending|rewarded|all)
//   GET  /api/admin/api-keys              — creator API keys across every creator (?status=active|revoked|all)
//   POST /api/admin/api-keys/:id/tier     — change a key's rate-limit tier (free|standard|pro)
//   POST /api/admin/api-keys/:id/revoke   — admin-initiated key revoke

const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const router  = express.Router();
const adminAuth = require('../middleware/adminAuth');
const { requireSuperadmin } = require('../middleware/adminAuth');
const { generatePlatformMetrics } = require('../services/analytics');
const { runReleaseSweep } = require('../services/holdRelease');
const { runReconciliationSweep } = require('../services/reconciliation');
const { recordAdminAction } = require('../services/auditLog');
const { issueRefund } = require('../services/refunds');
const { sendKycDecisionEmail, sendAdminPasswordResetEmail } = require('../services/notifier');
const notifications = require('../services/notifications');
const db = require('../services/db');
const dojah = require('../services/providers/dojah');
const twoFactor = require('../services/twoFactor');
const { v4: uuidv4 } = require('uuid');

const ADMIN_USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;
const ADMIN_ROLES = new Set(['admin', 'superadmin']);

// ── Admin password reset config ─────────────────────────────────────────────
// Same numbers as the payout-destination OTP (routes/payouts.js) — no
// reason for an admin's own account recovery to be less strict than a
// creator's payout-destination change.
const PASSWORD_RESET_EXPIRY_MINUTES = 10;
const PASSWORD_RESET_MAX_ATTEMPTS   = 5;

function generateAdminResetCode() {
  // 6-digit numeric code, zero-padded — crypto.randomInt is CSPRNG-backed,
  // same reasoning as generateOtpCode() in routes/payouts.js.
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

// ── POST /api/admin/auth/login ────────────────────────────────────────────────
// Body: { username, password }
// Deliberately mounted BEFORE router.use(adminAuth) below — logging in is
// the one admin action that can't require an admin session to already
// exist. Rate-limited separately and more strictly than the rest of
// /api/admin — see adminLoginLimiter in server.js.
router.post('/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'username and password are required.' });
    }
    if (!process.env.JWT_SECRET) {
      console.error('[admin/auth/login] JWT_SECRET not set — cannot issue admin token');
      return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
    }

    const admin = await db.getAdminUserByUsername(username);
    // Generic message either way — don't reveal whether the username exists.
    if (!admin || !admin.active) {
      return res.status(401).json({ success: false, message: 'Invalid username or password.' });
    }

    const isMatch = await bcrypt.compare(password, admin.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid username or password.' });
    }

    // 2FA gate — see services/twoFactor.js. Only applies once an admin has
    // completed setup (POST /api/admin/auth/2fa/verify flips totp_enabled
    // to true); a pending-but-unconfirmed secret never blocks login. Same
    // shape as the creator login gate in routes/auth.js — deliberately
    // identical rather than reinvented, so the two flows stay in sync.
    const totpConfig = await db.getAdminTotpConfig(admin.username);
    if (totpConfig && totpConfig.enabled) {
      const { totpCode } = req.body;
      if (!totpCode) {
        // Distinct response shape so the frontend knows to prompt for a
        // code rather than showing "invalid username or password" for a
        // correct password that just hasn't supplied 2FA yet.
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
        await db.consumeAdminBackupCodeAt(admin.username, backupIndex + 1);
        console.log(`[admin/auth/login] @${admin.username} logged in using a 2FA backup code — ${totpConfig.backupCodes.length - 1} remaining.`);
      }
    }

    const token = jwt.sign(
      // `role: 'admin'` is the "this is an admin token at all" claim that
      // middleware/adminAuth.js checks — kept as-is for backward compat.
      // `adminRole` carries the actual permission level (admin/superadmin);
      // adminAuth re-reads it fresh from admin_users on every request
      // rather than trusting this claim, so a role change takes effect
      // immediately without waiting for the token to expire.
      { sub: admin.username, role: 'admin', adminRole: admin.role },
      process.env.JWT_SECRET,
      { expiresIn: '12h' }
    );

    await db.touchAdminUserLogin(admin.username);
    console.log(`[admin/auth/login] Login: @${admin.username}`);

    return res.status(200).json({ success: true, token, admin: { username: admin.username, role: admin.role } });
  } catch (err) {
    console.error('[admin/auth/login] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Login failed.' });
  }
});

// ── POST /api/admin/auth/forgot-password ──────────────────────────────────────
// Body: { username }
// Self-serve password reset, step 1. Same shape as the payout-destination
// OTP flow (routes/payouts.js /configure): emails a 6-digit code, expires in
// PASSWORD_RESET_EXPIRY_MINUTES, capped attempts. Mounted before adminAuth
// for the same reason /auth/login is — a locked-out admin has no session to
// present. Rate-limited by the same adminLoginLimiter as /auth/login (see
// server.js) since, like login, it's reachable with nothing but a guessed
// username.
//
// ALWAYS returns a generic 200 regardless of whether the username exists or
// has an email on file — a distinguishing error here would let an attacker
// enumerate valid admin usernames or learn which ones can be reset at all.
router.post('/auth/forgot-password', async (req, res) => {
  const GENERIC_RESPONSE = {
    success: true,
    message: 'If that admin account exists and has an email on file, a reset code has been sent.',
  };
  try {
    const { username } = req.body || {};
    if (!username) {
      return res.status(400).json({ success: false, message: 'username is required.' });
    }

    const admin = await db.getAdminUserByUsername(username);
    if (!admin || !admin.active || !admin.email) {
      return res.status(200).json(GENERIC_RESPONSE);
    }

    const code      = generateAdminResetCode();
    const codeHash  = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_EXPIRY_MINUTES * 60 * 1000);

    await db.createAdminPasswordReset(admin.id, codeHash, expiresAt);

    try {
      await sendAdminPasswordResetEmail(admin.email, admin.username, code, PASSWORD_RESET_EXPIRY_MINUTES);
    } catch (err) {
      // Same convention as routes/payouts.js: a failed send here means the
      // admin has no working path back in via email this attempt, so it's
      // surfaced rather than silently swallowed — but never via a response
      // shape that would let an attacker distinguish "no such admin" from
      // "email delivery failed", hence still a 200 with a slightly softer
      // generic message rather than a 502.
      console.error(`[admin/auth/forgot-password] Failed to send reset email to @${admin.username}:`, err.message);
      return res.status(200).json(GENERIC_RESPONSE);
    }

    console.log(`[admin/auth/forgot-password] Reset code sent to @${admin.username}`);
    return res.status(200).json(GENERIC_RESPONSE);
  } catch (err) {
    console.error('[admin/auth/forgot-password] Error:', err.message);
    // Still generic — an internal error here shouldn't leak account existence either.
    return res.status(200).json(GENERIC_RESPONSE);
  }
});

// ── POST /api/admin/auth/reset-password ───────────────────────────────────────
// Body: { username, code, newPassword }
// Self-serve password reset, step 2. Verifies the code from
// /auth/forgot-password and, if valid, sets a new password — mirrors
// POST /api/payouts/configure/verify's expiry/attempts/consume logic exactly.
router.post('/auth/reset-password', async (req, res) => {
  try {
    const { username, code, newPassword } = req.body || {};
    if (!username || !code || !newPassword) {
      return res.status(400).json({ success: false, message: 'username, code, and newPassword are required.' });
    }
    const sanitizedCode = String(code).trim();
    if (!/^\d{6}$/.test(sanitizedCode)) {
      return res.status(400).json({ success: false, message: 'code must be a 6-digit number.' });
    }
    if (newPassword.length < 8 || newPassword.length > 72) {
      return res.status(400).json({ success: false, message: 'newPassword must be 8-72 characters.' });
    }

    const admin = await db.getAdminUserByUsername(username);
    // Generic message — don't reveal whether the username exists, same
    // reasoning as /auth/login.
    if (!admin || !admin.active) {
      return res.status(400).json({ success: false, message: 'Invalid or expired code.' });
    }

    const reset = await db.getActiveAdminPasswordReset(admin.id);
    if (!reset) {
      return res.status(400).json({ success: false, message: 'No pending password reset. Request one via /auth/forgot-password first.' });
    }
    if (new Date(reset.expiresAt).getTime() <= Date.now()) {
      await db.consumeAdminPasswordReset(reset.id);
      return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });
    }
    if (reset.attempts >= PASSWORD_RESET_MAX_ATTEMPTS) {
      await db.consumeAdminPasswordReset(reset.id);
      return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
    }

    const codeOk = await bcrypt.compare(sanitizedCode, reset.codeHash);
    if (!codeOk) {
      await db.incrementAdminPasswordResetAttempts(reset.id);
      return res.status(401).json({ success: false, message: 'Incorrect code.' });
    }

    await db.consumeAdminPasswordReset(reset.id);
    const newPasswordHash = await bcrypt.hash(newPassword, 12);
    await db.setAdminUserPassword(admin.username, newPasswordHash);

    console.log(`[admin/auth/reset-password] Password reset for @${admin.username}`);

    return res.status(200).json({ success: true, message: 'Password updated. You can now log in with your new password.' });
  } catch (err) {
    console.error('[admin/auth/reset-password] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Password reset failed.' });
  }
});

// Apply auth to every other admin route.
router.use(adminAuth);

// ── Admin 2FA (TOTP) management ─────────────────────────────────────────────
// See services/twoFactor.js for the setup → verify → enabled flow; the
// login-time gate lives above in POST /auth/login. Direct mirror of the
// creator-facing routes in routes/auth.js.
//
// All four routes require a real per-admin JWT session (req.adminActor.method
// === 'jwt') rather than the shared master token — the master token has no
// admin_users row of its own to store a secret/backup codes against, and
// letting it manage "someone's" 2FA would be managing nobody's.
function requireJwtAdminActor(req, res, next) {
  if (req.adminActor?.method !== 'jwt') {
    return res.status(403).json({
      success: false,
      message: '2FA management requires a per-admin login session — the shared admin token has no individual account to secure.',
    });
  }
  return next();
}

// POST /api/admin/auth/2fa/setup — generates a new secret (NOT yet
// enabled) and returns a QR code to scan into an authenticator app.
router.post('/auth/2fa/setup', requireJwtAdminActor, async (req, res) => {
  try {
    const secret = twoFactor.generateSecret();
    await db.setPendingAdminTotpSecret(req.adminActor.username, secret);
    const qrCodeDataUrl = await twoFactor.buildQrCodeDataUrl(req.adminActor.username, secret);
    return res.status(200).json({
      success: true, secret, qrCodeDataUrl,
      message: 'Scan this QR code in your authenticator app, then confirm with POST /api/admin/auth/2fa/verify.',
    });
  } catch (err) {
    console.error('[admin/auth/2fa/setup] Error:', err.message);
    return res.status(500).json({ success: false, message: '2FA setup failed — please try again.' });
  }
});

// POST /api/admin/auth/2fa/verify — body: { totpCode }. Confirms the
// admin's authenticator app is correctly configured and flips 2FA on,
// issuing one-time backup codes.
router.post('/auth/2fa/verify', requireJwtAdminActor, async (req, res) => {
  try {
    const totpConfig = await db.getAdminTotpConfig(req.adminActor.username);
    if (!totpConfig || !totpConfig.secret) {
      return res.status(400).json({ success: false, message: 'No pending 2FA setup — call POST /api/admin/auth/2fa/setup first.' });
    }
    if (!twoFactor.verifyToken(totpConfig.secret, req.body.totpCode)) {
      return res.status(401).json({ success: false, message: 'Invalid code — check your authenticator app and try again.' });
    }

    const backupCodes = twoFactor.generateBackupCodes();
    const hashedBackupCodes = await twoFactor.hashBackupCodes(backupCodes);
    await db.enableAdminTotp(req.adminActor.username, hashedBackupCodes);

    console.log(`[admin/auth/2fa/verify] @${req.adminActor.username} enabled 2FA.`);
    return res.status(200).json({
      success: true, backupCodes,
      message: 'Save these backup codes somewhere safe — each can be used once if you lose access to your authenticator app. They will not be shown again.',
    });
  } catch (err) {
    console.error('[admin/auth/2fa/verify] Error:', err.message);
    return res.status(500).json({ success: false, message: '2FA verification failed — please try again.' });
  }
});

// POST /api/admin/auth/2fa/disable — body: { password } — requires
// re-entering the account password (not just an already-live JWT) since
// disabling 2FA on an admin account is a meaningful security downgrade.
router.post('/auth/2fa/disable', requireJwtAdminActor, async (req, res) => {
  try {
    const admin = await db.getAdminUserByUsername(req.adminActor.username);
    if (!admin || !(await bcrypt.compare(req.body.password || '', admin.passwordHash))) {
      return res.status(401).json({ success: false, message: 'Incorrect password.' });
    }
    await db.disableAdminTotp(req.adminActor.username);
    console.log(`[admin/auth/2fa/disable] @${req.adminActor.username} disabled 2FA.`);
    return res.status(200).json({ success: true, message: '2FA disabled.' });
  } catch (err) {
    console.error('[admin/auth/2fa/disable] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to disable 2FA — please try again.' });
  }
});

// GET /api/admin/auth/2fa/status
router.get('/auth/2fa/status', requireJwtAdminActor, async (req, res) => {
  const totpConfig = await db.getAdminTotpConfig(req.adminActor.username);
  return res.status(200).json({
    success: true,
    enabled: !!(totpConfig && totpConfig.enabled),
    backupCodesRemaining: totpConfig ? totpConfig.backupCodes.length : 0,
  });
});

// Resolves the name attached to actions like a dispute resolution or a KYC
// decision. A JWT session is a verified identity (middleware/adminAuth.js
// already checked it against admin_users) so it's used as-is. The legacy
// master token has no per-person identity behind it — that caller can still
// self-report via X-Admin-Actor for context, but it's clearly marked as
// unverified rather than presented the same way a real login is.
function resolveAdminActor(req) {
  if (req.adminActor?.method === 'jwt') return req.adminActor.username;
  const selfReported = (req.headers['x-admin-actor'] || '').toString().slice(0, 200).trim();
  return selfReported ? `${selfReported} (unverified, master token)` : 'unknown (master token)';
}

// Shared title/body for the in-app notification a creator gets when a
// dispute they're involved in moves to a new status — used by both the
// single-item and bulk resolve routes below, so the wording stays in sync.
// Deliberately doesn't promise a specific timeline for 'won' — crediting
// the balance back is a separate, deliberate POST .../restore action (see
// its own comment above), which may not happen the same moment this fires.
function disputeResolutionNotification(status, transactionId, note) {
  const noteSuffix = note ? ` Note from our team: ${note}` : '';
  switch (status) {
    case 'won':
      return {
        title: 'Dispute resolved in your favor',
        body: `Your dispute for transaction ${transactionId} was resolved in your favor.${noteSuffix}`,
      };
    case 'lost':
      return {
        title: 'Dispute resolved against you',
        body: `Your dispute for transaction ${transactionId} was resolved against you — the disputed amount remains deducted from your balance.${noteSuffix}`,
      };
    case 'needs_response':
      return {
        title: 'Your dispute needs a response',
        body: `Your dispute for transaction ${transactionId} needs a response from you — please reply via your dashboard.${noteSuffix}`,
      };
    default: // 'under_review'
      return {
        title: 'Your dispute is under review',
        body: `Your dispute for transaction ${transactionId} is now under review.${noteSuffix}`,
      };
  }
}

// ── Admin account management ──────────────────────────────────────────────────
// Managing admins is itself an admin action — reachable via either a JWT
// session or the master token, same as every other route below.

router.get('/admins', async (req, res) => {
  try {
    const admins = await db.listAdminUsers();
    res.status(200).json({ success: true, count: admins.length, admins });
  } catch (err) {
    console.error('[admin/admins] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to list admins.' });
  }
});

// Creating an admin — and therefore the role it starts with — is itself
// account-management, not a day-to-day action, so it requires superadmin
// same as deactivation and role changes below.
router.post('/admins', requireSuperadmin, async (req, res) => {
  try {
    const { username, password, role, email } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'username and password are required.' });
    }
    const normalizedUsername = String(username).toLowerCase().trim();
    if (!ADMIN_USERNAME_RE.test(normalizedUsername)) {
      return res.status(400).json({
        success: false,
        message: 'username must be 3-32 characters and contain only letters, numbers, and underscores.',
      });
    }
    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({ success: false, message: 'password must be 8-72 characters.' });
    }
    const normalizedRole = role ? String(role).toLowerCase().trim() : 'admin';
    if (!ADMIN_ROLES.has(normalizedRole)) {
      return res.status(400).json({ success: false, message: `role must be one of: ${[...ADMIN_ROLES].join(', ')}.` });
    }
    if (await db.getAdminUserByUsername(normalizedUsername)) {
      return res.status(409).json({ success: false, message: 'That admin username already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const created = await db.createAdminUser({
      username: normalizedUsername,
      passwordHash,
      role: normalizedRole,
      email: email ? String(email).trim() : null,
    });

    await recordAdminAction({
      action: 'admin_create',
      req,
      outcome: 'success',
      detail: { username: created.username, role: created.role },
    });

    res.status(201).json({ success: true, admin: { username: created.username, role: created.role, active: created.active } });
  } catch (err) {
    console.error('[admin/admins create] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to create admin.' });
  }
});

router.post('/admins/:username/deactivate', requireSuperadmin, async (req, res) => {
  try {
    const { username } = req.params;
    const target = await db.getAdminUserByUsername(username);
    if (!target) {
      return res.status(404).json({ success: false, message: `No admin found with username @${username}.` });
    }

    // Refuse to deactivate the last active superadmin — otherwise the
    // platform is left with no one who can create/reactivate an admin or
    // reach the crypto treasury withdraw route (short of the master token).
    if (target.role === 'superadmin' && target.active) {
      const remaining = await db.countActiveAdminsByRole('superadmin');
      if (remaining <= 1) {
        return res.status(409).json({
          success: false,
          message: 'Cannot deactivate the last active superadmin. Promote another admin to superadmin first.',
        });
      }
    }

    const updated = await db.setAdminUserActive(username, false);

    await recordAdminAction({
      action: 'admin_deactivate',
      req,
      outcome: 'success',
      detail: { username: updated.username },
    });

    res.status(200).json({ success: true, admin: { username: updated.username, active: updated.active } });
  } catch (err) {
    console.error('[admin/admins deactivate] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to deactivate admin.' });
  }
});

// ── POST /api/admin/admins/:username/role ─────────────────────────────────────
// Body: { role }  role ∈ admin | superadmin
// Promotes/demotes an admin. Same last-superadmin protection as deactivation
// above — demoting the only remaining superadmin to 'admin' would have the
// identical effect of locking the platform out of account management and
// crypto treasury withdrawals, just without the account being inactive.
router.post('/admins/:username/role', requireSuperadmin, async (req, res) => {
  try {
    const { username } = req.params;
    const { role } = req.body || {};
    const normalizedRole = role ? String(role).toLowerCase().trim() : null;
    if (!normalizedRole || !ADMIN_ROLES.has(normalizedRole)) {
      return res.status(400).json({ success: false, message: `role must be one of: ${[...ADMIN_ROLES].join(', ')}.` });
    }

    const target = await db.getAdminUserByUsername(username);
    if (!target) {
      return res.status(404).json({ success: false, message: `No admin found with username @${username}.` });
    }

    if (target.role === 'superadmin' && normalizedRole === 'admin' && target.active) {
      const remaining = await db.countActiveAdminsByRole('superadmin');
      if (remaining <= 1) {
        return res.status(409).json({
          success: false,
          message: 'Cannot demote the last active superadmin. Promote another admin to superadmin first.',
        });
      }
    }

    const updated = await db.setAdminUserRole(username, normalizedRole);

    await recordAdminAction({
      action: 'admin_role_change',
      req,
      outcome: 'success',
      detail: { username: updated.username, role: updated.role },
    });

    res.status(200).json({ success: true, admin: { username: updated.username, role: updated.role, active: updated.active } });
  } catch (err) {
    console.error('[admin/admins role] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to update admin role.' });
  }
});

// ── GET /api/admin/metrics ────────────────────────────────────────────────────

router.get('/metrics', async (req, res) => {
  try {
    const metrics = await generatePlatformMetrics();
    res.status(200).json({ success: true, metrics });
  } catch (err) {
    console.error('[admin/metrics] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to compile metrics.' });
  }
});

// ── GET /api/admin/transactions ───────────────────────────────────────────────

router.get('/transactions', async (req, res) => {
  try {
    const all = await db.getAllTransactions();
    const { status, type, provider, limit } = req.query;

    let filtered = all;
    if (status)   filtered = filtered.filter(t => t.status   === status);
    if (type)     filtered = filtered.filter(t => t.type     === type);
    if (provider) filtered = filtered.filter(t => t.provider === provider);

    // Already ordered most-recent-first by the DB query, but re-sort
    // defensively in case filters reordered anything.
    filtered.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    const cap = parseInt(limit, 10) || 100;
    filtered = filtered.slice(0, cap);

    res.status(200).json({
      success: true,
      count:   filtered.length,
      transactions: filtered,
    });
  } catch (err) {
    console.error('[admin/transactions] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch transactions.' });
  }
});

// ── GET /api/admin/creators ───────────────────────────────────────────────────

router.get('/creators', async (req, res) => {
  try {
    const creators = await db.getAllCreators();
    res.status(200).json({
      success:  true,
      count:    creators.length,
      creators,
    });
  } catch (err) {
    console.error('[admin/creators] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch creators.' });
  }
});

// ── GET /api/admin/risk-dashboard ───────────────────────────────────────────────
//
// Read-only aggregation surfacing creators with at least one risk signal —
// failed/declined tips, open or resolved disputes, refunds, or a
// non-verified KYC status. See db.getAdminRiskDashboard for the exact
// criteria. Never mutates anything; purely a triage list for ops/finance.
router.get('/risk-dashboard', async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const creators = await db.getAdminRiskDashboard(limit);
    res.status(200).json({ success: true, count: creators.length, creators });
  } catch (err) {
    console.error('[admin/risk-dashboard] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch risk dashboard.' });
  }
});

// ── GET /api/admin/payout-otp-activity ────────────────────────────────────────
//
// Surfaces the payout-destination-change OTP audit trail (see
// schema_payout_otp_migration.sql) — every code ever requested, whether it
// was confirmed, how many wrong guesses were made, and by whom. Nothing in
// this table is ever deleted (createPayoutOtp/consumePayoutOtp only ever
// UPDATE the `consumed` flag), so this reflects complete history, not just
// whatever's currently pending.
//
// ?pendingOnly=true — only rows still awaiting confirmation. Once
//                     services/payoutOtpExpiryMonitor.js's sweep has run,
//                     an expired-but-never-confirmed row is proactively
//                     marked consumed within minutes of expiring, so in
//                     steady state this reflects genuinely live requests,
//                     not stale ones sitting on an old timestamp — though
//                     a row can still very briefly appear here in the
//                     narrow window between expiring and the next sweep.
// ?limit=N          — defaults to 200

router.get('/payout-otp-activity', async (req, res) => {
  try {
    const pendingOnly = req.query.pendingOnly === 'true';
    const limit = parseInt(req.query.limit, 10) || 200;

    const activity = await db.listPayoutOtpActivity({ pendingOnly, limit });

    res.status(200).json({
      success: true,
      count:   activity.length,
      activity,
    });
  } catch (err) {
    console.error('[admin/payout-otp-activity] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch payout OTP activity.' });
  }
});

// ── GET /api/admin/withdrawals/at-risk ────────────────────────────────────────
//
// Surfaces pending withdrawals approaching or past the 48h processing SLA,
// so they can be manually pushed through before a creator notices a breach.
// ?withinHours=N (default 6) — how close to the deadline counts as "at risk"
//
// NOTE: relies on a `slaDeadline` field on withdrawal transactions, computed
// in routes/payouts.js at creation time (requestedAt + 48h). The current
// schema doesn't have a dedicated sla_deadline column yet — see migration
// notes — so this is derived here from `timestamp + 48h` as an equivalent
// until that column is added.

router.get('/withdrawals/at-risk', async (req, res) => {
  try {
    const all = await db.getAllTransactions();
    const withinHours = parseFloat(req.query.withinHours) || 6;
    const now = Date.now();
    const SLA_HOURS = 48;

    const pendingWithdrawals = all.filter(t => t.type === 'withdrawal' && t.status === 'pending');

    const atRisk = pendingWithdrawals
      .map(t => {
        const deadlineMs = new Date(t.timestamp).getTime() + SLA_HOURS * 60 * 60 * 1000;
        const hoursRemaining = (deadlineMs - now) / (1000 * 60 * 60);
        return { ...t, slaDeadline: new Date(deadlineMs).toISOString(), hoursRemaining: Math.round(hoursRemaining * 10) / 10 };
      })
      .filter(t => t.hoursRemaining <= withinHours)
      .sort((a, b) => a.hoursRemaining - b.hoursRemaining);

    res.status(200).json({
      success: true,
      count:   atRisk.length,
      breached: atRisk.filter(t => t.hoursRemaining < 0).length,
      withdrawals: atRisk,
    });
  } catch (err) {
    console.error('[admin/withdrawals/at-risk] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to check withdrawal SLAs.' });
  }
});

// ── GET /api/admin/payout-retries ─────────────────────────────────────────────
//
// Surfaces the payout retry queue (see schema_payout_retry_migration.sql,
// services/payoutRetryQueue.js) — every disbursement that failed transiently
// and is waiting on backoff for its next attempt, or is being attempted right
// now. Rows here disappear once they either succeed (resolved 'succeeded') or
// exhaust their attempts / hit a permanent error (resolved 'exhausted' — at
// which point the balance was already reversed and a dead-letter alert was
// sent; see reverseAndFail() in payoutRetryQueue.js). This endpoint only
// shows what's still actively in flight, ordered by next_attempt_at so the
// most-overdue row — the one most likely stuck — is first.

router.get('/payout-retries', async (req, res) => {
  try {
    const retries = await db.listPendingPayoutRetries();
    res.status(200).json({
      success: true,
      count:   retries.length,
      retries,
    });
  } catch (err) {
    console.error('[admin/payout-retries] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch payout retry queue.' });
  }
});

// ── POST /api/admin/holds/release-sweep ───────────────────────────────────────
//
// Manually triggers the card-hold release sweep (normally runs automatically
// every 15 minutes — see services/holdRelease.js). Useful for testing or
// forcing an immediate release after a config change.

router.post('/holds/release-sweep', async (req, res) => {
  try {
    const result = await runReleaseSweep();
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('[admin/holds/release-sweep] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to run release sweep.' });
  }
});


// ── POST /api/admin/reconciliation/sweep ──────────────────────────────────────
//
// Manually triggers the ledger reconciliation sweep (normally runs
// automatically every hour — see services/reconciliation.js). Re-verifies
// recent tips against each provider directly; useful right after a webhook
// outage or provider incident to check for drift without waiting an hour.
// Detection only — never mutates a balance.

router.post('/reconciliation/sweep', async (req, res) => {
  try {
    const hoursBack = req.body?.hoursBack ? Number(req.body.hoursBack) : undefined;
    const result = await runReconciliationSweep(hoursBack ? { hoursBack } : undefined);
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('[admin/reconciliation/sweep] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to run reconciliation sweep.' });
  }
});


// ── GET /api/admin/fraud/attempts ─────────────────────────────────────────────
//
// Surfaces the velocity/fraud check log (see schema_fraud_check_migration.sql
// and services/fraudCheck.js) — every POST /api/checkout/process-tip attempt
// that was blocked or flagged, plus optionally the allowed ones too. This is
// the only place a BLOCKED attempt is visible at all: it never became a real
// transaction row, so it doesn't show up in /api/admin/transactions.
//
// ?outcome=flagged|blocked|allowed|all — defaults to flagged+blocked
//                                         (i.e. omit 'allowed')
// ?limit=N                              — defaults to 200

router.get('/fraud/attempts', async (req, res) => {
  try {
    const { outcome } = req.query;
    const limit = parseInt(req.query.limit, 10) || 200;

    const ALLOWED_OUTCOMES = new Set(['flagged', 'blocked', 'allowed', 'all']);
    if (outcome && !ALLOWED_OUTCOMES.has(outcome)) {
      return res.status(400).json({
        success: false,
        message: `Invalid outcome. Must be one of: ${[...ALLOWED_OUTCOMES].join(', ')}.`,
      });
    }

    const attempts = await db.listFraudAttempts({ outcome, limit });

    res.status(200).json({
      success: true,
      count:   attempts.length,
      attempts,
    });
  } catch (err) {
    console.error('[admin/fraud/attempts] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch fraud attempts.' });
  }
});


// ── GET /api/admin/audit-log ───────────────────────────────────────────────────
//
// Admin action audit trail (see schema_admin_audit_migration.sql and
// services/auditLog.js) — currently covers POST /api/admin/crypto/withdraw
// (success and failure both logged). "actor" is self-reported via the
// X-Admin-Actor header on the original request, not cryptographically
// verified — there's a single shared ADMIN_SECRET_TOKEN, not per-admin
// logins, so this is an accountability convention, not an auth mechanism.
//
// ?action=crypto_withdraw   — filter to one action type
// ?limit=N                  — defaults to 200

router.get('/audit-log', async (req, res) => {
  try {
    const { action } = req.query;
    const limit = parseInt(req.query.limit, 10) || 200;

    const entries = await db.listAdminAuditLog({ action, limit });

    res.status(200).json({
      success: true,
      count:   entries.length,
      entries,
    });
  } catch (err) {
    console.error('[admin/audit-log] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch audit log.' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// DISPUTE / CHARGEBACK QUEUE
// ═════════════════════════════════════════════════════════════════════════════
//
// See schema_dispute_queue_migration.sql. Rows are created by
// routes/webhooks.js the moment a Stripe/Paystack dispute clawback fires —
// this is the sibling queue to /api/admin/payout-retries and
// /api/admin/fraud/attempts: open disputes, amount at risk, provider, and
// the deadline to respond, in one place instead of hunting through
// /api/admin/transactions for status='disputed' rows.

// ── GET /api/admin/disputes ───────────────────────────────────────────────────
// ?status=open|needs_response|under_review|won|lost|all — defaults to every
//                                                          still-active dispute
// ?limit=N — defaults to 200
router.get('/disputes', async (req, res) => {
  try {
    const { status } = req.query;
    const ALLOWED = new Set(['open', 'needs_response', 'under_review', 'won', 'lost', 'all']);
    if (status && !ALLOWED.has(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${[...ALLOWED].join(', ')}.`,
      });
    }
    const limit = parseInt(req.query.limit, 10) || 200;
    const disputes = await db.listDisputes({ status, limit });

    res.status(200).json({
      success: true,
      count:   disputes.length,
      amountAtRisk: disputes.reduce((sum, d) => sum + Number(d.amountAtRisk || 0), 0),
      disputes,
    });
  } catch (err) {
    console.error('[admin/disputes] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch dispute queue.' });
  }
});

// ── POST /api/admin/disputes/:id/resolve ──────────────────────────────────────
// Body: { status, note? }  status ∈ needs_response | under_review | won | lost
// 'won'/'lost' stamp resolved_at; the other two are just status updates as
// the dispute moves through the provider's own review process. Nothing here
// reverses the clawback automatically on 'won' — evidence outcomes vary
// (partial refunds, provider-side re-credits) and that money movement
// should be a deliberate, reviewed action, not implicit in a status change.
router.post('/disputes/:id/resolve', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, note } = req.body || {};
    const ALLOWED = new Set(['needs_response', 'under_review', 'won', 'lost']);
    if (!ALLOWED.has(status)) {
      return res.status(400).json({
        success: false,
        message: `status must be one of: ${[...ALLOWED].join(', ')}.`,
      });
    }

    const existing = await db.getDispute(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Dispute not found.' });
    }

    const reviewer = resolveAdminActor(req);
    const updated = await db.resolveDispute(id, { status, reviewer, note });

    await recordAdminAction({
      action: 'dispute_resolve',
      req,
      outcome: 'success',
      detail: { disputeId: id, transactionId: existing.transactionId, status, note: note || null },
    });

    const { title, body } = disputeResolutionNotification(status, existing.transactionId, note);
    notifications.notify(existing.creator, {
      type: 'dispute.resolved',
      title,
      body,
      data: { disputeId: id, transactionId: existing.transactionId, status },
    });

    res.status(200).json({ success: true, dispute: updated });
  } catch (err) {
    console.error('[admin/disputes/resolve] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to update dispute.' });
  }
});

// ── POST /api/admin/disputes/:id/restore ──────────────────────────────────────
// Deliberately separate from /resolve — see resolveDispute()'s comment and
// schema_dispute_restore_migration.sql. Marking a dispute 'won' records the
// outcome; this endpoint is the actual money movement that credits the
// creator's withdrawable balance back for amount_at_risk and reverts the
// transaction from 'disputed' to 'success'. Only callable on disputes
// already marked 'won' and not already restored — db.restoreDisputeWin()
// enforces both atomically, so a double-click or retried request can never
// double-credit a creator.
router.post('/disputes/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await db.getDispute(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Dispute not found.' });
    }
    if (existing.status !== 'won') {
      return res.status(400).json({
        success: false,
        message: `Dispute must be marked 'won' before it can be restored (currently '${existing.status}').`,
      });
    }
    if (existing.restored) {
      return res.status(409).json({
        success: false,
        message: 'This dispute has already been restored.',
        dispute: existing,
      });
    }

    const restoredBy = resolveAdminActor(req);
    const result = await db.restoreDisputeWin(id, restoredBy);

    if (!result.restored) {
      // Lost the idempotency race to a concurrent request, or the dispute's
      // state changed between the checks above and the atomic claim.
      return res.status(409).json({
        success: false,
        message: 'This dispute was already restored (possibly by a concurrent request).',
      });
    }

    await recordAdminAction({
      action: 'dispute_restore',
      req,
      outcome: 'success',
      detail: {
        disputeId: id,
        transactionId: existing.transactionId,
        creator: existing.creator,
        amountRestored: existing.amountAtRisk,
        newBalance: result.newBalance,
      },
    });

    notifications.notify(existing.creator, {
      type: 'dispute.restored',
      title: 'Dispute funds restored',
      body: `${existing.amountAtRisk} ${(existing.currency || '').toUpperCase()} from your won dispute (transaction ${existing.transactionId}) has been credited back to your balance.`,
      data: { disputeId: id, transactionId: existing.transactionId, amount: existing.amountAtRisk, currency: existing.currency },
    });

    res.status(200).json({
      success: true,
      dispute: result.dispute,
      amountRestored: existing.amountAtRisk,
      newBalance: result.newBalance,
    });
  } catch (err) {
    console.error('[admin/disputes/restore] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to restore dispute.' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// MESSAGE ABUSE REPORTS
// ═════════════════════════════════════════════════════════════════════════════
//
// See message_reports in schema_messaging_v2_migration.sql. Either side of
// a creator/fan conversation can flag a thread (or one message in it) for
// review — routes/messages.js's /report endpoints. This queue is the same
// shape as the dispute queue above on purpose: list open items, resolve one
// at a time with a note, nothing here mutates the conversation itself
// (blocking is still a separate, deliberate action the reporter already
// had available before ever filing a report).

// ── GET /api/admin/message-reports ────────────────────────────────────────
// ?status=open|resolved|all — defaults to 'open'
// ?limit=N — defaults to 200
router.get('/message-reports', async (req, res) => {
  try {
    const ALLOWED = new Set(['open', 'resolved', 'all']);
    const status = req.query.status || 'open';
    if (!ALLOWED.has(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${[...ALLOWED].join(', ')}.`,
      });
    }
    const limit = parseInt(req.query.limit, 10) || 200;
    const reports = await db.listMessageReports({ status, limit });

    res.status(200).json({ success: true, count: reports.length, reports });
  } catch (err) {
    console.error('[admin/message-reports] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch message reports.' });
  }
});

// ── POST /api/admin/message-reports/:id/resolve ───────────────────────────
// Body: { note? } — marks the report resolved. Doesn't touch the
// conversation (block/unblock is a separate action on routes/messages.js,
// taken by the creator/fan themselves, not implied by an admin closing a
// report) — same "resolving the record isn't the same as taking the money
// action" split as /disputes/:id/resolve vs /disputes/:id/restore above.
router.post('/message-reports/:id/resolve', async (req, res) => {
  try {
    const { id } = req.params;
    const { note } = req.body || {};

    const existing = await db.getMessageReport(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Report not found.' });
    }
    if (existing.status === 'resolved') {
      return res.status(409).json({
        success: false,
        message: 'This report has already been resolved.',
        report: existing,
      });
    }

    const resolvedBy = resolveAdminActor(req);
    const updated = await db.resolveMessageReport(id, { resolvedBy, note });

    await recordAdminAction({
      action: 'message_report_resolve',
      req,
      outcome: 'success',
      detail: { reportId: id, conversationId: existing.conversationId, note: note || null },
    });

    res.status(200).json({ success: true, report: updated });
  } catch (err) {
    console.error('[admin/message-reports/resolve] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to resolve report.' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// FAN-TIP REFUNDS
// ═════════════════════════════════════════════════════════════════════════════
//
// See schema_refunds_migration.sql. Distinct from the dispute/chargeback
// flow above — a dispute is the fan's bank/provider forcing a clawback;
// this is an admin choosing to refund a tip that was never disputed
// (wrong amount, fraud suspected, creator-requested, etc). Actual provider
// dispatch and ledger updates live in services/refunds.js — this route
// only validates the request and reports the outcome.

// ── GET /api/admin/refunds ──────────────────────────────────────────────────
// ?status=pending|succeeded|failed|all — defaults to 'pending'.
router.get('/refunds', async (req, res) => {
  try {
    const { status } = req.query;
    const limit = parseInt(req.query.limit, 10) || 200;
    const refunds = await db.listRefunds({ status, limit });
    res.status(200).json({ success: true, count: refunds.length, refunds });
  } catch (err) {
    console.error('[admin/refunds] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load refunds.' });
  }
});

// ── POST /api/admin/transactions/:id/refund ─────────────────────────────────
// Body: { reason? }
// :id is transactions.transaction_id (tx_xxx), NOT a refund row ID.
router.post('/transactions/:id/refund', async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};

    const tx = await db.getTransaction(id);
    if (!tx) {
      return res.status(404).json({ success: false, message: 'Transaction not found.' });
    }
    if (tx.type !== 'tip') {
      return res.status(400).json({ success: false, message: 'Only tip transactions can be refunded.' });
    }
    if (tx.status !== 'success') {
      return res.status(400).json({
        success: false,
        message: `Only a 'success' tip can be refunded (currently '${tx.status}'). ` +
          (tx.status === 'disputed'
            ? 'This transaction is under dispute — use /disputes, not a refund.'
            : ''),
      });
    }

    const initiatedBy = resolveAdminActor(req);
    const result = await issueRefund({ transaction: tx, reason, initiatedBy });

    if (result.outcome === 'unsupported') {
      return res.status(400).json({ success: false, message: result.message });
    }
    if (result.outcome === 'already_active') {
      return res.status(409).json({
        success: false,
        message: 'This transaction already has a pending or completed refund.',
      });
    }
    if (result.outcome === 'failed') {
      await recordAdminAction({
        action: 'refund_failed',
        req,
        outcome: 'failure',
        detail: { transactionId: id, reason: reason || null, error: result.message },
      });
      return res.status(502).json({
        success: false,
        message: `Refund attempt failed: ${result.message}`,
      });
    }

    await recordAdminAction({
      action: 'refund_issued',
      req,
      outcome: 'success',
      detail: {
        transactionId: id,
        creator: tx.creator,
        amount: tx.totalCharged,
        creatorDebit: result.refund?.creatorDebit,
        reason: reason || null,
      },
    });

    res.status(200).json({
      success: true,
      refund: result.refund,
      newBalance: result.newBalance,
    });
  } catch (err) {
    console.error('[admin/transactions/refund] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to process refund.' });
  }
});

// ── GET /api/admin/referrals ──────────────────────────────────────────────────
// ?status=pending|rewarded (omit for all), ?limit=200
// Read-only visibility into services/referrals.js's reward-granting sweep —
// which runs unattended every 30 minutes, so this is the only way to
// confirm it's actually crediting people without querying Postgres by hand.
router.get('/referrals', async (req, res) => {
  try {
    const { status } = req.query;
    const ALLOWED = new Set(['pending', 'rewarded', 'all']);
    if (status && !ALLOWED.has(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${[...ALLOWED].join(', ')}.`,
      });
    }
    const limit = parseInt(req.query.limit, 10) || 200;
    const [referrals, stats] = await Promise.all([
      db.adminListReferrals({ status: status === 'all' ? undefined : status, limit }),
      db.getReferralStats(),
    ]);

    res.status(200).json({ success: true, count: referrals.length, stats, referrals });
  } catch (err) {
    console.error('[admin/referrals] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load referrals.' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// KYC / IDENTITY VERIFICATION REVIEW
// ═════════════════════════════════════════════════════════════════════════════
//
// See schema_kyc_migration.sql and POST /api/payouts/kyc/submit. A creator's
// first payout is blocked (routes/payouts.js) until kyc_status = 'verified'.

// ── GET /api/admin/kyc/pending ────────────────────────────────────────────────
router.get('/kyc/pending', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 200;
    const pending = await db.listPendingKyc({ limit });
    res.status(200).json({ success: true, count: pending.length, pending });
  } catch (err) {
    console.error('[admin/kyc/pending] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch pending KYC submissions.' });
  }
});

// ── GET /api/admin/kyc/:username/widget-images ─────────────────────────────────
//
// Lets an admin actually SEE the ID photo/selfie for a creator who went
// through the Dojah eKYC widget (kycCheckMethod === 'dojah_widget'),
// instead of only seeing dojahWidgetSummary()'s pass/fail pills
// (public/admin.html) — important for exactly the case King raised:
// reviewing something Dojah itself didn't cleanly resolve.
//
// Deliberately NOT served from stored data — schema_dojah_widget_kyc_
// migration.sql has no column for these URLs on purpose, because Dojah's
// own docs warn every image link expires ~1 hour after being issued
// (https://docs.dojah.io/docs/technical-reference/subscribe-to-service).
// This re-fetches a fresh set from Dojah on every call via the same
// GET /api/v1/kyc/verification lookup the creator-side status poll uses
// (services/providers/dojah.js getWidgetVerificationDetails()) — so it
// works correctly no matter how long a submission has been sitting
// pending, not just within the first hour after the creator submitted.
router.get('/kyc/:username/widget-images', async (req, res) => {
  try {
    const { username } = req.params;
    const creator = await db.getCreator(username);
    if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

    if (creator.kycCheckMethod !== 'dojah_widget' || !creator.kycWidgetReferenceId) {
      return res.status(400).json({
        success: false,
        message: `@${username} didn't go through the eKYC widget — there's no ID/selfie image to fetch here.`,
      });
    }

    const check = await dojah.getWidgetVerificationDetails({ referenceId: creator.kycWidgetReferenceId });
    if (check.outcome) {
      // A classified HTTP error (see classifyHttpError in dojah.js) or
      // 'not_configured' — not a real result, so don't pretend we have
      // images to show.
      return res.status(502).json({
        success: false,
        message: `Could not fetch images from Dojah right now (${check.outcome}). Try again shortly.`,
      });
    }

    return res.status(200).json({
      success: true,
      idImageUrl:     check.idImageUrl,
      idBackImageUrl: check.idBackImageUrl,
      selfieImageUrl: check.selfieImageUrl,
      documentType:    check.documentType,
      documentCountry: check.documentCountry,
      officialFullName: check.officialFullName,
      verificationStatus: check.verificationStatus,
      // These links expire ~1hr after Dojah issues them — the frontend
      // shouldn't cache/reuse this response past that.
      expiresNote: 'These image links expire in about an hour — refresh this view if they stop loading.',
    });
  } catch (err) {
    console.error(`[admin/kyc/widget-images] Error for @${req.params.username}:`, err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch widget images.' });
  }
});

// ── POST /api/admin/kyc/:username/review ──────────────────────────────────────
// Body: { approve: boolean, note? }
router.post('/kyc/:username/review', async (req, res) => {
  try {
    const { username } = req.params;
    const { approve, note } = req.body || {};
    if (typeof approve !== 'boolean') {
      return res.status(400).json({ success: false, message: '`approve` must be true or false.' });
    }

    const reviewer = resolveAdminActor(req);
    const updated = await db.reviewKyc(username, { approve, reviewer, note });

    if (!updated) {
      return res.status(404).json({
        success: false,
        message: `No pending KYC submission found for @${username}.`,
      });
    }

    await recordAdminAction({
      action: 'kyc_review',
      req,
      outcome: 'success',
      detail: { username, approve, note: note || null },
    });

    // Best-effort — a failed notification must never mask that the review
    // itself already succeeded (same convention as auditLog.js/dead-letter
    // alerts elsewhere in this codebase).
    try {
      await sendKycDecisionEmail({
        creatorEmail:    updated.email,
        creatorUsername: updated.username,
        approved:        approve,
        reviewerNote:    note,
      });
    } catch (err) {
      console.error(`[admin/kyc/review] Failed to send decision email to @${username}:`, err.message);
    }

    notifications.notify(username, {
      type: 'kyc.decision',
      title: approve ? 'KYC verification approved' : 'KYC verification rejected',
      body: approve
        ? 'Your identity verification was approved — payouts are now unlocked.'
        : `Your identity verification was rejected.${note ? ` Note: ${note}` : ''}`,
      data: { approved: approve },
    });

    res.status(200).json({
      success: true,
      message: approve ? `@${username} is now KYC-verified.` : `@${username}'s KYC submission was rejected.`,
      kycStatus: updated.kycStatus,
    });
  } catch (err) {
    console.error('[admin/kyc/review] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to review KYC submission.' });
  }
});

// ── POST /api/admin/kyc/:username/recheck-dojah ────────────────────────────
// Re-runs the automated Dojah government-ID lookup (services/providers/
// dojah.js) for a creator whose KYC is still 'pending' — useful when the
// first attempt hit a transient error (Dojah's upstream government database
// being temporarily unavailable, or a wallet/credentials problem on our
// side) rather than a conclusive answer. Does nothing to creators whose KYC
// isn't pending, and never auto-approves/rejects on a name-mismatch outcome
// — same decision rules as the automatic check that runs at submission time
// (routes/payouts.js POST /kyc/submit).
router.post('/kyc/:username/recheck-dojah', async (req, res) => {
  try {
    const { username } = req.params;
    const creator = await db.getCreator(username);
    if (!creator) {
      return res.status(404).json({ success: false, message: `Creator @${username} not found.` });
    }
    if (creator.kycStatus !== 'pending') {
      return res.status(400).json({
        success: false,
        message: `@${username}'s KYC status is '${creator.kycStatus}', not 'pending' — nothing to recheck.`,
      });
    }
    if (!dojah.isConfigured()) {
      return res.status(503).json({ success: false, message: 'Dojah is not configured (DOJAH_APP_ID / DOJAH_SECRET_KEY).' });
    }
    if (!dojah.isSupported(creator.kycCountry, creator.kycIdType)) {
      // Two different reasons this recheck can't run, worth telling apart:
      // a creator whose last automated check was document analysis (see
      // schema_dojah_document_analysis_migration.sql) already got a Dojah
      // check — it just can't be re-run here, because the submitted photo
      // is deliberately never stored, only the extracted result is. That's
      // different from a creator who never got any automated check at all.
      if (creator.kycCheckMethod === 'dojah_document') {
        return res.status(400).json({
          success: false,
          message: `@${username}'s country has no Dojah government-ID lookup coverage. Their last automated check was a document-analysis scan (outcome: ${creator.kycDojahOutcome || 'unknown'}${creator.kycDojahDocumentName ? `, detected as "${creator.kycDojahDocumentName}"` : ''}) — the submitted photo isn't stored, so it can't be re-run from here. Ask the creator to resubmit an ID photo via KYC submit to get a fresh check, or review manually.`,
        });
      }
      return res.status(400).json({
        success: false,
        message: `Dojah has no documented lookup coverage for country=${creator.kycCountry} idType=${creator.kycIdType}, and this creator hasn't submitted an ID photo for document analysis either. This creator needs manual review, or can resubmit with a photo to get an automated document check.`,
      });
    }

    const check = await dojah.lookupId({
      country:           creator.kycCountry,
      idType:            creator.kycIdType,
      idNumber:          creator.kycIdNumber,
      submittedFullName: creator.kycFullName,
    });

    await db.recordDojahCheck(username, {
      outcome:      check.outcome,
      errorMessage: check.errorMessage,
      officialName: check.officialFullName,
      rawResponse:  check.raw,
    });

    let updated = creator;
    let decision = 'still pending — needs manual review';

    if (check.outcome === 'valid' && check.nameMatch) {
      updated = await db.reviewKyc(username, {
        approve: true, reviewer: 'dojah:auto',
        note: `Auto-verified via Dojah government-ID lookup recheck.`,
      });
      decision = 'auto-verified';
    } else if (check.outcome === 'not_found' || check.outcome === 'invalid_format') {
      updated = await db.reviewKyc(username, {
        approve: false, reviewer: 'dojah:auto',
        note: `Auto-rejected via Dojah government-ID lookup recheck (${check.outcome}).`,
      });
      decision = 'auto-rejected';
    }

    await recordAdminAction({
      action: 'kyc_recheck_dojah', req, outcome: 'success',
      detail: { username, outcome: check.outcome, decision },
    });

    res.status(200).json({
      success: true,
      decision,
      kycStatus: updated.kycStatus,
      dojah: {
        outcome: check.outcome,
        officialFullName: check.officialFullName,
        nameMatch: check.nameMatch,
      },
    });
  } catch (err) {
    console.error('[admin/kyc/recheck-dojah] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to recheck Dojah KYC.' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN CRYPTO TREASURY ROUTES
// ═════════════════════════════════════════════════════════════════════════════
//
// These routes manage BayaCash's own 12% platform share of crypto tips.
// This money lives ONLY in platform_crypto_treasury — it has zero
// relationship to any creator's balance. Creator crypto balances are in
// creators.crypto_balances and are managed by routes/payouts.js.
//
// POST /crypto/withdraw is gated to superadmin only (requireSuperadmin,
// middleware/adminAuth.js) — it's platform funds leaving the building, same
// tier of action as admin account management above.

const nowpaymentsProvider = require('../services/providers/nowpayments');

// ── GET /api/admin/crypto/treasury ────────────────────────────────────────────
// Returns BayaCash's current platform crypto earnings per coin.
// Shows: current available balance + all-time total earned per coin.

router.get('/crypto/treasury', async (req, res) => {
  try {
    const rows = await db.getPlatformTreasury();

    // Build a clear per-coin breakdown
    const coins = rows.map(r => ({
      coin:        r.coin,
      balance:     r.balance,      // available to withdraw
      totalEarned: r.total_earned, // cumulative all-time (audit only)
      updatedAt:   r.updated_at,
    }));

    return res.status(200).json({
      success: true,
      note: 'This is BayaCash platform earnings (12% of each crypto tip). ' +
            'Creator balances are NOT shown here — they are in /api/admin/creators.',
      coins,
      coinCount: coins.length,
    });
  } catch (err) {
    console.error('[admin/crypto/treasury] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch treasury.' });
  }
});

// ── POST /api/admin/crypto/withdraw ──────────────────────────────────────────
// Withdraw BayaCash platform crypto earnings to the admin's own wallet.
//
// Body: { coin, amount?, walletAddress }
//   coin          — coin slug (e.g. 'btc', 'usdttrc20')
//   amount        — crypto amount to withdraw (defaults to full balance)
//   walletAddress — BayaCash's own wallet address for this coin
//                   Can also be set via NOWPAYMENTS_ADMIN_WALLET_<COIN> env var
//
// This ONLY debits platform_crypto_treasury. No creator balance is touched.

router.post('/crypto/withdraw', requireSuperadmin, async (req, res) => {
  const { coin, amount, walletAddress } = req.body;

  if (!coin) return res.status(400).json({ success: false, message: 'coin is required.' });

  const normalizedCoin = coin.trim().toLowerCase();

  // Resolve wallet address: request body takes priority, then env var fallback
  const envKey    = `NOWPAYMENTS_ADMIN_WALLET_${normalizedCoin.toUpperCase()}`;
  const destWallet = (walletAddress || process.env[envKey] || '').trim();

  if (!destWallet) {
    return res.status(400).json({
      success: false,
      message: `walletAddress is required, or set ${envKey} in .env as a default.`,
    });
  }

  // Get current treasury balance for this coin
  const treasury = await db.getPlatformTreasury();
  const row = treasury.find(r => r.coin === normalizedCoin);

  if (!row) {
    return res.status(404).json({
      success: false,
      message: `No treasury balance found for coin: ${normalizedCoin}. ` +
               'No crypto tips in this coin have been received yet.',
    });
  }

  const Decimal = require('decimal.js');
  const available = new Decimal(row.balance || '0');
  if (available.lte(0)) {
    return res.status(400).json({
      success: false,
      message: `Platform treasury ${normalizedCoin.toUpperCase()} balance is zero.`,
    });
  }

  const requested = amount != null ? new Decimal(amount) : available;
  if (requested.lte(0)) {
    return res.status(400).json({ success: false, message: 'Amount must be greater than zero.' });
  }
  if (requested.gt(available)) {
    return res.status(400).json({
      success: false,
      message: `Insufficient treasury balance. ` +
               `Available: ${available.toFixed(8)} ${normalizedCoin.toUpperCase()}, ` +
               `requested: ${requested.toFixed(8)}.`,
    });
  }

  // Debit treasury BEFORE calling NOWPayments
  let newBalance;
  try {
    newBalance = await db.debitPlatformTreasury(normalizedCoin, requested.toFixed(8));
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const { v4: uuidv4 } = require('uuid');
  const adminPayoutId = `admin_wd_${uuidv4()}`;

  try {
    const result = await nowpaymentsProvider.adminDisburse(
      adminPayoutId,
      requested.toFixed(8),
      normalizedCoin,
      destWallet
    );

    console.log(
      `[admin/crypto/withdraw] ${adminPayoutId} → ${result.status} ` +
      `${requested.toFixed(8)} ${normalizedCoin.toUpperCase()} → ${destWallet}`
    );

    await recordAdminAction({
      action: 'crypto_withdraw',
      req,
      outcome: 'success',
      detail: {
        adminPayoutId,
        coin: normalizedCoin,
        amount: requested.toFixed(8),
        destination: destWallet,
        providerStatus: result.status,
      },
    });

    return res.status(200).json({
      success:            true,
      adminPayoutId,
      status:             result.status,
      coin:               normalizedCoin,
      amountSent:         requested.toFixed(8),
      destination:        destWallet,
      newTreasuryBalance: newBalance,
      message: `${requested.toFixed(8)} ${normalizedCoin.toUpperCase()} sent from platform treasury to ${destWallet}.`,
    });

  } catch (err) {
    // NOWPayments call failed after we already debited the treasury —
    // restore the balance using refundPlatformTreasury (adds the amount back).
    // debitPlatformTreasury cannot be used here because passing a negative
    // amount would attempt to subtract a negative (i.e. add), which is
    // semantically wrong and would fail the balance-check guard inside it.
    console.error(`[admin/crypto/withdraw] Payout failed — restoring treasury balance:`, err.message);
    try {
      await db.refundPlatformTreasury(normalizedCoin, requested.toFixed(8));
      console.log(`[admin/crypto/withdraw] Treasury balance restored for ${normalizedCoin} (+${requested.toFixed(8)})`);
    } catch (refundErr) {
      // Log loudly — this is the extremely rare case where both the payout
      // AND the refund fail. Requires manual reconciliation in the DB.
      console.error(
        `[admin/crypto/withdraw] CRITICAL — treasury refund also failed for ${normalizedCoin} ` +
        `${requested.toFixed(8)}. Manual DB reconciliation required:`,
        refundErr.message
      );
    }

    await recordAdminAction({
      action: 'crypto_withdraw',
      req,
      outcome: 'failure',
      detail: {
        adminPayoutId,
        coin: normalizedCoin,
        amount: requested.toFixed(8),
        destination: destWallet,
        error: err.message,
      },
    });

    return res.status(502).json({
      success: false,
      message: `Treasury withdrawal failed: ${err.message}. Treasury balance has been restored automatically.`,
    });
  }
});

// ── GET /api/admin/crypto/creator-balances ─────────────────────────────────
// Shows all creator crypto balances across all coins — for admin oversight.
// Each creator's balance is shown individually — never summed together.

router.get('/crypto/creator-balances', async (req, res) => {
  try {
    const creators = await db.getAllCreators();

    const report = creators
      .filter(c => c.cryptoBalances && Object.keys(c.cryptoBalances).length > 0)
      .map(c => ({
        username:        c.username,
        country:         c.country,
        cryptoBalances:  c.cryptoBalances,   // per-coin balances
        cryptoAddresses: c.cryptoAddresses,  // per-coin withdrawal addresses
      }));

    return res.status(200).json({
      success:       true,
      creatorCount:  report.length,
      note:          'Each creator balance is completely separate. These are NOT mixed together anywhere.',
      creators:      report,
    });
  } catch (err) {
    console.error('[admin/crypto/creator-balances] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch creator crypto balances.' });
  }
});

// ── GET /api/admin/crypto/payouts/pending ─────────────────────────────────────
// Creator crypto withdrawals sent to NOWPayments and sitting in 'pending'
// while waiting on the 2FA code NOWPayments emails to the account (2FA is
// enabled by default on payouts — see services/providers/nowpayments.js
// disburse()). NOWPayments auto-rejects an unverified payout within ~1 hour,
// at which point the payout webhook (routes/webhooks.js) refunds the
// creator automatically — but nothing completes on its own before then.
// Check this list, then confirm each one via POST /crypto/payouts/verify
// with the code from the account's email/authenticator app.

router.get('/crypto/payouts/pending', async (req, res) => {
  try {
    const pending = await db.listPendingCryptoPayouts();
    res.status(200).json({
      success: true,
      count:   pending.length,
      payouts: pending.map(tx => ({
        transactionId: tx.transactionId,
        creator:       tx.creator,
        coin:          tx.cryptoCoin,
        amount:        tx.withdrawAmount,
        providerRef:   tx.providerRef, // the NOWPayments payout id to pass to /verify
        createdAt:     tx.timestamp,
      })),
    });
  } catch (err) {
    console.error('[admin/crypto/payouts/pending] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch pending crypto payouts.' });
  }
});

// ── POST /api/admin/crypto/payouts/verify ─────────────────────────────────────
// Confirms a pending crypto withdrawal with the 2FA code NOWPayments emailed
// to the account. Body: { transactionId, code }.
//
// This is deliberately manual — there's no way to read that email
// automatically, so this is the human-in-the-loop step that lets an
// otherwise fully automated payout actually complete while 2FA stays on.
// (The alternative is disabling 2FA on the NOWPayments account entirely —
// see .env.example.)

router.post('/crypto/payouts/verify', async (req, res) => {
  const { transactionId, code } = req.body;

  if (!transactionId || !code) {
    return res.status(400).json({ success: false, message: 'transactionId and code are required.' });
  }

  const tx = await db.getTransaction(transactionId);
  if (!tx || tx.type !== 'withdrawal' || !tx.cryptoCoin) {
    return res.status(404).json({ success: false, message: 'No matching crypto withdrawal transaction found.' });
  }
  if (!tx.providerRef) {
    return res.status(400).json({ success: false, message: 'This transaction has no NOWPayments payout reference yet — nothing to verify.' });
  }
  if (tx.status !== 'pending') {
    return res.status(409).json({
      success: false,
      message: `Transaction is already '${tx.status}' — nothing to verify. ` +
                'It was likely already confirmed or refunded (see the payout webhook log).',
    });
  }

  try {
    const result = await nowpaymentsProvider.verifyPayout(tx.providerRef, String(code).trim());

    // Best-effort ledger update here too — the payout webhook
    // (routes/webhooks.js POST /nowpayments/payout) is still the source of
    // truth and will settle this to the same state independently; this just
    // avoids the transaction sitting visibly 'pending' until that arrives.
    if (result.status === 'success') {
      await db.updateTransaction(tx.transactionId, { status: 'success' }).catch(() => {});
    } else if (result.status === 'failed') {
      await db.refundCreatorCrypto(tx.creator, tx.cryptoCoin, tx.withdrawAmount).catch(() => {});
      await db.updateTransaction(tx.transactionId, { status: 'failed' }).catch(() => {});
    }

    await recordAdminAction({
      action: 'crypto_payout_verify',
      req,
      outcome: result.status === 'failed' ? 'failure' : 'success',
      detail: { transactionId, creator: tx.creator, coin: tx.cryptoCoin, amount: tx.withdrawAmount, resultStatus: result.status },
    });

    return res.status(200).json({
      success: true,
      transactionId,
      status: result.status,
      message: result.status === 'success'
        ? 'Payout confirmed — crypto sent.'
        : result.status === 'failed'
          ? `Verification failed — creator's ${tx.cryptoCoin.toUpperCase()} balance was refunded.`
          : 'Code accepted — payout still processing.',
    });
  } catch (err) {
    console.error(`[admin/crypto/payouts/verify] ${transactionId} verify failed:`, err.message);
    await recordAdminAction({
      action: 'crypto_payout_verify',
      req,
      outcome: 'failure',
      detail: { transactionId, error: err.message },
    });
    return res.status(502).json({
      success: false,
      message: `NOWPayments rejected the verification: ${err.message}`,
    });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// BULK ADMIN ACTIONS
// ═════════════════════════════════════════════════════════════════════════════
//
// KYC review, dispute resolution, and refunds above are all one-at-a-time.
// As volume grows that stops scaling for an ops team working through a
// queue. Each bulk endpoint below loops the SAME single-item logic used by
// its one-at-a-time counterpart above (reusing resolveDispute/reviewKyc/
// issueRefund directly, not a parallel code path), continues past
// individual failures rather than aborting the whole batch, and reports a
// per-item outcome array so a partial failure is visible rather than
// silently swallowed. Capped at 100 items per call — large enough for a
// real ops sweep, small enough to bound one request's runtime.

const BULK_ACTION_LIMIT = 100;

// ── POST /api/admin/kyc/bulk-review ─────────────────────────────────────────
// Body: { usernames: string[], approve: boolean, note? }
router.post('/kyc/bulk-review', async (req, res) => {
  const { usernames, approve, note } = req.body || {};
  if (!Array.isArray(usernames) || usernames.length === 0) {
    return res.status(400).json({ success: false, message: 'usernames must be a non-empty array.' });
  }
  if (usernames.length > BULK_ACTION_LIMIT) {
    return res.status(400).json({ success: false, message: `A single bulk request can process at most ${BULK_ACTION_LIMIT} usernames.` });
  }
  if (typeof approve !== 'boolean') {
    return res.status(400).json({ success: false, message: '`approve` must be true or false.' });
  }

  const reviewer = resolveAdminActor(req);
  const results = [];
  for (const username of usernames) {
    try {
      const updated = await db.reviewKyc(username, { approve, reviewer, note });
      if (!updated) {
        results.push({ username, success: false, message: 'No pending KYC submission found.' });
        continue;
      }
      sendKycDecisionEmail({
        creatorEmail: updated.email, creatorUsername: updated.username, approved: approve, reviewerNote: note,
      }).catch(err => console.error(`[admin/kyc/bulk-review] Failed to send decision email to @${username}:`, err.message));
      notifications.notify(username, {
        type: 'kyc.decision',
        title: approve ? 'KYC verification approved' : 'KYC verification rejected',
        body: approve
          ? 'Your identity verification was approved — payouts are now unlocked.'
          : `Your identity verification was rejected.${note ? ` Note: ${note}` : ''}`,
        data: { approved: approve },
      });
      results.push({ username, success: true, kycStatus: updated.kycStatus });
    } catch (err) {
      console.error(`[admin/kyc/bulk-review] Error reviewing @${username}:`, err.message);
      results.push({ username, success: false, message: err.message });
    }
  }

  await recordAdminAction({
    action: 'kyc_bulk_review', req, outcome: 'success',
    detail: { approve, note: note || null, count: usernames.length, succeeded: results.filter(r => r.success).length },
  });

  return res.status(200).json({ success: true, results });
});

// ── POST /api/admin/disputes/bulk-resolve ───────────────────────────────────
// Body: { ids: string[], status, note? }  — same status values as the
// single-item /disputes/:id/resolve above. Does not restore any balance —
// exactly like the single-item route, 'won' still requires the separate
// deliberate POST /api/admin/disputes/:id/restore per dispute.
router.post('/disputes/bulk-resolve', async (req, res) => {
  const { ids, status, note } = req.body || {};
  const ALLOWED = new Set(['needs_response', 'under_review', 'won', 'lost']);
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ success: false, message: 'ids must be a non-empty array.' });
  }
  if (ids.length > BULK_ACTION_LIMIT) {
    return res.status(400).json({ success: false, message: `A single bulk request can process at most ${BULK_ACTION_LIMIT} disputes.` });
  }
  if (!ALLOWED.has(status)) {
    return res.status(400).json({ success: false, message: `status must be one of: ${[...ALLOWED].join(', ')}.` });
  }

  const reviewer = resolveAdminActor(req);
  const results = [];
  for (const id of ids) {
    try {
      const existing = await db.getDispute(id);
      if (!existing) {
        results.push({ id, success: false, message: 'Dispute not found.' });
        continue;
      }
      const updated = await db.resolveDispute(id, { status, reviewer, note });
      results.push({ id, success: true, status: updated.status });

      const { title, body } = disputeResolutionNotification(status, existing.transactionId, note);
      notifications.notify(existing.creator, {
        type: 'dispute.resolved',
        title,
        body,
        data: { disputeId: id, transactionId: existing.transactionId, status },
      });
    } catch (err) {
      console.error(`[admin/disputes/bulk-resolve] Error resolving dispute ${id}:`, err.message);
      results.push({ id, success: false, message: err.message });
    }
  }

  await recordAdminAction({
    action: 'dispute_bulk_resolve', req, outcome: 'success',
    detail: { status, note: note || null, count: ids.length, succeeded: results.filter(r => r.success).length },
  });

  return res.status(200).json({ success: true, results });
});

// ── POST /api/admin/refunds/bulk ────────────────────────────────────────────
// Body: { transactionIds: string[], reason? }
router.post('/refunds/bulk', async (req, res) => {
  const { transactionIds, reason } = req.body || {};
  if (!Array.isArray(transactionIds) || transactionIds.length === 0) {
    return res.status(400).json({ success: false, message: 'transactionIds must be a non-empty array.' });
  }
  if (transactionIds.length > BULK_ACTION_LIMIT) {
    return res.status(400).json({ success: false, message: `A single bulk request can process at most ${BULK_ACTION_LIMIT} transactions.` });
  }

  const initiatedBy = resolveAdminActor(req);
  const results = [];
  for (const id of transactionIds) {
    try {
      const tx = await db.getTransaction(id);
      if (!tx) {
        results.push({ transactionId: id, success: false, message: 'Transaction not found.' });
        continue;
      }
      if (tx.type !== 'tip' || tx.status !== 'success') {
        results.push({
          transactionId: id, success: false,
          message: tx.type !== 'tip' ? 'Only tip transactions can be refunded.' : `Only a 'success' tip can be refunded (currently '${tx.status}').`,
        });
        continue;
      }

      const result = await issueRefund({ transaction: tx, reason, initiatedBy });
      if (result.outcome !== 'succeeded') {
        results.push({
          transactionId: id, success: false,
          message: result.message || (result.outcome === 'already_active' ? 'This transaction already has a pending or completed refund.' : `Refund ${result.outcome}.`),
        });
        continue;
      }
      results.push({ transactionId: id, success: true, refund: result.refund });
    } catch (err) {
      console.error(`[admin/refunds/bulk] Error refunding ${id}:`, err.message);
      results.push({ transactionId: id, success: false, message: err.message });
    }
  }

  await recordAdminAction({
    action: 'refund_bulk_issue', req, outcome: 'success',
    detail: { reason: reason || null, count: transactionIds.length, succeeded: results.filter(r => r.success).length },
  });

  return res.status(200).json({ success: true, results });
});

// ═════════════════════════════════════════════════════════════════════════════
// API KEY RATE-LIMIT TIERS
// ═════════════════════════════════════════════════════════════════════════════
//
// See schema_api_key_tiers_migration.sql and middleware/apiKeyRateLimit.js.
// A creator cannot self-upgrade their own key's tier (that would defeat the
// point) — only an admin can, as a deliberate operational/business
// decision once a real usage pattern is known.

const { TIER_LIMITS } = require('../middleware/apiKeyRateLimit');

// ── GET /api/admin/api-keys ─────────────────────────────────────────────────
// ?status=active|revoked|all — defaults to 'active'. ?limit=N — defaults to 200.
// Admin-wide listing across every creator's keys, so an admin can find a
// key's id (needed by POST /api-keys/:id/tier below) without a database
// console. Never returns key_hash or key_prefix's secret-adjacent value —
// rowToApiKey() already omits key_hash; key_prefix itself is not secret
// (see schema_api_keys_migration.sql) and is shown so an admin can confirm
// they've got the right key when a creator quotes it for support.
router.get('/api-keys', async (req, res) => {
  try {
    const ALLOWED = new Set(['active', 'revoked', 'all']);
    const status = req.query.status || 'active';
    if (!ALLOWED.has(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${[...ALLOWED].join(', ')}.`,
      });
    }
    const limit = parseInt(req.query.limit, 10) || 200;
    const keys = await db.listAllApiKeys({ status, limit });
    res.status(200).json({ success: true, count: keys.length, apiKeys: keys });
  } catch (err) {
    console.error('[admin/api-keys] Error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch API keys.' });
  }
});

// ── POST /api/admin/api-keys/:id/tier ───────────────────────────────────────
// Body: { tier: 'free' | 'standard' | 'pro' }
router.post('/api-keys/:id/tier', async (req, res) => {
  const { tier } = req.body || {};
  if (!Object.keys(TIER_LIMITS).includes(tier)) {
    return res.status(400).json({ success: false, message: `tier must be one of: ${Object.keys(TIER_LIMITS).join(', ')}.` });
  }

  const existing = await db.getApiKeyById(req.params.id);
  if (!existing) {
    return res.status(404).json({ success: false, message: 'API key not found.' });
  }

  const updated = await db.setApiKeyTier(req.params.id, tier);
  if (!updated) {
    return res.status(409).json({ success: false, message: 'This API key has been revoked and cannot be re-tiered.' });
  }

  await recordAdminAction({
    action: 'api_key_tier_change', req, outcome: 'success',
    detail: { apiKeyId: req.params.id, username: existing.username, tier },
  });

  return res.status(200).json({ success: true, apiKey: { id: updated.id, tier: updated.tier, maxRequestsPerMinute: TIER_LIMITS[tier] } });
});

// ── POST /api/admin/api-keys/:id/revoke ─────────────────────────────────────
// Admin-initiated revoke (e.g. reported leaked key, abusive usage) — separate
// from the creator's own self-serve revoke on routes/apiKeys.js, which is
// scoped to their own keys only. Idempotent-safe: revoking an already-revoked
// key 409s rather than silently no-op'ing, so an admin isn't left assuming an
// action succeeded when the key was already dead.
router.post('/api-keys/:id/revoke', async (req, res) => {
  const existing = await db.getApiKeyById(req.params.id);
  if (!existing) {
    return res.status(404).json({ success: false, message: 'API key not found.' });
  }
  if (existing.revoked_at) {
    return res.status(409).json({ success: false, message: 'This API key is already revoked.' });
  }

  const updated = await db.adminRevokeApiKey(req.params.id);
  if (!updated) {
    return res.status(409).json({ success: false, message: 'This API key is already revoked.' });
  }

  await recordAdminAction({
    action: 'api_key_revoke', req, outcome: 'success',
    detail: { apiKeyId: req.params.id, username: existing.username },
  });

  return res.status(200).json({ success: true, apiKey: { id: updated.id, revokedAt: updated.revokedAt } });
});

module.exports = router;
