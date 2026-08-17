// routes/tax.js
//
// Creator self-reported tax info + annual earnings statement, plus an
// admin compliance view. See services/taxDocs.js for what this is (and
// deliberately isn't — no real 1099 e-filing).

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const taxDocs = require('../services/taxDocs');
const verifyToken = require('../middleware/auth');
const adminAuth = require('../middleware/adminAuth');
const { sanitizeString } = require('../middleware/validate');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const COUNTRY_RE = /^[A-Za-z]{2}$/;
const FORM_TYPES = ['W9', 'W8BEN', 'W8BENE', 'OTHER'];

// POST /api/tax/info — creator self-reports tax identity.
// Body: { legalName, taxCountry, formType, taxId }
router.post('/info', verifyToken, asyncHandler(async (req, res) => {
  const legalName = sanitizeString(req.body.legalName, 200);
  const taxCountry = (req.body.taxCountry || '').toUpperCase();
  const formType = req.body.formType;
  const taxId = req.body.taxId;

  if (!legalName) return res.status(400).json({ success: false, message: 'legalName is required.' });
  if (!COUNTRY_RE.test(taxCountry)) return res.status(400).json({ success: false, message: 'taxCountry must be a 2-letter ISO code.' });
  if (!FORM_TYPES.includes(formType)) return res.status(400).json({ success: false, message: `formType must be one of: ${FORM_TYPES.join(', ')}.` });
  if (!taxId || String(taxId).length < 4) return res.status(400).json({ success: false, message: 'taxId is required.' });

  const info = await taxDocs.submitTaxInfo(req.user.username, { legalName, taxCountry, formType, taxId });
  return res.status(200).json({ success: true, taxInfo: info });
}));

// GET /api/tax/info — creator views their own submission status.
router.get('/info', verifyToken, asyncHandler(async (req, res) => {
  const info = await db.getTaxInfo(req.user.username);
  return res.status(200).json({ success: true, taxInfo: info });
}));

// GET /api/tax/statement/:year — creator's own annual earnings summary,
// downloadable to hand to their own accountant.
router.get('/statement/:year', verifyToken, asyncHandler(async (req, res) => {
  const year = Number(req.params.year);
  if (!Number.isInteger(year) || year < 2020 || year > new Date().getFullYear() + 1) {
    return res.status(400).json({ success: false, message: 'Invalid year.' });
  }
  const statement = await taxDocs.getAnnualStatement(req.user.username, year);
  return res.status(200).json({ success: true, statement });
}));

// GET /api/tax/admin/flagged/:year — admin compliance view: creators over
// the reporting threshold with no tax info on file.
router.get('/admin/flagged/:year', adminAuth, asyncHandler(async (req, res) => {
  const year = Number(req.params.year);
  if (!Number.isInteger(year) || year < 2020 || year > new Date().getFullYear() + 1) {
    return res.status(400).json({ success: false, message: 'Invalid year.' });
  }
  const flagged = await taxDocs.listFlaggedCreators(year);
  return res.status(200).json({ success: true, year, threshold: taxDocs.US_REPORTING_THRESHOLD, flagged });
}));

module.exports = router;
