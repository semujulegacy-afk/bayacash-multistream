// src/config.js
//
// All configuration for the relay server lives here, loaded once at boot.
// Every required variable is checked in `assertValid()`, called from
// server.js before anything else starts — same "fail loud at boot, not
// at 2am on first use" convention as the main backend's REQUIRED_ENV.

const REQUIRED_VARS = [
  'BACKEND_BASE_URL',
  'RELAY_SERVER_SECRET',
  'INGEST_KEY_SECRET',
];

const config = {
  // ── This service's own HTTP port (auth webhook + hooks + observability) ──
  port: parseInt(process.env.PORT || '8081', 10),

  // ── The main BayaCash backend (from Step 1) ──────────────────────────────
  backendBaseUrl: (process.env.BACKEND_BASE_URL || '').replace(/\/+$/, ''),
  relayServerSecret: process.env.RELAY_SERVER_SECRET || '',
  backendTimeoutMs: parseInt(process.env.BACKEND_TIMEOUT_MS || '5000', 10),

  // ── Ingest key scheme ─────────────────────────────────────────────────────
  // The Step 1 backend has no per-creator "ingest secret" field — it was
  // never in scope for backend groundwork, which only deals with *outbound*
  // destinations. Without something, anyone could publish to
  // rtmp://relay.bayacash.com/live/{any_username} and hijack a creator's
  // fan-out targets. Rather than adding a new backend table/column (out of
  // scope for a "never touch step 1 once it's closed" build), the relay
  // derives a per-creator ingest key itself: HMAC-SHA256(username) keyed by
  // INGEST_KEY_SECRET. It's deterministic, requires no new backend storage
  // or migration, and can be shown to the creator in-app (Step 3/6) by
  // computing the same HMAC client-side-adjacent (a small backend endpoint
  // or the relay's own /ingest-url helper — see scripts/generate-ingest-url.js).
  // Rotate INGEST_KEY_SECRET the same way RELAY_SERVER_SECRET gets rotated;
  // rotating it invalidates every creator's existing ingest URL, so treat
  // it as a break-glass action, not a routine one.
  ingestKeySecret: process.env.INGEST_KEY_SECRET || '',

  // ── Re-poll strategy (see routes/relay.js status endpoint) ───────────────
  // Decision: poll once on connect (via the MediaMTX auth webhook) AND
  // periodically while live, rather than only once. A creator's card can
  // decline or they can hit cancel mid-stream; poll-once-on-connect alone
  // would let a lapsed subscription keep fanning out for the rest of the
  // broadcast. Poll-per-viewer-second would hammer the backend for no
  // reason since tier state changes are rare and not time-critical to the
  // second. REPOLL_INTERVAL_SECONDS is the compromise.
  repollIntervalSeconds: parseInt(process.env.REPOLL_INTERVAL_SECONDS || '60', 10),

  // ── Fan-out process supervision ──────────────────────────────────────────
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  // Where ffmpeg reads the just-ingested stream back from MediaMTX to push
  // onward. Loopback by default — the auth-bridge and MediaMTX are expected
  // to run on the same box (see docker-compose.yml / DEPLOY.md).
  mediamtxRtmpBaseUrl: (process.env.MEDIAMTX_RTMP_BASE_URL || 'rtmp://127.0.0.1:1935').replace(/\/+$/, ''),
  // Backoff for a crashing per-destination ffmpeg process. Exponential,
  // capped, per-destination — see fanoutManager.js.
  restartBaseDelayMs: parseInt(process.env.RESTART_BASE_DELAY_MS || '2000', 10),
  restartMaxDelayMs: parseInt(process.env.RESTART_MAX_DELAY_MS || '60000', 10),
  restartMaxAttempts: parseInt(process.env.RESTART_MAX_ATTEMPTS || '8', 10),

  // ── Status cache ──────────────────────────────────────────────────────────
  // The MediaMTX auth webhook and the runOnReady hook fire within
  // milliseconds of each other for the same publish; no need to hit the
  // backend twice for that. Short TTL only — this is not a substitute for
  // the periodic re-poll above.
  statusCacheTtlMs: parseInt(process.env.STATUS_CACHE_TTL_MS || '5000', 10),

  nodeEnv: process.env.NODE_ENV || 'development',
};

function assertValid() {
  const missing = REQUIRED_VARS.filter(key => {
    const camel = key
      .toLowerCase()
      .split('_')
      .map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1)))
      .join('');
    return !config[camel];
  });
  if (missing.length) {
    // eslint-disable-next-line no-console
    console.error(`[config] Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  if (!/^https?:\/\//.test(config.backendBaseUrl)) {
    // eslint-disable-next-line no-console
    console.error('[config] BACKEND_BASE_URL must start with http:// or https://');
    process.exit(1);
  }
}

module.exports = { config, assertValid };
