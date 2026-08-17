// tests/apiKeys.test.js
//
// Tests services/apiKeys.js's pure-logic pieces: key generation format and
// hash/verify round-trip. middleware/apiKeyAuth.js's DB lookup by prefix
// needs a real Postgres connection and isn't exercised here.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { generateApiKey, hashApiKey, verifyApiKey, KEY_PREFIX_LEN } = require('../services/apiKeys');

describe('generateApiKey', () => {
  test('produces a bk_live_-prefixed key', () => {
    const { fullKey } = generateApiKey();
    assert.match(fullKey, /^bk_live_[0-9a-f]{48}$/);
  });

  test('keyPrefix is exactly the first KEY_PREFIX_LEN characters of fullKey', () => {
    const { fullKey, keyPrefix } = generateApiKey();
    assert.equal(keyPrefix, fullKey.slice(0, KEY_PREFIX_LEN));
    assert.equal(keyPrefix.length, KEY_PREFIX_LEN);
  });

  test('generates different keys across calls', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    assert.notEqual(a.fullKey, b.fullKey);
  });
});

describe('hashApiKey / verifyApiKey', () => {
  test('a hashed key verifies against its own plaintext', async () => {
    const { fullKey } = generateApiKey();
    const hash = await hashApiKey(fullKey);
    assert.equal(await verifyApiKey(fullKey, hash), true);
  });

  test('a hashed key does not verify against a different key', async () => {
    const a = generateApiKey();
    const b = generateApiKey();
    const hash = await hashApiKey(a.fullKey);
    assert.equal(await verifyApiKey(b.fullKey, hash), false);
  });

  test('the stored hash never contains the plaintext key', async () => {
    const { fullKey } = generateApiKey();
    const hash = await hashApiKey(fullKey);
    assert.ok(!hash.includes(fullKey));
  });
});
