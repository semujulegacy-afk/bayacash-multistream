const test = require('node:test');
const assert = require('node:assert/strict');

const { createStatusCache } = require('../src/statusCache');

function baseConfig(over = {}) {
  return {
    backendBaseUrl: 'https://api.example.com',
    relayServerSecret: 'shhh',
    backendTimeoutMs: 1000,
    statusCacheTtlMs: 5000,
    ...over,
  };
}

test('getStatus calls fetch once and reuses the result within the TTL', async t => {
  let calls = 0;
  t.mock.method(global, 'fetch', async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, username: 'alice', active: true, tier: 'multistream', destinations: [] }),
    };
  });

  const cache = createStatusCache(baseConfig());
  const a = await cache.getStatus('alice');
  const b = await cache.getStatus('alice');

  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal(a.active, true);
});

test('getStatus sends the X-Relay-Secret header and hits the right URL', async t => {
  let seenUrl, seenHeaders;
  t.mock.method(global, 'fetch', async (url, opts) => {
    seenUrl = url;
    seenHeaders = opts.headers;
    return { ok: true, status: 200, json: async () => ({ success: true, active: true, destinations: [] }) };
  });

  const cache = createStatusCache(baseConfig());
  await cache.getStatus('bob');

  assert.equal(seenUrl, 'https://api.example.com/api/relay/status/bob');
  assert.equal(seenHeaders['X-Relay-Secret'], 'shhh');
});

test('getStatus returns null for a 404 (unknown creator)', async t => {
  t.mock.method(global, 'fetch', async () => ({ ok: false, status: 404, json: async () => ({}) }));

  const cache = createStatusCache(baseConfig());
  const result = await cache.getStatus('nobody');
  assert.equal(result, null);
});

test('getStatus rejects and does not cache on a non-2xx, non-404 response', async t => {
  let calls = 0;
  t.mock.method(global, 'fetch', async () => {
    calls += 1;
    return { ok: false, status: 500, text: async () => 'boom' };
  });

  const cache = createStatusCache(baseConfig());
  await assert.rejects(() => cache.getStatus('carol'));
  await assert.rejects(() => cache.getStatus('carol'));
  assert.equal(calls, 2, 'a failed lookup should not be cached');
});

test('invalidate forces the next getStatus to hit the backend again', async t => {
  let calls = 0;
  t.mock.method(global, 'fetch', async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ success: true, active: true, destinations: [] }) };
  });

  const cache = createStatusCache(baseConfig());
  await cache.getStatus('dave');
  cache.invalidate('dave');
  await cache.getStatus('dave');

  assert.equal(calls, 2);
});
