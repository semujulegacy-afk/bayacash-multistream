-- BayaCash — Creator/team dispute response migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Lets a creator (or a team manager acting on their behalf — see
-- schema_team_members_migration.sql) leave a response note on an open
-- dispute for the platform admin to read (POST /api/team/disputes/:id/respond
-- in routes/team.js). Deliberately does NOT change dispute status or move
-- any money — only an admin can do that via POST
-- /api/admin/disputes/:id/resolve. This is purely a communication channel
-- so a creator/manager isn't left guessing whether the admin has seen their
-- side of a chargeback.

ALTER TABLE dispute_queue ADD COLUMN IF NOT EXISTS creator_response TEXT;
ALTER TABLE dispute_queue ADD COLUMN IF NOT EXISTS creator_response_at TIMESTAMPTZ;
ALTER TABLE dispute_queue ADD COLUMN IF NOT EXISTS creator_response_by TEXT; -- team member email or creator username
