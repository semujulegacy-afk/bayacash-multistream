const test = require('node:test');
const assert = require('node:assert/strict');
const { deriveIngestKey, verifyIngestKey, extractKeyFromQuery } = require('../src/ingestKey');

test('deriveIngestKey is deterministic for the same username+secret', () => {
  const a = deriveIngestKey('somecreator', 'secret1');
  const b = deriveIngestKey('somecreator', 'secret1');
  assert.equal(a, b);
});

test('deriveIngestKey is case/whitespace insensitive on username', () => {
  const a = deriveIngestKey('SomeCreator', 'secret1');
  const b = deriveIngestKey(' somecreator ', 'secret1');
  assert.equal(a, b);
});

test('deriveIngestKey differs across usernames', () => {
  const a = deriveIngestKey('creatorA', 'secret1');
  const b = deriveIngestKey('creatorB', 'secret1');
  assert.notEqual(a, b);
});

test('deriveIngestKey differs across secrets', () => {
  const a = deriveIngestKey('creatorA', 'secret1');
  const b = deriveIngestKey('creatorA', 'secret2');
  assert.notEqual(a, b);
});

test('verifyIngestKey accepts a correctly derived key', () => {
  const key = deriveIngestKey('someone', 'topsecret');
  assert.equal(verifyIngestKey('someone', key, 'topsecret'), true);
});

test('verifyIngestKey rejects a wrong key', () => {
  assert.equal(verifyIngestKey('someone', 'not-the-right-key', 'topsecret'), false);
});

test('verifyIngestKey rejects a key derived under the wrong secret', () => {
  const key = deriveIngestKey('someone', 'wrong-secret');
  assert.equal(verifyIngestKey('someone', key, 'topsecret'), false);
});

test('verifyIngestKey rejects missing username or key', () => {
  assert.equal(verifyIngestKey('', 'anything', 'topsecret'), false);
  assert.equal(verifyIngestKey('someone', '', 'topsecret'), false);
  assert.equal(verifyIngestKey(null, null, 'topsecret'), false);
});

test('extractKeyFromQuery pulls key= out of a query string', () => {
  assert.equal(extractKeyFromQuery('key=abc123'), 'abc123');
  assert.equal(extractKeyFromQuery('foo=bar&key=abc123&baz=1'), 'abc123');
});

test('extractKeyFromQuery returns null when absent', () => {
  assert.equal(extractKeyFromQuery('foo=bar'), null);
  assert.equal(extractKeyFromQuery(''), null);
  assert.equal(extractKeyFromQuery(null), null);
});
