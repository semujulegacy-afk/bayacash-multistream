// middleware/relayAuth.js
//
// Authenticates the relay server (step 2 of the multistream build order —
// nginx-rtmp/MediaMTX on its own VPS) when it calls back into this API to
// check "is this creator on the paid tier, and what are their fan-out
// targets" (GET /api/relay/status/:username). This is a server-to-server
// call with no creator present, so it can't use middleware/auth.js's
// creator JWT — it uses a single shared secret instead, sent as
// `X-Relay-Secret`, compared with a timing-safe check the same way
// middleware/adminAuth.js compares the legacy master admin token.
//
// This endpoint decrypts and returns real RTMP URLs and stream keys — the
// relay server needs them to actually push a stream — so a leaked
// RELAY_SERVER_SECRET is a serious credential leak, not just an
// availability issue. Rotate it the same way ADMIN_SECRET_TOKEN would be
// rotated if compromised.

const crypto = require('crypto');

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

function relayAuth(req, res, next) {
  const configured = process.env.RELAY_SERVER_SECRET;
  if (!configured) {
    console.error('[relayAuth] RELAY_SERVER_SECRET not set — relay status endpoint blocked');
    return res.status(503).json({
      success: false,
      message: 'Relay server auth not configured. Set RELAY_SERVER_SECRET in .env.',
    });
  }

  const presented = req.header('X-Relay-Secret');
  if (!presented || !timingSafeStringEqual(presented, configured)) {
    return res.status(401).json({ success: false, message: 'Invalid or missing relay credentials.' });
  }

  next();
}

module.exports = relayAuth;
