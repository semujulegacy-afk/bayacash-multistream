-- BayaCash — Team / agency sub-accounts migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- WHY THIS EXISTS
-- ═══════════════════════════════════════════════════════════════════════════
-- Every creator account today is a single login (username/password + payout
-- PIN). A larger creator or an agency managing several creators has no way
-- to give a manager or assistant limited access — the only option is
-- sharing the main password and, functionally, the payout PIN too. This
-- table lets a creator (the "owner") invite team members scoped to their
-- own account, each with their own login and a role that caps what they
-- can do. Team members can NEVER change payout destinations, withdraw
-- funds, rotate API keys/webhook secrets, or touch the owner's login
-- credentials — those stay gated behind the owner's own JWT
-- (middleware/auth.js) and OTP flows (routes/payouts.js), full stop. See
-- middleware/teamAuth.js and routes/team.js for the scoped, read-mostly
-- surface team members actually get.
--
-- Two roles for now (see services/teamMembers.js ROLE_PERMISSIONS):
--   viewer  — read-only: analytics, transactions, open disputes.
--   manager — viewer, plus: respond to an open dispute with a note the
--             platform admin can see (does NOT resolve the dispute or move
--             money — see schema_dispute_creator_response_migration.sql).
--
-- Invite flow: owner invites by email (status='invited', an expiring
-- hashed token) → invitee hits the accept-invite link and sets their own
-- password (status='active') → logs in independently at POST
-- /api/team/login. An owner can revoke a member at any time
-- (status='revoked'), which is checked on every team-authenticated request,
-- not just at login — a live JWT for a just-revoked member must stop
-- working immediately, not merely at its next 24h expiry.

CREATE TABLE IF NOT EXISTS team_members (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id         UUID REFERENCES creators(id) NOT NULL, -- the owner account being managed
    email              TEXT NOT NULL,
    password_hash      TEXT,                  -- NULL until the invite is accepted
    role               TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'manager')),
    status             TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'revoked')),

    invite_token_hash  TEXT,                  -- bcrypt hash of the one-time accept-invite token
    invite_expires_at  TIMESTAMPTZ,
    invited_by         TEXT,                  -- owner's username, self-reported same convention as admin_audit_log.actor

    last_login_at      TIMESTAMPTZ,
    activated_at       TIMESTAMPTZ,
    revoked_at         TIMESTAMPTZ,

    created_at         TIMESTAMPTZ DEFAULT now(),
    updated_at         TIMESTAMPTZ DEFAULT now()
);

-- One invite/account per email per owner — an owner re-inviting the same
-- address updates the existing row rather than creating a duplicate.
CREATE UNIQUE INDEX IF NOT EXISTS idx_team_members_creator_email
    ON team_members(creator_id, lower(email));

CREATE INDEX IF NOT EXISTS idx_team_members_creator ON team_members(creator_id);
