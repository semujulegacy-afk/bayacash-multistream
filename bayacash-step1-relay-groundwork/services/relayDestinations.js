// services/relayDestinations.js
//
// Business logic for a creator's multistream fan-out targets — validation,
// encryption at write time, decryption at read time (relay-server status
// check only, never back to the creator-facing API), and masking for what
// the creator-facing API returns after the initial save. See
// schema_relay_destinations_migration.sql for the table shape and
// services/encryption.js for the actual crypto.

const { encrypt, decrypt } = require('./encryption');

const ALLOWED_PLATFORMS = ['youtube', 'twitch', 'facebook', 'kick', 'tiktok', 'custom'];

// Matches rtmp:// or rtmps:// followed by at least a host — deliberately
// loose beyond that (RTMP app/stream-key path segments vary a lot by
// platform) since the real correctness check is "does the relay server's
// push actually connect", which this validation can't know in advance.
const RTMP_URL_RE = /^rtmps?:\/\/[^\s]+$/i;

const MAX_LABEL_LEN = 60;
const MAX_URL_LEN = 512;
const MAX_STREAM_KEY_LEN = 512;

/**
 * Validates and trims creator-supplied destination input. Returns
 * `{ ok: true, sanitized: { platform, label, rtmpUrl, streamKey } }` or
 * `{ ok: false, message }` — callers decide how to respond so this can be
 * reused across create and update without duplicating the checks.
 *
 * @param {object} input
 * @param {boolean} requireAll - true for create (every field required),
 *   false for update (only present fields are validated; at least one
 *   editable field must still be present — checked by the caller)
 */
function validateDestinationInput({ platform, label, rtmpUrl, streamKey, enabled }, requireAll) {
  const sanitized = {};

  if (platform !== undefined) {
    if (!ALLOWED_PLATFORMS.includes(platform)) {
      return { ok: false, message: `platform must be one of: ${ALLOWED_PLATFORMS.join(', ')}.` };
    }
    sanitized.platform = platform;
  } else if (requireAll) {
    return { ok: false, message: 'platform is required.' };
  }

  if (label !== undefined) {
    const trimmed = typeof label === 'string' ? label.trim().slice(0, MAX_LABEL_LEN) : '';
    sanitized.label = trimmed || null;
  }
  // 'custom' destinations need a label to tell them apart in a list — named
  // platforms don't (there's only ever one YouTube destination per creator,
  // enforced by the DB's partial unique index).
  const effectivePlatform = sanitized.platform || platform;
  if (requireAll && effectivePlatform === 'custom' && !sanitized.label) {
    return { ok: false, message: 'label is required for a custom RTMP destination.' };
  }

  if (rtmpUrl !== undefined) {
    const trimmed = typeof rtmpUrl === 'string' ? rtmpUrl.trim() : '';
    if (!trimmed || trimmed.length > MAX_URL_LEN || !RTMP_URL_RE.test(trimmed)) {
      return { ok: false, message: 'rtmpUrl must be a valid rtmp:// or rtmps:// URL.' };
    }
    sanitized.rtmpUrl = trimmed;
  } else if (requireAll) {
    return { ok: false, message: 'rtmpUrl is required.' };
  }

  if (streamKey !== undefined) {
    const trimmed = typeof streamKey === 'string' ? streamKey.trim() : '';
    if (!trimmed || trimmed.length > MAX_STREAM_KEY_LEN) {
      return { ok: false, message: 'streamKey is required and must be a non-empty string.' };
    }
    sanitized.streamKey = trimmed;
  } else if (requireAll) {
    return { ok: false, message: 'streamKey is required.' };
  }

  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') {
      return { ok: false, message: 'enabled must be a boolean.' };
    }
    sanitized.enabled = enabled;
  }

  return { ok: true, sanitized };
}

/** Encrypts the two secret fields for storage. */
function encryptDestinationSecrets({ rtmpUrl, streamKey }) {
  return {
    rtmpUrlEncrypted: encrypt(rtmpUrl),
    streamKeyEncrypted: encrypt(streamKey),
  };
}

/** Decrypts a stored row's secret fields — relay-server status check only. */
function decryptDestinationSecrets(row) {
  return {
    rtmpUrl: decrypt(row.rtmpUrlEncrypted),
    streamKey: decrypt(row.streamKeyEncrypted),
  };
}

/**
 * Reveals only the last 4 characters of the decrypted stream key, same
 * masking convention as creator_webhooks' secretLast4 — enough for a
 * creator to recognize which key is configured without the full secret
 * being retrievable from the creator-facing API after initial save.
 */
function maskStreamKey(row) {
  try {
    const { streamKey } = decryptDestinationSecrets(row);
    return streamKey.length > 4 ? `••••${streamKey.slice(-4)}` : '••••';
  } catch (err) {
    console.error('[relayDestinations] Failed to decrypt stream key for masking:', err.message);
    return '••••';
  }
}

module.exports = {
  ALLOWED_PLATFORMS,
  validateDestinationInput,
  encryptDestinationSecrets,
  decryptDestinationSecrets,
  maskStreamKey,
};
