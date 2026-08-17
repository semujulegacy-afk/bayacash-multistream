// middleware/adminAuth.js
//
// Admin auth — accepts EITHER of two credentials on every /api/admin/*
// route (except POST /api/admin/auth/login itself, which issues the JWT
// in the first place and can't require one to be presented):
//
//   1. A per-admin JWT, issued by POST /api/admin/auth/login and sent as
//      `Authorization: Bearer <token>`. Signed with a { sub: <username>,
//      role: 'admin' } payload — the `role: 'admin'` claim is what stops a
//      creator's own JWT (routes/auth.js, middleware/auth.js) from ever
//      being accepted here even though both are signed with JWT_SECRET.
//
//   2. The legacy shared master token, sent as `X-Admin-Token`, checked
//      with a timing-safe comparison exactly as routes/admin.js always
//      did. Kept working on purpose as a bootstrap/break-glass path: it's
//      what lets you create the very first admin_users row (there's no
//      admin yet to log in as), and it still works if a signing key or an
//      admin's credentials are ever compromised and need to be bypassed
//      while things get sorted out.
//
// Either path sets req.adminActor — a verified identity the rest of the
// app (services/auditLog.js, the dispute-resolve and KYC-review reviewer
// fields in routes/admin.js) can trust, unlike the old self-reported
// X-Admin-Actor header. req.adminActor is always one of:
//   { username: '<admin username>', method: 'jwt', role: 'admin'|'superadmin' }
//   { username: 'master-token',     method: 'master_token', role: 'superadmin' }
// A caller MAY still send X-Admin-Actor for extra free-text context (e.g.
// "on-call, paged from PagerDuty"), but it never overrides who the
// verified identity actually is.
//
// ROLE (see schema_admin_role_and_reset_migration.sql): 'admin' is the
// default, day-to-day role — dashboards, transaction/creator lookups,
// dispute/KYC review. 'superadmin' additionally unlocks admin account
// management (create/deactivate/role-change) and crypto treasury
// withdrawals — see requireSuperadmin below, used by routes/admin.js at
// exactly those call sites. The legacy master token is always treated as
// superadmin: it's the bootstrap/break-glass path and by definition already
// has full access to everything else this middleware gates.

const jwt    = require('jsonwebtoken');
const crypto = require('crypto');
const db     = require('../services/db');

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) {
    // Still run a compare of equal-length buffers so this branch doesn't
    // short-circuit in a way that leaks length via timing.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

async function adminAuth(req, res, next) {
  const masterToken = process.env.ADMIN_SECRET_TOKEN;
  if (!masterToken) {
    console.error('[adminAuth] ADMIN_SECRET_TOKEN not set — all admin routes blocked');
    return res.status(503).json({
      success: false,
      message: 'Admin access not configured. Set ADMIN_SECRET_TOKEN in .env.',
    });
  }

  // ── Path 1: per-admin JWT ─────────────────────────────────────────────────
  const authHeader = req.headers['authorization'];
  const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (bearer) {
    if (!process.env.JWT_SECRET) {
      console.error('[adminAuth] JWT_SECRET not set — cannot verify admin tokens');
      return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
    }
    try {
      const payload = jwt.verify(bearer, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      if (payload.role !== 'admin' || !payload.sub) {
        return res.status(403).json({ success: false, message: 'Access denied: not an admin token.' });
      }
      const admin = await db.getAdminUserByUsername(payload.sub);
      if (!admin || !admin.active) {
        return res.status(403).json({ success: false, message: 'Access denied: admin account not active.' });
      }
      req.adminActor = { username: admin.username, method: 'jwt', role: admin.role || 'admin' };
      return next();
    } catch (err) {
      const expired = err.name === 'TokenExpiredError';
      return res.status(403).json({
        success: false,
        message: expired ? 'Admin session expired. Please log in again.' : 'Access denied: invalid admin token.',
      });
    }
  }

  // ── Path 2: legacy shared master token ────────────────────────────────────
  const token = req.headers['x-admin-token'];
  if (timingSafeStringEqual(masterToken, token)) {
    req.adminActor = { username: 'master-token', method: 'master_token', role: 'superadmin' };
    return next();
  }

  console.warn(`[adminAuth] Unauthorized access attempt from IP: ${req.ip}`);
  return res.status(403).json({
    success: false,
    message: 'Access denied: provide a valid admin session (Authorization: Bearer <token>) or the admin token (X-Admin-Token).',
  });
}

// Mount AFTER adminAuth on any route that moves platform funds or manages
// admin accounts — currently POST/PATCH /api/admin/admins*, and
// POST /api/admin/crypto/withdraw. req.adminActor is always set by the time
// this runs (adminAuth is always first in the chain), so no null-check is
// needed on the happy path — the defensive `?.` below only guards against a
// route wiring mistake (this middleware mounted without adminAuth ahead of it).
function requireSuperadmin(req, res, next) {
  if (req.adminActor?.role !== 'superadmin') {
    return res.status(403).json({
      success: false,
      message: 'Access denied: this action requires the superadmin role.',
    });
  }
  return next();
}

module.exports = adminAuth;
module.exports.requireSuperadmin = requireSuperadmin;
