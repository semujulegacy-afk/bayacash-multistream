// middleware/fanAuth.js
//
// Fan JWT verification. Deliberately its own module rather than reusing
// middleware/auth.js (creator) — see the header note in routes/fans.js for
// why. Fan tokens carry an explicit `role: 'fan'` claim, checked here the
// same way middleware/adminAuth.js checks `role: 'admin'`. Without that
// check, a creator token and a fan token would be structurally
// indistinguishable to anything that only verifies the signature (they
// share JWT_SECRET), and a route that forgot to look at which fields it
// expected could end up trusting the wrong kind of token.
//
// Two exports:
//   fanAuth          — required. 401 if no/invalid token. Sets req.fan.
//   optionalFanAuth   — never blocks. Sets req.fan when a valid fan token is
//                        present, otherwise leaves it undefined and calls
//                        next() regardless. Used by routes/checkout.js so a
//                        logged-in fan gets fan_id attached automatically,
//                        while a guest (no token, or malformed one) still
//                        tips exactly as before — this must never turn a
//                        working guest checkout into a failed one.

const jwt = require('jsonwebtoken');

function extractToken(req) {
  const authHeader = req.headers['authorization'];
  return authHeader && authHeader.split(' ')[1];
}

/**
 * Verifies a fan token if present. Returns the payload on success, or null
 * on any failure (missing header, expired, wrong role, bad signature) —
 * callers decide what "null" means for their route (401 vs. just "guest").
 */
function verifyFanToken(req) {
  const token = extractToken(req);
  if (!token || !process.env.JWT_SECRET) return null;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (payload.role !== 'fan' || !payload.sub) return null;
    return payload; // { sub: fanId, email, role: 'fan', iat, exp }
  } catch (err) {
    return null;
  }
}

function fanAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Access denied: no token provided. Include Authorization: Bearer <token> header.',
    });
  }
  if (!process.env.JWT_SECRET) {
    console.error('[fanAuth] JWT_SECRET not set — cannot verify tokens');
    return res.status(500).json({ success: false, message: 'Auth not configured — contact support.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    const expired = err.name === 'TokenExpiredError';
    return res.status(403).json({
      success: false,
      message: expired
        ? 'Access denied: token has expired. Please log in again.'
        : 'Access denied: invalid token.',
    });
  }

  if (payload.role !== 'fan' || !payload.sub) {
    // Structurally valid JWT (right secret) but not a fan token — e.g. a
    // creator or admin token reused here by mistake. Reject rather than
    // silently treating some other actor's identity as a fan's.
    return res.status(403).json({ success: false, message: 'Access denied: not a fan session.' });
  }

  req.fan = { id: payload.sub, email: payload.email };
  next();
}

function optionalFanAuth(req, res, next) {
  const payload = verifyFanToken(req);
  if (payload) {
    req.fan = { id: payload.sub, email: payload.email };
  }
  next();
}

module.exports = fanAuth;
module.exports.optionalFanAuth = optionalFanAuth;
