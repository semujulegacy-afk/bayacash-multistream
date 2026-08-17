// middleware/auth.js
//
// JWT verification middleware.
// Attach to any route that requires a logged-in creator:
//
//   const verifyToken = require('../middleware/auth');
//   router.post('/withdraw', verifyToken, async (req, res) => { ... });
//
// The verified payload (username, email) is available as req.user in the handler.
// Token is expected in the Authorization header as: Bearer <token>

const jwt = require('jsonwebtoken');

function verifyToken(req, res, next) {
  const authHeader = req.headers['authorization'];

  // Extract token from 'Bearer <token>' pattern
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Access denied: no token provided. Include Authorization: Bearer <token> header.',
    });
  }

  if (!process.env.JWT_SECRET) {
    console.error('[auth middleware] JWT_SECRET not set — cannot verify tokens');
    return res.status(500).json({
      success: false,
      message: 'Auth not configured — contact support.',
    });
  }

  try {
    const verified = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    // Rejects a structurally-valid token (right secret, right algorithm)
    // that isn't actually a creator token — e.g. a fan or admin token
    // reused here by mistake, since all three share JWT_SECRET. Mirrors
    // middleware/adminAuth.js's `role === 'admin'` check and
    // middleware/fanAuth.js's `role === 'fan'` check.
    if (verified.role !== 'creator') {
      return res.status(403).json({ success: false, message: 'Access denied: not a creator session.' });
    }
    req.user = verified; // { username, email, role, iat, exp }
    next();
  } catch (err) {
    // jwt.verify throws TokenExpiredError or JsonWebTokenError
    const expired = err.name === 'TokenExpiredError';
    return res.status(403).json({
      success: false,
      message: expired
        ? 'Access denied: token has expired. Please log in again.'
        : 'Access denied: invalid token.',
    });
  }
}

module.exports = verifyToken;
