// services/teamMembers.js
//
// Team / agency sub-accounts — see schema_team_members_migration.sql for the
// full design rationale. This module holds the pure logic: role → permission
// mapping, invite-token generation/hashing, password hashing. Wiring lives in
// middleware/teamAuth.js (JWT verification + permission gate) and
// routes/team.js (invite/accept/login/manage endpoints).
//
// SECURITY BOUNDARY — read this before adding a new permission:
// Team members NEVER get any permission that can move money, change a
// payout destination, rotate a webhook secret or API key, or touch the
// owner's own login credentials. Those stay exclusively behind the owner's
// own creator JWT (middleware/auth.js) and, for payout destination changes,
// the OTP flow in routes/payouts.js. Nothing in ROLE_PERMISSIONS below
// should ever cross that line — if a future role needs to "approve
// payouts" or similar, that's a product decision requiring its own
// deliberate review, not an addition here.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const INVITE_TOKEN_BYTES = 32;
const INVITE_EXPIRY_HOURS = 72;

// role → set of permissions. 'manager' is a strict superset of 'viewer' on
// purpose — keeps the mental model simple ("manager can do everything a
// viewer can, plus...") rather than two independent permission sets that
// could drift apart.
const ROLE_PERMISSIONS = {
  viewer: ['view_analytics', 'view_transactions', 'view_disputes'],
  manager: ['view_analytics', 'view_transactions', 'view_disputes', 'respond_disputes'],
};

function permissionsForRole(role) {
  return ROLE_PERMISSIONS[role] || [];
}

function hasPermission(role, permission) {
  return permissionsForRole(role).includes(permission);
}

function generateInviteToken() {
  // Returned to the caller once (in the invite link) and never stored in
  // the clear — only its bcrypt hash is persisted, same convention as
  // payout OTP codes and password-reset codes elsewhere in this codebase.
  return crypto.randomBytes(INVITE_TOKEN_BYTES).toString('hex');
}

async function hashInviteToken(token) {
  return bcrypt.hash(token, 10);
}

async function verifyInviteToken(token, hash) {
  if (!token || !hash) return false;
  return bcrypt.compare(token, hash);
}

function inviteExpiryDate() {
  return new Date(Date.now() + INVITE_EXPIRY_HOURS * 60 * 60 * 1000);
}

async function hashPassword(password) {
  return bcrypt.hash(password, 12); // same cost factor as creator/admin passwords (routes/auth.js)
}

async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

module.exports = {
  ROLE_PERMISSIONS,
  permissionsForRole,
  hasPermission,
  generateInviteToken,
  hashInviteToken,
  verifyInviteToken,
  inviteExpiryDate,
  hashPassword,
  verifyPassword,
};
