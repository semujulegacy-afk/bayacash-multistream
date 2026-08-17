#!/usr/bin/env node
// scripts/generate-ingest-url.js
//
// Prints the RTMP ingest URL + key for a given username, derived from
// INGEST_KEY_SECRET — the same derivation src/server.js verifies against.
// Useful for ops testing the relay by hand, and as the reference
// implementation for whatever later surfaces this to creators in-app
// (Step 3/6: a small backend or relay endpoint that returns this to an
// authenticated creator, rather than shelling out to this script).
//
// Usage:
//   INGEST_KEY_SECRET=... node scripts/generate-ingest-url.js someusername
//   INGEST_KEY_SECRET=... RELAY_HOST=relay.bayacash.com node scripts/generate-ingest-url.js someusername

const { deriveIngestKey } = require('../src/ingestKey');

const username = process.argv[2];
const secret = process.env.INGEST_KEY_SECRET;
const host = process.env.RELAY_HOST || 'relay.bayacash.com';

if (!username || !secret) {
  console.error('Usage: INGEST_KEY_SECRET=... node scripts/generate-ingest-url.js <username>');
  process.exit(1);
}

const key = deriveIngestKey(username, secret);
console.log(`Server:     rtmp://${host}/live/${username}`);
console.log(`Stream key: key=${key}`);
console.log(`(some encoders want server + key combined) rtmp://${host}/live/${username}?key=${key}`);
