// services/twoFactor.js
//
// Creator TOTP 2FA — see schema_creator_2fa_migration.sql. Standard RFC
// 6238 TOTP (same algorithm Google Authenticator/Authy use), via otplib.
//
// FLOW:
//   1. POST /api/auth/2fa/setup   — generates a secret, stores it as
//      PENDING (totp_enabled stays false), returns a QR code the creator
//      scans into their authenticator app.
//   2. POST /api/auth/2fa/verify  — creator submits the 6-digit code their
//      app is showing. Only once that checks out does totp_enabled flip to
//      true — this is what stops a half-finished setup (secret generated,
//      creator never actually scanned/confirmed it) from ever being able
//      to lock someone out at login.
//   3. Login (routes/auth.js POST /login) — once enabled, a valid TOTP
//      code (or a one-time backup code) is required in addition to the
//      password.
//
// Backup codes: 10 single-use codes shown once at enable time, bcrypt-
// hashed for storage exactly like passwords/PINs elsewhere in this app.

const { authenticator } = require('otplib');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const QRCode = require('qrcode');

const ISSUER = 'BayaCash';
const BACKUP_CODE_COUNT = 10;

function generateSecret() {
  return authenticator.generateSecret();
}

async function buildQrCodeDataUrl(username, secret) {
  const otpauthUrl = authenticator.keyuri(username, ISSUER, secret);
  return QRCode.toDataURL(otpauthUrl);
}

function verifyToken(secret, token) {
  try {
    return authenticator.check(String(token), secret);
  } catch {
    return false;
  }
}

function generateBackupCodes() {
  const codes = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    // 8 hex chars, grouped for readability (e.g. "a1b2-c3d4").
    const raw = crypto.randomBytes(4).toString('hex');
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4)}`);
  }
  return codes;
}

async function hashBackupCodes(codes) {
  return Promise.all(codes.map(code => bcrypt.hash(code, 10)));
}

// Checks a submitted backup code against every stored hash. Returns the
// matched index (so the caller can remove exactly that one via
// db.consumeBackupCodeAt), or -1 if none matched.
async function findMatchingBackupCodeIndex(submittedCode, hashedCodes) {
  for (let i = 0; i < hashedCodes.length; i++) {
    if (await bcrypt.compare(submittedCode, hashedCodes[i])) return i;
  }
  return -1;
}

module.exports = {
  generateSecret,
  buildQrCodeDataUrl,
  verifyToken,
  generateBackupCodes,
  hashBackupCodes,
  findMatchingBackupCodeIndex,
};
