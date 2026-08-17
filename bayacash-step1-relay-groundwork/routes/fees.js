// routes/fees.js
//
// Admin endpoint to view and hot-reload the fee schedule.
// Protected by the SAME admin token as /api/admin (X-Admin-Token header,
// ADMIN_SECRET_TOKEN env var) — one admin credential for the whole platform.
//
// GET  /api/fees         — view current fee schedule
// POST /api/fees/reload  — reload feeConfig.json without restarting server

const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const path    = require('path');
const { reloadConfig } = require('../services/feeEngine');

const CONFIG_PATH = path.join(__dirname, '..', 'services', 'feeConfig.json');

// ── Admin auth guard ──────────────────────────────────────────────────────────
// All /api/fees routes require X-Admin-Token header matching ADMIN_SECRET_TOKEN.
router.use((req, res, next) => {
  const adminToken = process.env.ADMIN_SECRET_TOKEN;
  const provided   = req.header('X-Admin-Token');

  if (!adminToken) {
    // If no admin token is configured, block ALL access to this route in production.
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({
        success: false,
        message: 'Fee admin endpoint disabled — ADMIN_SECRET_TOKEN not configured.',
      });
    }
    // In dev, allow without token but warn loudly.
    console.warn('[fees] WARNING: ADMIN_SECRET_TOKEN not set — fees endpoint is unprotected in dev mode');
    return next();
  }

  if (!provided) {
    return res.status(401).json({ success: false, message: 'X-Admin-Token header required.' });
  }

  // Constant-time comparison to prevent timing attacks
  try {
    const match = crypto.timingSafeEqual(
      Buffer.from(adminToken),
      Buffer.from(provided)
    );
    if (!match) throw new Error('mismatch');
  } catch {
    return res.status(403).json({ success: false, message: 'Invalid admin token.' });
  }

  next();
});

// GET /api/fees — return the full fee schedule
router.get('/', (req, res) => {
  try {
    delete require.cache[require.resolve(CONFIG_PATH)];
    const cfg = require(CONFIG_PATH);
    res.status(200).json({ success: true, fees: cfg });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to read fee config.', detail: err.message });
  }
});

// POST /api/fees/reload — hot-reload feeConfig.json
router.post('/reload', (req, res) => {
  try {
    reloadConfig();
    res.status(200).json({ success: true, message: 'Fee config reloaded successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to reload fee config.', detail: err.message });
  }
});

module.exports = router;
