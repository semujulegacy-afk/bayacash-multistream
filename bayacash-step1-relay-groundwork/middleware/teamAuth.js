// middleware/teamAuth.js
//
// JWT verification for team/agency sub-accounts (see
// schema_team_members_migration.sql, services/teamMembers.js). Deliberately
// its own module rather than reusing middleware/auth.js — same reasoning as
// middleware/fanAuth.js's header comment: a team-member token must never be
// structurally accepted by a route that expects a real creator token, and
// vice versa. Team tokens carry `role: 'team_member'`.
//
// Sets req.teamMember = { id, creatorId, creatorUsername, role } on
// success. Deliberately does NOT set req.user — routes/team.js's handlers
// use req.teamMember explicitly, so there's no chance of a team member's
// limited token being silently treated as a full creator session by a
// route that only checks for req.user.
//
// Re-checks the member's status in the DB on every request (not just at
// login) — an owner revoking a team member (POST
// /api/team/members/:id/revoke) must take effect immediately, not wait out
// the token's remaining lifetime.

const jwt = require('jsonwebtoken');
const db = require('../services/db');
const { hasPermission } = require('../services/teamMembers');

async function teamAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Access denied: no token provided. Include Authorization: Bearer <token> header.',
    });
  }
  if (!process.env.JWT_SECRET) {
    console.error('[teamAuth] JWT_SECRET not set — cannot verify tokens');
    return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    const expired = err.name === 'TokenExpiredError';
    return res.status(403).json({
      success: false,
      message: expired ? 'Access denied: token has expired. Please log in again.' : 'Access denied: invalid token.',
    });
  }

  if (payload.role !== 'team_member' || !payload.sub) {
    return res.status(403).json({ success: false, message: 'Access denied: not a team member session.' });
  }

  const member = await db.getTeamMemberById(payload.sub);
  if (!member || member.status !== 'active') {
    return res.status(403).json({ success: false, message: 'Access denied: this team member account is no longer active.' });
  }

  req.teamMember = {
    id: member.id,
    creatorId: member.creatorId,
    creatorUsername: member.creatorUsername,
    role: member.role,
  };
  next();
}

// Mount AFTER teamAuth. Usage: router.get('/analytics', teamAuth, requirePermission('view_analytics'), handler)
function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.teamMember || !hasPermission(req.teamMember.role, permission)) {
      return res.status(403).json({
        success: false,
        message: `Access denied: your role ('${req.teamMember?.role}') does not include the '${permission}' permission.`,
      });
    }
    next();
  };
}

module.exports = teamAuth;
module.exports.requirePermission = requirePermission;
