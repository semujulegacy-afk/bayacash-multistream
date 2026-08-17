// services/requestLogger.js
//
// Per-request access logging + a correlation ID.
//
// WHY THIS EXISTS
// ─────────────────────────────────────────────────────────────────────────
// Before this file, an ordinary request — successful or a handled 4xx —
// left zero trace anywhere. Only thrown exceptions reached console.error
// (server.js's global error handler) or Sentry (services/errorMonitor.js).
// That's fine for "the app crashed," but useless for "a creator says their
// payout call returned an error five minutes ago, what actually happened."
// There was no way to answer that from Railway's logs at all.
//
// This adds one structured JSON line per request to stdout (which is what
// Railway/most platforms already capture and search — no new log
// destination to configure) plus a request ID that:
//   - is generated per-request (or reused from an inbound X-Request-Id, so
//     a request already tagged upstream — e.g. by a load balancer — keeps
//     its ID instead of getting a second one)
//   - is echoed back as a response header, so a fan/creator/admin can hand
//     support a single ID that's greppable straight to the matching log line
//   - is attached to the global error handler's console.error and Sentry
//     capture (see server.js), so an exception and its request are the
//     same lookup
//
// Deliberately NOT morgan/pino/winston — this is a small, single-instance
// Express app with one destination (stdout) and one format (structured
// JSON); a logging framework would add a dependency and configuration
// surface for something this file covers in about 40 lines, matching the
// rest of this codebase's preference for a purpose-built implementation
// over a general-purpose library where the scope is this narrow.
//
// Deliberately logs req.path, never req.originalUrl/req.url or the body —
// several routes carry secrets in the query string or body (payout OTPs,
// password-reset codes, card details on checkout) and a leaked access log
// is a real exposure. Path alone (no query, no body) is enough to answer
// "what endpoint, what status, how long" without ever being able to leak
// a credential.

const crypto = require('crypto');

// Hit constantly by uptime monitors and Railway's own deploy healthcheck
// gate — logging every single one would drown out everything else within
// hours. Still fully covered by /api/health's own checks; nothing here
// depends on it.
const SKIP_PATHS = new Set(['/api/health']);

function requestLogger() {
  return function (req, res, next) {
    req.id = req.headers['x-request-id'] || crypto.randomUUID();
    res.setHeader('X-Request-Id', req.id);

    if (SKIP_PATHS.has(req.path)) return next();

    const startedAt = process.hrtime.bigint();

    // 'finish' fires once the response has actually been sent — covers
    // every outcome (2xx, 4xx, 5xx, a response written by the global error
    // handler) the same way, unlike wrapping res.json()/res.send() which
    // would miss any handler that uses one but not the other.
    res.on('finish', () => {
      try {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        console.log(JSON.stringify({
          type: 'request',
          reqId: req.id,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Math.round(durationMs),
          ip: req.ip,
          timestamp: new Date().toISOString(),
        }));
      } catch (err) {
        // A logging failure must never be the reason a request that
        // already succeeded looks like it crashed — same "never throws"
        // contract as auditLog.js/notifications.js.
        console.error('[request-logger] Failed to log request:', err.message);
      }
    });

    next();
  };
}

module.exports = { requestLogger };
