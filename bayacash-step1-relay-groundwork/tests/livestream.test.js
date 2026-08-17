// tests/livestream.test.js
//
// Tests services/livestream.js's pure-logic piece: EventSub signature
// verification. The Twitch API calls (resolveTwitchUser, subscription
// create/delete) need real network access to api.twitch.tv, which isn't
// available in this sandbox, and aren't exercised here.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.TWITCH_EVENTSUB_SECRET = 'test_eventsub_secret';
delete require.cache[require.resolve('../services/livestream')];
const livestream = require('../services/livestream');

function sign(secret, messageId, timestamp, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(messageId + timestamp + body).digest('hex');
}

describe('verifyEventSubSignature', () => {
  test('accepts a correctly signed delivery', () => {
    const body = JSON.stringify({ subscription: { type: 'stream.online' } });
    const headers = {
      'twitch-eventsub-message-id': 'msg-1',
      'twitch-eventsub-message-timestamp': '2026-01-01T00:00:00Z',
      'twitch-eventsub-message-signature': sign('test_eventsub_secret', 'msg-1', '2026-01-01T00:00:00Z', body),
    };
    assert.equal(livestream.verifyEventSubSignature(headers, body), true);
  });

  test('rejects a tampered body', () => {
    const body = JSON.stringify({ subscription: { type: 'stream.online' } });
    const headers = {
      'twitch-eventsub-message-id': 'msg-1',
      'twitch-eventsub-message-timestamp': '2026-01-01T00:00:00Z',
      'twitch-eventsub-message-signature': sign('test_eventsub_secret', 'msg-1', '2026-01-01T00:00:00Z', body),
    };
    const tamperedBody = JSON.stringify({ subscription: { type: 'stream.offline' } });
    assert.equal(livestream.verifyEventSubSignature(headers, tamperedBody), false);
  });

  test('rejects a signature made with the wrong secret', () => {
    const body = JSON.stringify({ subscription: { type: 'stream.online' } });
    const headers = {
      'twitch-eventsub-message-id': 'msg-1',
      'twitch-eventsub-message-timestamp': '2026-01-01T00:00:00Z',
      'twitch-eventsub-message-signature': sign('wrong_secret', 'msg-1', '2026-01-01T00:00:00Z', body),
    };
    assert.equal(livestream.verifyEventSubSignature(headers, body), false);
  });

  test('rejects a delivery missing required headers', () => {
    assert.equal(livestream.verifyEventSubSignature({}, '{}'), false);
  });
});

describe('YouTube integration — fails closed when not configured', () => {
  // No network access to googleapis.com in this sandbox, and
  // YOUTUBE_API_KEY isn't set for this test file — every YouTube function
  // should throw a clear, marked config error rather than attempting a
  // request or silently no-op-ing, same philosophy as the Twitch functions
  // above (requireConfigured).
  test('requireYoutubeConfigured throws an isConfigError when YOUTUBE_API_KEY is unset', () => {
    assert.throws(() => livestream.requireYoutubeConfigured(), err => err.isConfigError === true);
  });

  test('resolveYoutubeChannel throws the same config error before attempting any network call', async () => {
    await assert.rejects(
      () => livestream.resolveYoutubeChannel('@someCreator'),
      err => err.isConfigError === true
    );
  });

  test('checkYoutubeLiveStatus throws the same config error before attempting any network call', async () => {
    await assert.rejects(
      () => livestream.checkYoutubeLiveStatus('UC1234567890123456789012'),
      err => err.isConfigError === true
    );
  });

  test('startYoutubeLivestreamPoller is a no-op (returns null) rather than throwing when unconfigured', () => {
    // Unlike the on-demand functions above, the background poller
    // deliberately degrades to a silent no-op when unconfigured — there's
    // no creator-facing request to fail here, just a scheduler that
    // shouldn't exist yet.
    const handle = livestream.startYoutubeLivestreamPoller({ listLivestreamLinksByPlatform: async () => [] }, { publish: () => {} });
    assert.equal(handle, null);
    livestream.stopYoutubeLivestreamPoller();
  });
});
