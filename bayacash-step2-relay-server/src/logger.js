// src/logger.js
//
// Deliberately tiny — one line of JSON per event to stdout, for whatever
// process supervisor (systemd/journald, Docker logs) is capturing it on
// the relay box. See DEPLOY.md's "Logging/observability" section for how
// this maps to the blueprint's requirement to know who's live, where
// they're fanning out to, and per-destination push health.

function log(level, event, fields = {}) {
  const line = {
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  const out = level === 'error' ? console.error : console.log;
  out(JSON.stringify(line));
}

module.exports = {
  info: (event, fields) => log('info', event, fields),
  warn: (event, fields) => log('warn', event, fields),
  error: (event, fields) => log('error', event, fields),
};
