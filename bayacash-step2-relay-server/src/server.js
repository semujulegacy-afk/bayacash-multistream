// src/server.js
//
// The "auth-bridge" — a small HTTP service MediaMTX calls out to. Built on
// Node's built-in http module only (no Express) so this box needs nothing
// beyond `node` and `ffmpeg` installed; see DEPLOY.md.
//
// Three things MediaMTX calls, per mediamtx.yml:
//   POST /hooks/auth      — authHTTPAddress, on every publish attempt
//   GET  /hooks/ready      — runOnReady, once the stream is actually flowing
//   GET  /hooks/notready   — runOnNotReady, when the publisher disconnects
// Plus two for us/ops:
//   GET  /healthz          — liveness probe
//   GET  /status            — who's live, fanning out where, push health
//                             (gated by X-Relay-Secret — not for public exposure)

const http = require('http');
const { URL } = require('url');

const { config, assertValid } = require('./config');
const logger = require('./logger');
const { verifyIngestKey, extractKeyFromQuery } = require('./ingestKey');
const { createStatusCache } = require('./statusCache');
const { createFanoutManager } = require('./fanoutManager');

assertValid();

const statusCache = createStatusCache(config);
const fanoutManager = createFanoutManager({ config, statusCache });

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

// path arrives as e.g. "live/someusername" (no leading slash, per MediaMTX
// docs) — last path segment is the username. Anything not under "live/"
// is rejected outright; the relay has exactly one ingest namespace.
function usernameFromPath(path) {
  if (!path) return null;
  const parts = String(path).split('/').filter(Boolean);
  if (parts.length < 2 || parts[0] !== 'live') return null;
  return parts[parts.length - 1];
}

async function handleAuthHook(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return send(res, 400, { message: 'Invalid JSON body.' });
  }

  const { action, path, query } = body;

  // Only publish attempts are gated by subscription/ingest-key. Reads
  // (HLS/RTMP playback, WebRTC, API/metrics if ever exposed) are allowed
  // through — this relay's read side isn't public-facing in the MVP
  // (nothing points a viewer at it directly; fan-out destinations are the
  // only consumers, pulled by ffmpeg from loopback, not this webhook).
  if (action !== 'publish') {
    return send(res, 200, { ok: true });
  }

  const username = usernameFromPath(path);
  if (!username) {
    logger.warn('auth_reject_bad_path', { path });
    return send(res, 401, { message: 'Publish path must be live/{username}.' });
  }

  const presentedKey = extractKeyFromQuery(query);
  if (!verifyIngestKey(username, presentedKey, config.ingestKeySecret)) {
    logger.warn('auth_reject_bad_ingest_key', { username });
    return send(res, 401, { message: 'Invalid or missing ingest key.' });
  }

  let status;
  try {
    status = await statusCache.getStatus(username);
  } catch (err) {
    // Fail closed: can't confirm the creator is entitled to relay, so
    // reject the publish rather than accept-and-hope. Their client will
    // retry the connection; a transient backend blip shouldn't strand a
    // creator either, so keep BACKEND_TIMEOUT_MS tight and monitor
    // backend_status_fetch_failed in logs/alerts.
    return send(res, 401, { message: 'Could not verify subscription status. Try again shortly.' });
  }

  if (!status) {
    logger.warn('auth_reject_unknown_creator', { username });
    return send(res, 401, { message: 'Unknown creator.' });
  }
  if (!status.active) {
    logger.warn('auth_reject_inactive_tier', { username, tier: status.tier });
    return send(res, 401, { message: 'Multistream subscription is not active.' });
  }

  logger.info('auth_accept_publish', { username, destinationCount: status.destinations.length });
  return send(res, 200, { ok: true });
}

function handleReadyHook(req, res, url) {
  const path = url.searchParams.get('path');
  const username = usernameFromPath(path);
  if (!username) {
    return send(res, 400, { message: 'path query param required, live/{username} form.' });
  }
  // Don't block the hook response on the full reconcile — MediaMTX just
  // needs to know we received it. Fan-out starts asynchronously.
  fanoutManager.startFanout(username).catch(err => {
    logger.error('start_fanout_failed', { username, error: err.message });
  });
  return send(res, 202, { ok: true, username });
}

function handleNotReadyHook(req, res, url) {
  const path = url.searchParams.get('path');
  const username = usernameFromPath(path);
  if (!username) {
    return send(res, 400, { message: 'path query param required, live/{username} form.' });
  }
  fanoutManager.stopFanout(username, 'publisher_disconnected');
  return send(res, 200, { ok: true, username });
}

function handleStatus(req, res) {
  const presented = req.headers['x-relay-secret'];
  if (presented !== config.relayServerSecret) {
    return send(res, 401, { message: 'Unauthorized.' });
  }
  return send(res, 200, { live: fanoutManager.snapshot() });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/healthz') {
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/hooks/auth') {
    return handleAuthHook(req, res);
  }
  if (req.method === 'GET' && url.pathname === '/hooks/ready') {
    return handleReadyHook(req, res, url);
  }
  if (req.method === 'GET' && url.pathname === '/hooks/notready') {
    return handleNotReadyHook(req, res, url);
  }
  if (req.method === 'GET' && url.pathname === '/status') {
    return handleStatus(req, res);
  }
  return send(res, 404, { message: 'Not found.' });
});

server.listen(config.port, () => {
  logger.info('server_started', { port: config.port, backendBaseUrl: config.backendBaseUrl });
});

process.on('SIGTERM', () => {
  logger.info('server_shutting_down', { signal: 'SIGTERM' });
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  logger.info('server_shutting_down', { signal: 'SIGINT' });
  server.close(() => process.exit(0));
});

module.exports = { server, fanoutManager, statusCache };
