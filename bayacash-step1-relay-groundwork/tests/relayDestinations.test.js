// tests/relayDestinations.test.js
//
// Tests the pure-logic pieces that don't need a real Postgres connection:
// AES-256-GCM round-trip (services/encryption.js) and destination input
// validation (services/relayDestinations.js). CRUD against the DB itself
// is out of scope for this sandbox, same limitation as
// tests/creatorWebhooks.test.js.

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

before(() => {
  // A fixed 32-byte key so tests are deterministic — never used outside
  // this test process.
  process.env.RELAY_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
});

const { encrypt, decrypt } = require('../services/encryption');
const { validateDestinationInput, maskStreamKey, encryptDestinationSecrets } = require('../services/relayDestinations');

describe('encryption round-trip', () => {
  test('decrypt(encrypt(x)) === x', () => {
    const plaintext = 'rtmp-stream-key-abc123';
    const ciphertext = encrypt(plaintext);
    assert.notEqual(ciphertext, plaintext);
    assert.equal(decrypt(ciphertext), plaintext);
  });

  test('two encryptions of the same plaintext produce different ciphertext (random IV)', () => {
    const a = encrypt('same-value');
    const b = encrypt('same-value');
    assert.notEqual(a, b);
  });

  test('rejects a malformed payload', () => {
    assert.throws(() => decrypt('not-a-valid-payload'));
  });

  test('rejects a tampered ciphertext (auth tag mismatch)', () => {
    const ciphertext = encrypt('tamper-me');
    const [iv, tag, data] = ciphertext.split(':');
    const tamperedData = data.slice(0, -2) + (data.slice(-2) === '00' ? '11' : '00');
    assert.throws(() => decrypt(`${iv}:${tag}:${tamperedData}`));
  });

  test('throws a clear error when RELAY_ENCRYPTION_KEY is missing', () => {
    const saved = process.env.RELAY_ENCRYPTION_KEY;
    delete process.env.RELAY_ENCRYPTION_KEY;
    try {
      assert.throws(() => encrypt('x'), /RELAY_ENCRYPTION_KEY/);
    } finally {
      process.env.RELAY_ENCRYPTION_KEY = saved;
    }
  });
});

describe('validateDestinationInput', () => {
  test('accepts a valid youtube destination', () => {
    const result = validateDestinationInput({
      platform: 'youtube', rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2', streamKey: 'abcd-1234-efgh-5678',
    }, true);
    assert.equal(result.ok, true);
    assert.equal(result.sanitized.platform, 'youtube');
  });

  test('accepts rtmps:// as well as rtmp://', () => {
    const result = validateDestinationInput({
      platform: 'custom', label: 'Backup', rtmpUrl: 'rtmps://relay.example.com/app', streamKey: 'key123',
    }, true);
    assert.equal(result.ok, true);
  });

  test('rejects an unknown platform', () => {
    const result = validateDestinationInput({
      platform: 'not-a-real-platform', rtmpUrl: 'rtmp://x.com/y', streamKey: 'k',
    }, true);
    assert.equal(result.ok, false);
  });

  test('rejects a non-RTMP URL', () => {
    const result = validateDestinationInput({
      platform: 'twitch', rtmpUrl: 'https://twitch.tv/foo', streamKey: 'k',
    }, true);
    assert.equal(result.ok, false);
    assert.match(result.message, /rtmp/i);
  });

  test('requires a label for a custom destination', () => {
    const result = validateDestinationInput({
      platform: 'custom', rtmpUrl: 'rtmp://x.com/y', streamKey: 'k',
    }, true);
    assert.equal(result.ok, false);
    assert.match(result.message, /label/i);
  });

  test('does not require a label for a named platform', () => {
    const result = validateDestinationInput({
      platform: 'kick', rtmpUrl: 'rtmp://x.com/y', streamKey: 'k',
    }, true);
    assert.equal(result.ok, true);
  });

  test('rejects empty streamKey', () => {
    const result = validateDestinationInput({
      platform: 'facebook', rtmpUrl: 'rtmp://x.com/y', streamKey: '   ',
    }, true);
    assert.equal(result.ok, false);
  });

  test('partial update (requireAll=false) allows a single field', () => {
    const result = validateDestinationInput({ enabled: false }, false);
    assert.equal(result.ok, true);
    assert.equal(result.sanitized.enabled, false);
  });
});

describe('maskStreamKey', () => {
  test('reveals only the last 4 characters of the decrypted key', () => {
    const { streamKeyEncrypted, rtmpUrlEncrypted } = encryptDestinationSecrets({
      rtmpUrl: 'rtmp://x.com/y', streamKey: 'super-secret-key-9999',
    });
    const masked = maskStreamKey({ streamKeyEncrypted, rtmpUrlEncrypted });
    assert.equal(masked, '••••9999');
  });
});
