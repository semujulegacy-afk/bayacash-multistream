// src/ingestKey.js
//
// See the long comment in config.js ("Ingest key scheme") for why this
// exists. Short version: rtmp://relay.bayacash.com/live/{username}?key=X
// — X must be HMAC-SHA256(username) keyed by INGEST_KEY_SECRET, or the
// publish attempt is rejected before the backend is ever called. This is
// the relay proving to itself "this really is @username publishing",
// independent of and prior to the backend's "is @username on the paid
// tier" check.

const crypto = require('crypto');

function deriveIngestKey(username, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(String(username).trim().toLowerCase())
    .digest('hex')
    .slice(0, 32); // 32 hex chars (128 bits) — plenty for this purpose, short enough to paste into an RTMP key field
}

function timingSafeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA); // keep timing constant-ish even on length mismatch
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyIngestKey(username, presentedKey, secret) {
  if (!username || !presentedKey) return false;
  const expected = deriveIngestKey(username, secret);
  return timingSafeEqualStrings(presentedKey, expected);
}

// Extracts `key` from a raw RTMP/HTTP query string like "key=abc123&x=1"
// or a URL-decoded variant. MediaMTX's auth webhook sends the query
// string as presented by the publisher, unparsed.
function extractKeyFromQuery(query) {
  if (!query) return null;
  const params = new URLSearchParams(query);
  return params.get('key');
}

module.exports = { deriveIngestKey, verifyIngestKey, extractKeyFromQuery };
