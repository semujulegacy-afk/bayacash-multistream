// services/errorMonitor.js
//
// Optional Sentry integration for error monitoring/APM.
//
// Every unexpected error in this app already goes to console (the global
// Express error handler in server.js, the process-level
// unhandledRejection/uncaughtException handlers, and every "best-effort"
// catch block throughout services/ that logs and moves on). Console output
// is fine until it isn't: it scrolls away with log rotation, nobody's
// paged when something new starts happening, and there's no way to answer
// "how often has this specific error fired this week" without grepping
// whatever log retention window the host happens to have left.
//
// This adds a second, durable destination for the same errors — same
// "never a hard requirement" posture as SendGrid in notifier.js: if
// SENTRY_DSN isn't set, every function here is a no-op and every existing
// console log is untouched. Nothing that already worked without this file
// changes if it's never configured.
//
// Deliberately errors-only, not full request tracing (tracesSampleRate: 0)
// — this app already has its own per-request access logging
// (services/requestLogger.js); layering Sentry's APM transaction tracing
// on top would add overhead and noise for a single-instance deployment that
// doesn't need it. If that changes later, tracesSampleRate is the one knob
// to turn.

let Sentry = null;
let initialized = false;

/**
 * Initializes Sentry if SENTRY_DSN is set. Call once, as early as possible
 * in server.js — before other modules ideally, so any error thrown during
 * the rest of boot (a bad env var, a provider client failing to construct)
 * is still captured.
 *
 * Safe to call with no SENTRY_DSN configured (dev, or anyone who hasn't
 * set up Sentry yet) — logs once and every other function here becomes a
 * no-op. Safe to call even if @sentry/node somehow isn't installed — never
 * crashes boot over an optional dependency, same reasoning as notifier.js's
 * lazy SendGrid require.
 */
function init() {
  if (initialized) return;
  initialized = true;

  if (!process.env.SENTRY_DSN) {
    console.log('[error-monitor] SENTRY_DSN not set — error monitoring disabled, console logging only.');
    return;
  }

  try {
    Sentry = require('@sentry/node');
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.NODE_ENV || 'development',
      tracesSampleRate: 0, // errors only — see file header
    });
    console.log('[error-monitor] Sentry initialized.');
  } catch (err) {
    console.error('[error-monitor] Failed to initialize Sentry — continuing without it:', err.message);
    Sentry = null;
  }
}

/**
 * Reports an exception to Sentry, if configured. Never throws — a broken
 * or misconfigured Sentry client must never be the reason the caller's own
 * error handling (respond 500, reverse a balance, alert Slack, etc.)
 * doesn't complete.
 *
 * @param {Error} err
 * @param {object} [context] - extra structured data (transaction id, route, etc.)
 */
function captureException(err, context) {
  if (!Sentry) return;
  try {
    Sentry.captureException(err, context ? { extra: context } : undefined);
  } catch (captureErr) {
    console.error('[error-monitor] Sentry captureException itself failed:', captureErr.message);
  }
}

/**
 * Reports a non-exception message to Sentry (e.g. a condition worth
 * tracking that isn't a thrown Error). Same never-throws contract as
 * captureException().
 *
 * @param {string} message
 * @param {object} [context]
 */
function captureMessage(message, context) {
  if (!Sentry) return;
  try {
    Sentry.captureMessage(message, context ? { extra: context } : undefined);
  } catch (captureErr) {
    console.error('[error-monitor] Sentry captureMessage itself failed:', captureErr.message);
  }
}

/**
 * Flushes any buffered events before the process exits. Call this during
 * a fatal crash path (uncaughtException/unhandledRejection) — without it,
 * the exact error that's about to take the process down is the one most
 * likely to never actually reach Sentry, since process.exit() can fire
 * before Sentry's async network send completes.
 *
 * @param {number} [timeoutMs]
 */
async function flush(timeoutMs = 2000) {
  if (!Sentry) return;
  try {
    await Sentry.close(timeoutMs);
  } catch {
    // Best-effort — shutdown must never hang waiting on this.
  }
}

module.exports = { init, captureException, captureMessage, flush };
