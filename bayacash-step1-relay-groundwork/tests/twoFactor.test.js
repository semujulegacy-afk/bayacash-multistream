// tests/twoFactor.test.js
//
// Tests services/twoFactor.js's pure-logic pieces: secret generation,
// TOTP verification against a known secret, backup code generation and
// matching. No DB needed — the enable/disable persistence is covered by
// routes/auth.js's 2FA endpoints, which need a real Postgres connection
// and aren't exercised here.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { authenticator } = require('otplib');

const twoFactor = require('../services/twoFactor');

describe('generateSecret', () => {
  test('produces a non-empty base32 secret', () => {
    const secret = twoFactor.generateSecret();
    assert.ok(secret.length > 0);
    assert.match(secret, /^[A-Z2-7]+$/); // base32 alphabet
  });

  test('generates different secrets across calls', () => {
    const a = twoFactor.generateSecret();
    const b = twoFactor.generateSecret();
    assert.notEqual(a, b);
  });
});

describe('verifyToken', () => {
  test('accepts a code generated from the same secret', () => {
    const secret = twoFactor.generateSecret();
    const validCode = authenticator.generate(secret);
    assert.equal(twoFactor.verifyToken(secret, validCode), true);
  });

  test('rejects a wrong code', () => {
    const secret = twoFactor.generateSecret();
    assert.equal(twoFactor.verifyToken(secret, '000000'), false);
  });

  test('rejects a code generated from a different secret', () => {
    const secretA = twoFactor.generateSecret();
    const secretB = twoFactor.generateSecret();
    const codeFromB = authenticator.generate(secretB);
    assert.equal(twoFactor.verifyToken(secretA, codeFromB), false);
  });

  test('does not throw on garbage input', () => {
    assert.equal(twoFactor.verifyToken('not-a-real-secret', 'garbage'), false);
  });
});

describe('generateBackupCodes', () => {
  test('produces 10 codes', () => {
    const codes = twoFactor.generateBackupCodes();
    assert.equal(codes.length, 10);
  });

  test('codes are unique', () => {
    const codes = twoFactor.generateBackupCodes();
    assert.equal(new Set(codes).size, codes.length);
  });
});

describe('hashBackupCodes / findMatchingBackupCodeIndex', () => {
  test('finds the correct index for a matching code', async () => {
    const codes = twoFactor.generateBackupCodes();
    const hashed = await twoFactor.hashBackupCodes(codes);
    const index = await twoFactor.findMatchingBackupCodeIndex(codes[3], hashed);
    assert.equal(index, 3);
  });

  test('returns -1 for a non-matching code', async () => {
    const codes = twoFactor.generateBackupCodes();
    const hashed = await twoFactor.hashBackupCodes(codes);
    const index = await twoFactor.findMatchingBackupCodeIndex('not-a-real-code', hashed);
    assert.equal(index, -1);
  });
});
