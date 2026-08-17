// services/encryption.js
//
// Generic AES-256-GCM encrypt/decrypt for at-rest secrets that need to be
// read back in plaintext later (unlike passwords/PINs/backup codes
// elsewhere in this app, which are one-way bcrypt-hashed because nothing
// ever needs the original value back). A relay destination's RTMP URL and
// stream key are the opposite case: the relay server has to be able to
// fetch the real value to actually push a stream, so hashing isn't an
// option — encryption is.
//
// REQUIRED env var: RELAY_ENCRYPTION_KEY — 64 hex characters (32 bytes),
// e.g. generated with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
// Losing/rotating this key makes every previously-encrypted value
// undecryptable — back it up like any other production secret, and if it
// ever needs to rotate, re-encrypt every existing row first (there's no
// key-versioning here in v1; not needed until rotation actually happens).
//
// Ciphertext format: `<iv_hex>:<authTag_hex>:<ciphertext_hex>` — a single
// string so it fits in one TEXT column without a second column for the IV.

const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV is the GCM-recommended size — 128-bit (16 byte) IVs are also valid but offer no benefit here and cost a few extra bytes per row

function getKey() {
  const raw = process.env.RELAY_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'RELAY_ENCRYPTION_KEY is not configured. Relay destination secrets cannot be encrypted or decrypted until it is set in .env.'
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(
      'RELAY_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes). Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
    );
  }
  return Buffer.from(raw, 'hex');
}

/**
 * Encrypts a plaintext string. Returns the combined
 * `iv:authTag:ciphertext` hex string to store in a single TEXT column.
 * @param {string} plaintext
 * @returns {string}
 */
function encrypt(plaintext) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('encrypt() requires a non-empty string.');
  }
  const key = getKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

/**
 * Decrypts a value produced by encrypt(). Throws if the payload is
 * malformed or the auth tag doesn't verify (tampered/corrupted ciphertext,
 * or the wrong key) — callers should let this propagate as a 500 rather
 * than silently returning garbage, since a relay push with the wrong
 * stream key is a worse failure mode than an error.
 * @param {string} payload
 * @returns {string}
 */
function decrypt(payload) {
  if (typeof payload !== 'string') {
    throw new Error('decrypt() requires a string.');
  }
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('decrypt() received a malformed payload — expected iv:authTag:ciphertext.');
  }
  const [ivHex, authTagHex, ciphertextHex] = parts;
  const key = getKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

module.exports = { encrypt, decrypt };
