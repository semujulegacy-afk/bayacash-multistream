const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const child_process = require('node:child_process');

const { createFanoutManager } = require('../src/fanoutManager');

// ── Test doubles ────────────────────────────────────────────────────────

function makeFakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function baseConfig(overrides = {}) {
  return {
    ffmpegPath: 'ffmpeg',
    mediamtxRtmpBaseUrl: 'rtmp://127.0.0.1:1935',
    restartBaseDelayMs: 1000,
    restartMaxDelayMs: 8000,
    restartMaxAttempts: 3,
    repollIntervalSeconds: 30,
    ...overrides,
  };
}

function makeStatusCache(statusByUsername) {
  return {
    getStatus: async username => statusByUsername[username],
    invalidate: () => {},
  };
}

function destination(id, over = {}) {
  return { id, platform: 'youtube', label: 'Main', rtmpUrl: 'rtmp://dest.example/live', streamKey: `key-${id}`, ...over };
}

// ── Tests ────────────────────────────────────────────────────────────────

test('startFanout spawns one ffmpeg process per enabled destination', async t => {
  const spawned = [];
  t.mock.method(child_process, 'spawn', () => {
    const child = makeFakeChild();
    spawned.push(child);
    return child;
  });

  const statusCache = makeStatusCache({
    alice: { active: true, destinations: [destination('d1'), destination('d2')] },
  });
  const manager = createFanoutManager({ config: baseConfig(), statusCache });

  await manager.startFanout('alice');

  assert.equal(spawned.length, 2);
  const snap = manager.snapshot();
  assert.equal(snap.alice.destinations.length, 2);
  assert.ok(snap.alice.destinations.every(d => d.running));

  manager.stopFanout('alice');
});

test('startFanout does nothing when the creator is not active', async t => {
  const spawned = [];
  t.mock.method(child_process, 'spawn', () => {
    const child = makeFakeChild();
    spawned.push(child);
    return child;
  });

  const statusCache = makeStatusCache({
    bob: { active: false, destinations: [destination('d1')] },
  });
  const manager = createFanoutManager({ config: baseConfig(), statusCache });

  await manager.startFanout('bob');

  assert.equal(spawned.length, 0);
  assert.deepEqual(manager.snapshot(), {});
});

test('a crashing destination is restarted with backoff, independent of others', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const spawnedForD1 = [];
  const spawnedForD2 = [];
  t.mock.method(child_process, 'spawn', (bin, args) => {
    const child = makeFakeChild();
    // destination URL is the last ffmpeg arg — use it to tell d1 vs d2 apart
    const dst = args[args.length - 1];
    (dst.includes('key-d1') ? spawnedForD1 : spawnedForD2).push(child);
    return child;
  });

  const statusCache = makeStatusCache({
    carol: { active: true, destinations: [destination('d1'), destination('d2')] },
  });
  const manager = createFanoutManager({ config: baseConfig({ restartBaseDelayMs: 1000, restartMaxDelayMs: 8000 }), statusCache });

  await manager.startFanout('carol');
  assert.equal(spawnedForD1.length, 1);
  assert.equal(spawnedForD2.length, 1);

  // d1 crashes; d2 keeps running untouched.
  spawnedForD1[0].emit('exit', 1, null);
  assert.equal(spawnedForD1.length, 1); // not yet restarted — waiting on backoff

  t.mock.timers.tick(1000); // first backoff: restartBaseDelayMs
  assert.equal(spawnedForD1.length, 2, 'd1 should have been restarted after its backoff');
  assert.equal(spawnedForD2.length, 1, 'd2 was never touched by d1 crashing');

  manager.stopFanout('carol');
});

test('a destination that keeps crashing stops retrying after restartMaxAttempts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const spawned = [];
  t.mock.method(child_process, 'spawn', () => {
    const child = makeFakeChild();
    spawned.push(child);
    return child;
  });

  const statusCache = makeStatusCache({
    dave: { active: true, destinations: [destination('d1')] },
  });
  const manager = createFanoutManager({
    config: baseConfig({ restartBaseDelayMs: 100, restartMaxDelayMs: 400, restartMaxAttempts: 2 }),
    statusCache,
  });

  await manager.startFanout('dave');
  assert.equal(spawned.length, 1);

  // Crash + advance repeatedly, past restartMaxAttempts.
  for (let i = 0; i < 4; i += 1) {
    spawned[spawned.length - 1].emit('exit', 1, null);
    t.mock.timers.tick(1000);
  }

  // 1 initial + restartMaxAttempts(2) restarts = 3 total, then it gives up.
  assert.equal(spawned.length, 3);

  manager.stopFanout('dave');
});

test('reconcile stops fan-out entirely when the subscription goes inactive mid-stream', async t => {
  t.mock.method(child_process, 'spawn', () => makeFakeChild());

  const status = { active: true, destinations: [destination('d1')] };
  const statusCache = makeStatusCache({ erin: status });
  const manager = createFanoutManager({ config: baseConfig(), statusCache });

  await manager.startFanout('erin');
  assert.equal(manager.snapshot().erin.destinations.length, 1);

  status.active = false; // simulate the subscription lapsing between polls
  await manager._internal.reconcile('erin'); // what the periodic re-poll timer calls

  assert.deepEqual(manager.snapshot(), {});
});

test('reconcile adds new destinations and removes ones no longer returned by the backend', async t => {
  const spawned = [];
  t.mock.method(child_process, 'spawn', (bin, args) => {
    const child = makeFakeChild();
    child._destUrl = args[args.length - 1];
    spawned.push(child);
    return child;
  });

  const status = { active: true, destinations: [destination('d1')] };
  const statusCache = makeStatusCache({ frank: status });
  const manager = createFanoutManager({ config: baseConfig(), statusCache });

  await manager.startFanout('frank');
  assert.equal(manager.snapshot().frank.destinations.length, 1);

  // Creator adds a second destination and removes the first — reflect
  // that in what the (mocked) backend now returns, then reconcile again
  // the way the periodic re-poll would.
  status.destinations = [destination('d2')];
  await manager._internal.reconcile('frank');

  const after = manager.snapshot().frank.destinations;
  assert.equal(after.length, 1);
  assert.equal(after[0].id, 'd2');

  manager.stopFanout('frank');
  assert.deepEqual(manager.snapshot(), {});
});
