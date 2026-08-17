// services/auditLog.js
//
// Records admin actions to admin_audit_log (schema_admin_audit_migration.sql)
// — see that file for why this exists (single shared ADMIN_SECRET_TOKEN,
// no per-admin login, console.log alone isn't a durable or queryable
// trail for something like a manual crypto treasury withdrawal).
//
// CONTRACT: recordAdminAction() never throws and never blocks the caller.
// A logging failure must never be the reason a legitimate admin action
// doesn't go through, or the reason a failed one doesn't get reported back
// to the caller — same "best-effort, never mask the real outcome"
// philosophy as the dead-letter and dispute-clawback alerts elsewhere in
// this codebase. If the DB write itself fails, that failure is surfaced
// loudly via sendOpsAlert (Slack) instead — an audit trail with a silent
// gap in it is worse than no audit trail, because it looks complete.

const db = require('./db');
const { sendOpsAlert } = require('./notifier');

/**
 * @param {object} params
 * @param {string} params.action  - e.g. 'crypto_withdraw', 'holds_release_sweep'
 * @param {import('express').Request} params.req - used for actor/IP extraction
 * @param {'success'|'failure'} params.outcome
 * @param {object} [params.detail] - action-specific context (amount, coin, error, etc.)
 */
async function recordAdminAction({ action, req, outcome, detail }) {
  // req.adminActor is set by middleware/adminAuth.js — a verified identity
  // (per-admin JWT resolved against admin_users, or the fixed literal
  // 'master-token' for the legacy shared-token path). Only fall back to the
  // old self-reported X-Admin-Actor header if adminAuth wasn't in the
  // request path at all (shouldn't happen on any route that reaches here,
  // but keeps this module's own contract independent of that).
  const actor = req?.adminActor?.username
    || (req?.headers?.['x-admin-actor'] || 'unknown').toString().slice(0, 200);
  const ip = req?.ip || null;

  try {
    await db.insertAdminAuditLog({ action, actor, ip, outcome, detail: detail || null });
  } catch (err) {
    console.error(`[audit-log] Failed to record admin action "${action}":`, err.message);
    await sendOpsAlert(
      'Admin audit log write failed',
      `action=${action}, actor=${actor}, ip=${ip}, outcome=${outcome} — the action itself ` +
      `already completed (or failed) independently of this; only the audit trail entry is ` +
      `missing. DB error: ${err.message}`
    );
  }
}

module.exports = { recordAdminAction };
