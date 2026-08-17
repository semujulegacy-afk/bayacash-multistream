// src/backendClient.js
//
// Talks to exactly one endpoint on the Step 1 backend:
//   GET /api/relay/status/:username   (middleware/relayAuth.js — X-Relay-Secret)
//
// Returns { username, tier, active, currentPeriodEnd, destinations[] } or
// null if the creator doesn't exist. Throws on network/5xx errors so
// callers can decide reject-vs-fail-open (this module always fails
// *closed* — see the callers in server.js and fanoutManager.js, which
// treat "couldn't reach the backend" as "don't fan out", never as
// "fan out anyway").

const logger = require('./logger');

async function fetchRelayStatus(username, config) {
  const url = `${config.backendBaseUrl}/api/relay/status/${encodeURIComponent(username)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.backendTimeoutMs);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-Relay-Secret': config.relayServerSecret },
      signal: controller.signal,
    });

    if (res.status === 404) return null;

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`backend status ${res.status} for @${username}: ${body.slice(0, 300)}`);
    }

    const data = await res.json();
    if (!data.success) {
      throw new Error(`backend returned success:false for @${username}`);
    }
    return data;
  } catch (err) {
    logger.error('backend_status_fetch_failed', { username, error: err.message });
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { fetchRelayStatus };
