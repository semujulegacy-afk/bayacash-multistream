// src/fanoutManager.js
//
// Owns every running ffmpeg fan-out process. One creator's live stream can
// have N destinations (YouTube, Twitch, Facebook, Kick, TikTok, custom);
// each destination is its own child process, tracked and restarted
// independently. This is the "per-destination fault isolation" and
// "re-poll strategy" items from the blueprint's Step 2 checklist.
//
// Lifecycle, driven by MediaMTX hooks (see server.js):
//   runOnReady (stream is actually flowing)   -> startFanout(username)
//   runOnNotReady (publisher disconnected)    -> stopFanout(username)
// Plus a periodic re-poll while live, independent of both hooks, to catch
// a subscription lapsing mid-stream (blueprint checklist item).
//
// Deliberately NOT in scope for this MVP: transcoding. Every destination
// gets the same `-c copy` remux of whatever the creator's encoder sent.
// Per-destination bitrate/resolution ladders are a real feature some
// competitors have, but they cost real CPU per stream and aren't in the
// Step 2 checklist — revisit only if a specific destination's ingest
// requirements (e.g. a platform rejecting the creator's encode settings)
// force the issue.

// Imported as a module object (not destructured) so tests can mock
// child_process.spawn with node:test's `mock.method` after require —
// destructuring `spawn` at load time would pin the reference before any
// test gets a chance to replace it.
const child_process = require('child_process');
const logger = require('./logger');

const STDERR_RING_BUFFER_LINES = 40;

function destinationKey(dest) {
  // Identity for "is this the same destination, or did it change under us"
  // — id alone isn't enough because an edit (Step 1's PATCH endpoint)
  // keeps the same id with new rtmpUrl/streamKey, and that has to trigger
  // a restart of just that one push.
  return `${dest.id}:${dest.rtmpUrl}:${dest.streamKey}`;
}

function buildDestinationUrl(dest) {
  const base = String(dest.rtmpUrl).replace(/\/+$/, '');
  return `${base}/${dest.streamKey}`;
}

function createFanoutManager({ config, statusCache }) {
  // username -> {
  //   destinations: Map<id, { key, dest, child, restarts, restartTimer, stderrLines, startedAt }>,
  //   repollTimer,
  // }
  const live = new Map();

  function sourceUrlFor(username) {
    return `${config.mediamtxRtmpBaseUrl}/live/${encodeURIComponent(username)}`;
  }

  function spawnPush(username, dest) {
    const args = [
      '-hide_banner', '-loglevel', 'warning',
      '-i', sourceUrlFor(username),
      '-c', 'copy',
      '-f', 'flv',
      buildDestinationUrl(dest),
    ];
    const child = child_process.spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    return child;
  }

  function entryFor(username) {
    let entry = live.get(username);
    if (!entry) {
      entry = { destinations: new Map(), repollTimer: null };
      live.set(username, entry);
    }
    return entry;
  }

  function startDestination(username, dest) {
    const entry = entryFor(username);
    const key = destinationKey(dest);
    const existing = entry.destinations.get(dest.id);
    if (existing && existing.key === key) return; // unchanged, nothing to do
    if (existing) stopDestination(username, dest.id, 'destination_updated');

    const record = {
      key,
      dest,
      child: null,
      restarts: 0,
      restartTimer: null,
      stderrLines: [],
      startedAt: Date.now(),
      stopped: false,
    };
    entry.destinations.set(dest.id, record);
    launch(username, dest.id);
  }

  function launch(username, destId) {
    const entry = live.get(username);
    const record = entry && entry.destinations.get(destId);
    if (!record || record.stopped) return;

    const child = spawnPush(username, record.dest);
    record.child = child;
    logger.info('fanout_push_started', {
      username, destinationId: destId, platform: record.dest.platform, attempt: record.restarts + 1,
    });

    child.stderr.on('data', chunk => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean);
      record.stderrLines.push(...lines);
      if (record.stderrLines.length > STDERR_RING_BUFFER_LINES) {
        record.stderrLines.splice(0, record.stderrLines.length - STDERR_RING_BUFFER_LINES);
      }
    });

    child.on('exit', (code, signal) => {
      record.child = null;
      if (record.stopped) return; // intentional stop, e.g. runOnNotReady or destination removed

      logger.warn('fanout_push_exited', {
        username, destinationId: destId, platform: record.dest.platform, code, signal,
        recentStderr: record.stderrLines.slice(-5),
      });

      record.restarts += 1;
      if (record.restarts > config.restartMaxAttempts) {
        logger.error('fanout_push_giving_up', {
          username, destinationId: destId, platform: record.dest.platform,
          attempts: record.restarts,
          note: 'This destination will stay down until the creator restarts the stream or the relay is redeployed. Other destinations are unaffected.',
        });
        return;
      }

      const delay = Math.min(
        config.restartBaseDelayMs * 2 ** (record.restarts - 1),
        config.restartMaxDelayMs,
      );
      record.restartTimer = setTimeout(() => launch(username, destId), delay);
    });

    child.on('error', err => {
      logger.error('fanout_push_spawn_error', { username, destinationId: destId, error: err.message });
    });
  }

  function stopDestination(username, destId, reason) {
    const entry = live.get(username);
    const record = entry && entry.destinations.get(destId);
    if (!record) return;
    record.stopped = true;
    if (record.restartTimer) clearTimeout(record.restartTimer);
    if (record.child) record.child.kill('SIGTERM');
    entry.destinations.delete(destId);
    logger.info('fanout_push_stopped', { username, destinationId: destId, reason });
  }

  async function reconcile(username) {
    let status;
    try {
      status = await statusCache.getStatus(username);
    } catch (err) {
      // Backend unreachable mid-stream: fail closed on the NEXT re-poll
      // decision, but don't tear down an already-healthy fan-out over one
      // transient network blip. Log loudly either way.
      logger.error('reconcile_status_fetch_failed', { username, error: err.message });
      return;
    }

    if (!status || !status.active) {
      logger.info('reconcile_tier_inactive', { username });
      stopFanout(username, 'subscription_inactive');
      return;
    }

    const entry = entryFor(username);
    const seen = new Set();
    for (const dest of status.destinations) {
      seen.add(dest.id);
      startDestination(username, dest);
    }
    for (const existingId of [...entry.destinations.keys()]) {
      if (!seen.has(existingId)) stopDestination(username, existingId, 'destination_removed_or_disabled');
    }
  }

  async function startFanout(username) {
    if (live.has(username) && live.get(username).repollTimer) {
      return; // already live and being supervised
    }
    await reconcile(username);
    // reconcile() calls stopFanout() itself (deleting the live entry) when
    // the creator turns out not to be active — don't resurrect an empty
    // entry just to attach a repoll timer to it in that case. In practice
    // this shouldn't happen (the auth webhook already rejects an inactive
    // creator's publish before runOnReady ever fires), but stay defensive.
    if (!live.has(username)) return;
    const entry = entryFor(username);
    entry.repollTimer = setInterval(() => reconcile(username), config.repollIntervalSeconds * 1000);
    logger.info('fanout_supervision_started', { username, repollIntervalSeconds: config.repollIntervalSeconds });
  }

  function stopFanout(username, reason = 'publisher_disconnected') {
    const entry = live.get(username);
    if (!entry) return;
    if (entry.repollTimer) clearInterval(entry.repollTimer);
    for (const destId of [...entry.destinations.keys()]) {
      stopDestination(username, destId, reason);
    }
    live.delete(username);
    statusCache.invalidate(username);
    logger.info('fanout_supervision_stopped', { username, reason });
  }

  // For the observability endpoint (GET /status).
  function snapshot() {
    const out = {};
    for (const [username, entry] of live.entries()) {
      out[username] = {
        destinations: [...entry.destinations.values()].map(r => ({
          id: r.dest.id,
          platform: r.dest.platform,
          label: r.dest.label,
          running: Boolean(r.child),
          restarts: r.restarts,
          startedAt: new Date(r.startedAt).toISOString(),
          recentStderr: r.stderrLines.slice(-5),
        })),
      };
    }
    return out;
  }

  // `_internal` is exposed for tests only (see tests/fanoutManager.test.js)
  // — `reconcile` is what the periodic re-poll timer calls on its own; it's
  // not meant to be called directly outside of that timer or startFanout's
  // first pass in normal operation.
  return { startFanout, stopFanout, snapshot, _internal: { live, reconcile } };
}

module.exports = { createFanoutManager, destinationKey, buildDestinationUrl };
