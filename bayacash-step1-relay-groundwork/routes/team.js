// routes/team.js
//
// Team / agency sub-accounts — see schema_team_members_migration.sql and
// services/teamMembers.js for the full design and security boundary.
// Mounted at /api/team. Two audiences share this router:
//
//   1. The OWNER (logged in with their own creator JWT, middleware/auth.js)
//      — invites/lists/re-roles/revokes team members on their own account.
//   2. The TEAM MEMBER (logged in with a separate team-member JWT,
//      middleware/teamAuth.js) — accepts an invite, logs in, and hits the
//      permission-gated read-mostly endpoints scoped to the owner's data.
//
// Nothing here ever accepts a payout destination change, a withdrawal, an
// API key/webhook secret rotation, or a change to the owner's own login —
// those stay exclusively on the owner's full creator session elsewhere in
// the app.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const jwt = require('jsonwebtoken');
const verifyToken = require('../middleware/auth');
const teamAuth = require('../middleware/teamAuth');
const { requirePermission } = teamAuth;
const teamMembers = require('../services/teamMembers');
const { generateCreatorMetrics } = require('../services/creatorAnalytics');
const { sanitizeString } = require('../middleware/validate');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_ROLES = ['viewer', 'manager'];

// ═════════════════════════════════════════════════════════════════════════
// OWNER-SIDE — manage team members on the logged-in creator's own account
// ═════════════════════════════════════════════════════════════════════════

// POST /api/team/invite — body: { email, role }
router.post('/invite', verifyToken, asyncHandler(async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const role = req.body.role;

  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ success: false, message: 'A valid email is required.' });
  }
  if (!ALLOWED_ROLES.includes(role)) {
    return res.status(400).json({ success: false, message: `role must be one of: ${ALLOWED_ROLES.join(', ')}.` });
  }
  if (email === req.user.email) {
    return res.status(400).json({ success: false, message: 'You cannot invite yourself.' });
  }

  // db.createTeamInvite() below is an upsert keyed on (creator_id,
  // lower(email)) — on conflict it unconditionally resets status back to
  // 'invited' and wipes password_hash. That's fine for re-inviting someone
  // who never accepted, or re-inviting a revoked member, but it would
  // silently log out and require a fresh accept-invite from a currently
  // *active* member if their email were invited again by mistake. Block
  // that case explicitly rather than relying on the owner to remember.
  const existing = await db.getTeamMemberByEmail(email, req.user.username);
  if (existing && existing.status === 'active') {
    return res.status(409).json({
      success: false,
      message: `${email} is already an active team member. Use PATCH /api/team/members/${existing.id}/role to change their role, or revoke them first if you want to start over.`,
    });
  }

  const token = teamMembers.generateInviteToken();
  const tokenHash = await teamMembers.hashInviteToken(token);

  const member = await db.createTeamInvite(req.user.username, {
    email, role, inviteTokenHash: tokenHash, inviteExpiresAt: teamMembers.inviteExpiryDate(), invitedBy: req.user.username,
  });

  console.log(`[team] @${req.user.username} invited ${email} as '${role}'.`);

  // A dedicated "team invite" email template doesn't exist yet in
  // services/notifier.js — returning the token+link directly keeps this
  // endpoint fully functional today; wiring an email send is a drop-in
  // follow-up once that template exists (same shape as sendPayoutOtpEmail).
  const acceptUrl = process.env.APP_BASE_URL
    ? `${process.env.APP_BASE_URL}/team.html?team_invite=${token}&creator=${req.user.username}`
    : null;

  return res.status(201).json({
    success: true,
    message: `Invited ${email} as ${role}. Share the invite link/token with them — it expires in 72 hours.`,
    invite: { email: member.email, role: member.role, status: member.status, expiresAt: teamMembers.inviteExpiryDate() },
    inviteToken: token,
    acceptUrl,
  });
}));

// GET /api/team/members — list the owner's own team.
router.get('/members', verifyToken, asyncHandler(async (req, res) => {
  const members = await db.listTeamMembersForCreator(req.user.username);
  return res.status(200).json({
    success: true,
    members: members.map(m => ({ id: m.id, email: m.email, role: m.role, status: m.status, lastLoginAt: m.lastLoginAt, createdAt: m.createdAt })),
  });
}));

// PATCH /api/team/members/:id/role — body: { role }
router.patch('/members/:id/role', verifyToken, asyncHandler(async (req, res) => {
  const { role } = req.body;
  if (!ALLOWED_ROLES.includes(role)) {
    return res.status(400).json({ success: false, message: `role must be one of: ${ALLOWED_ROLES.join(', ')}.` });
  }
  const updated = await db.setTeamMemberRole(req.user.username, req.params.id, role);
  if (!updated) return res.status(404).json({ success: false, message: 'Team member not found.' });
  return res.status(200).json({ success: true, member: { id: updated.id, role: updated.role } });
}));

// POST /api/team/members/:id/revoke
router.post('/members/:id/revoke', verifyToken, asyncHandler(async (req, res) => {
  const revoked = await db.revokeTeamMember(req.user.username, req.params.id);
  if (!revoked) return res.status(404).json({ success: false, message: 'Team member not found or already revoked.' });
  console.log(`[team] @${req.user.username} revoked team member ${revoked.email}.`);
  return res.status(200).json({ success: true, message: `${revoked.email}'s access has been revoked.` });
}));

// ═════════════════════════════════════════════════════════════════════════
// TEAM-MEMBER-SIDE — accept invite, log in
// ═════════════════════════════════════════════════════════════════════════

// POST /api/team/accept-invite — body: { email, creatorUsername, token, password }
router.post('/accept-invite', asyncHandler(async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const { creatorUsername, token, password } = req.body;

  if (!email || !creatorUsername || !token || !password) {
    return res.status(400).json({ success: false, message: 'email, creatorUsername, token, and password are all required.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
  }

  const invite = await db.getTeamMemberByInviteLookup(email, creatorUsername);
  if (!invite) {
    return res.status(404).json({ success: false, message: 'No pending invite found for this email/creator.' });
  }
  if (invite.invite_expires_at && new Date(invite.invite_expires_at) < new Date()) {
    return res.status(410).json({ success: false, message: 'This invite has expired — ask the owner to send a new one.' });
  }

  const tokenValid = await teamMembers.verifyInviteToken(token, invite.invite_token_hash);
  if (!tokenValid) {
    return res.status(401).json({ success: false, message: 'Invalid invite token.' });
  }

  const passwordHash = await teamMembers.hashPassword(password);
  await db.acceptTeamInvite(invite.id, passwordHash);

  console.log(`[team] ${email} accepted a team invite for @${creatorUsername}.`);
  return res.status(200).json({ success: true, message: 'Invite accepted — you can now log in at POST /api/team/login.' });
}));

// POST /api/team/login — body: { email, creatorUsername, password }
router.post('/login', asyncHandler(async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const { creatorUsername, password } = req.body;

  if (!email || !creatorUsername || !password) {
    return res.status(400).json({ success: false, message: 'email, creatorUsername, and password are all required.' });
  }

  const member = await db.getTeamMemberByEmail(email, creatorUsername);
  // Generic failure message either way — never reveal whether the email
  // exists, same convention as routes/auth.js's creator login.
  if (!member || member.status !== 'active' || !member.passwordHash) {
    return res.status(401).json({ success: false, message: 'Invalid credentials.' });
  }

  const passwordOk = await teamMembers.verifyPassword(password, member.passwordHash);
  if (!passwordOk) {
    return res.status(401).json({ success: false, message: 'Invalid credentials.' });
  }

  if (!process.env.JWT_SECRET) {
    console.error('[team] JWT_SECRET not set — cannot issue token');
    return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
  }

  const token = jwt.sign(
    { sub: member.id, role: 'team_member', email: member.email, creatorUsername: member.creatorUsername, memberRole: member.role },
    process.env.JWT_SECRET,
    { expiresIn: '24h' }
  );

  await db.touchTeamMemberLastLogin(member.id);
  console.log(`[team] ${email} logged in as a '${member.role}' for @${creatorUsername}.`);

  return res.status(200).json({ success: true, token, role: member.role, creatorUsername: member.creatorUsername });
}));

// GET /api/team/me — the logged-in team member's own scope.
router.get('/me', teamAuth, asyncHandler(async (req, res) => {
  return res.status(200).json({
    success: true,
    teamMember: {
      creatorUsername: req.teamMember.creatorUsername,
      role: req.teamMember.role,
      permissions: teamMembers.permissionsForRole(req.teamMember.role),
    },
  });
}));

// ═════════════════════════════════════════════════════════════════════════
// TEAM-MEMBER-SIDE — permission-gated, read-mostly access to the owner's data
// ═════════════════════════════════════════════════════════════════════════

// GET /api/team/analytics?days=30 — viewer and above.
router.get('/analytics', teamAuth, requirePermission('view_analytics'), asyncHandler(async (req, res) => {
  const days = req.query.days !== undefined ? Number(req.query.days) : undefined;
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
    return res.status(400).json({ success: false, message: 'days must be a positive number.' });
  }
  const metrics = await generateCreatorMetrics(req.teamMember.creatorUsername, { days });
  return res.status(200).json({ success: true, metrics });
}));

// GET /api/team/transactions?limit=50 — viewer and above.
router.get('/transactions', teamAuth, requirePermission('view_transactions'), asyncHandler(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const all = await db.listTransactionsForCreator(req.teamMember.creatorUsername);
  const transactions = all
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, limit);
  return res.status(200).json({ success: true, transactions });
}));

// GET /api/team/disputes — viewer and above.
router.get('/disputes', teamAuth, requirePermission('view_disputes'), asyncHandler(async (req, res) => {
  const disputes = await db.listDisputesForCreator(req.teamMember.creatorUsername);
  return res.status(200).json({ success: true, disputes });
}));

// POST /api/team/disputes/:id/respond — manager only. Body: { note }
// Deliberately does NOT change dispute status or move money — purely a
// communication channel for the admin to read (see
// schema_dispute_creator_response_migration.sql).
router.post('/disputes/:id/respond', teamAuth, requirePermission('respond_disputes'), asyncHandler(async (req, res) => {
  const note = sanitizeString(req.body.note || '', 2000);
  if (!note) return res.status(400).json({ success: false, message: 'note is required.' });

  const updated = await db.recordDisputeCreatorResponse(req.params.id, req.teamMember.creatorUsername, {
    note, respondedBy: req.teamMember.role === 'manager' ? `team:${req.teamMember.id}` : req.teamMember.creatorUsername,
  });
  if (!updated) return res.status(404).json({ success: false, message: 'Dispute not found for this account.' });

  return res.status(200).json({ success: true, dispute: updated });
}));

module.exports = router;
