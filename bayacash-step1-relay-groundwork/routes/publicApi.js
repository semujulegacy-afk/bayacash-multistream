// routes/publicApi.js
//
// Read-only public API, authenticated with a creator's own API key
// (middleware/apiKeyAuth.js, X-API-Key header) instead of a login JWT —
// meant for a creator's own scripts/spreadsheets/dashboards. Mounted at
// /api/v1. Deliberately read-only for now (ALLOWED_SCOPES in
// routes/apiKeys.js is just ['read']) — no money-moving endpoint accepts
// an API key; withdrawals/config changes still require the full login
// JWT + PIN flow in routes/payouts.js.
//
// Every route here scopes strictly to req.apiKeyCreator.username (set by
// apiKeyAuth from the key itself) — never a caller-supplied username or
// query param. A key can only ever read its own creator's data; see
// tests/publicApiRoutes.test.js for the tests asserting exactly that.
//
// Response shapes deliberately mirror the equivalent dashboard-facing
// routes rather than returning raw DB rows: /goals matches
// routes/goals.js's GET /:username/history, /subscriptions matches
// routes/subscriptions.js's GET /:username (same curated subscriber
// fields, same MRR calculation), /disputes matches routes/team.js's GET
// /disputes. Keeping these in sync means a field added to one doesn't
// silently diverge from what this API promises external integrators.

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const apiKeyAuth = require('../middleware/apiKeyAuth');
const apiKeyRateLimit = require('../middleware/apiKeyRateLimit');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// GET /api/v1/me — the authenticated key's own account summary.
// apiKeyRateLimit MUST come after apiKeyAuth — it reads req.apiKeyCreator
// (id + tier), which apiKeyAuth sets. See middleware/apiKeyRateLimit.js.
router.get('/me', apiKeyAuth, apiKeyRateLimit, asyncHandler(async (req, res) => {
  return res.status(200).json({
    success: true,
    username: req.apiKeyCreator.username,
    balance:  req.apiKeyCreator.balance,
    currency: req.apiKeyCreator.currency,
  });
}));

// GET /api/v1/transactions — recent transactions, most recent first.
// Query: ?limit=<1-100, default 20>
router.get('/transactions', apiKeyAuth, apiKeyRateLimit, asyncHandler(async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const all = await db.listTransactionsForCreator(req.apiKeyCreator.username);
  const transactions = all
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, limit)
    .map(t => ({
      transactionId: t.transactionId, type: t.type, status: t.status,
      amount: t.creatorReceives || t.withdrawAmount, currency: t.currency, createdAt: t.createdAt,
    }));
  return res.status(200).json({ success: true, transactions });
}));

// GET /api/v1/goals — tip goal history (past and, if one exists, the
// current active goal), most recent first. Same db call and same
// unfiltered shape as routes/goals.js's GET /:username/history — that
// route is JWT-gated on the matching username; this one is API-key-gated
// on the key's own username instead, but returns identical fields.
router.get('/goals', apiKeyAuth, apiKeyRateLimit, asyncHandler(async (req, res) => {
  const goals = await db.listGoalsForCreator(req.apiKeyCreator.username);
  return res.status(200).json({ success: true, goals });
}));

// GET /api/v1/subscriptions — active + past-due recurring subscribers,
// most recent first, plus the same monthly-recurring-revenue figure
// routes/subscriptions.js's dashboard endpoint computes. Curated field
// list matches that route exactly — provider-internal identifiers
// (Stripe customer/subscription/checkout-session IDs) are left out, since
// they're implementation detail rather than something a creator's own
// script needs.
router.get('/subscriptions', apiKeyAuth, apiKeyRateLimit, asyncHandler(async (req, res) => {
  const subs = await db.listActiveSubscriptionsForCreator(req.apiKeyCreator.username);
  const mrr = subs
    .filter(s => s.status === 'active')
    .reduce((sum, s) => sum + Number(s.creatorReceives), 0);

  return res.status(200).json({
    success: true,
    count: subs.length,
    monthlyRecurringRevenue: mrr.toFixed(2),
    subscribers: subs.map(s => ({
      subscriptionId: s.subscriptionId,
      fanEmail: s.fanEmail,
      fanName: s.fanName,
      status: s.status,
      currency: s.currency,
      creatorReceives: s.creatorReceives,
      currentPeriodEnd: s.currentPeriodEnd,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
      createdAt: s.createdAt,
    })),
  });
}));

// GET /api/v1/disputes — dispute/chargeback history, most recent first.
// Same db call and same unfiltered shape as routes/team.js's GET
// /disputes (viewer-permission team members already see this exact
// shape, so an API key — which only the creator themselves can create,
// via routes/apiKeys.js's own JWT gate — gets no more than a team member
// already could).
// Optional ?status filter (e.g. needs_response/under_review/won/lost),
// same values routes/admin.js's dispute queue accepts.
router.get('/disputes', apiKeyAuth, apiKeyRateLimit, asyncHandler(async (req, res) => {
  const all = await db.listDisputesForCreator(req.apiKeyCreator.username);
  const disputes = req.query.status
    ? all.filter(d => d.status === req.query.status)
    : all;
  return res.status(200).json({ success: true, disputes });
}));

module.exports = router;
