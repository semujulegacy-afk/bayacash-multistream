// services/apiKeys.js
//
// Creator API keys — see schema_api_keys_migration.sql. Lets a creator
// call the read-only public API (routes/publicApi.js, mounted at /api/v1)
// from their own tooling without a login session. Companion to outbound
// webhooks: webhooks push events out, API keys let a creator pull data in.
//
// Key format: bk_live_<32 random hex chars>. The first 12 characters
// (bk_live_XXXX) are stored in the clear as key_prefix for fast lookup;
// the full key is only ever bcrypt-hashed for storage, same as passwords.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const KEY_PREFIX_LEN = 12; // "bk_live_" (8) + 4 more hex chars

function generateApiKey() {
  const random = crypto.randomBytes(24).toString('hex'); // 48 hex chars
  const fullKey = `bk_live_${random}`;
  const keyPrefix = fullKey.slice(0, KEY_PREFIX_LEN);
  return { fullKey, keyPrefix };
}

async function hashApiKey(fullKey) {
  return bcrypt.hash(fullKey, 10);
}

async function verifyApiKey(fullKey, hash) {
  return bcrypt.compare(fullKey, hash);
}

module.exports = {
  KEY_PREFIX_LEN,
  generateApiKey,
  hashApiKey,
  verifyApiKey,
};
