// services/livestream.js
//
// Twitch livestream integration — see schema_livestream_migration.sql.
// Lets a creator link their Twitch channel so BayaCash reacts to
// stream.online / stream.offline via Twitch EventSub webhooks (publishing
// an alertBus event so the OBS overlay / dashboard can react live).
//
// Requires TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET (app credentials, for the
// client-credentials token used to call the Twitch API and register
// subscriptions) and TWITCH_EVENTSUB_SECRET (a secret WE choose, used to
// HMAC-verify incoming EventSub notifications — same shape as every other
// inbound provider webhook in routes/webhooks.js). Every function below
// fails closed with a clear error if these aren't configured, rather than
// silently doing nothing — unlike push notifications, a creator explicitly
// opting into a Twitch link should get a clear error if it can't actually
// be set up, not a quiet no-op.

const crypto = require('crypto');
const httpClient = require('./httpClient');
const fanFollows = require('./fanFollows');

const TWITCH_CLIENT_ID     = process.env.TWITCH_CLIENT_ID || null;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || null;
const TWITCH_EVENTSUB_SECRET = process.env.TWITCH_EVENTSUB_SECRET || null;

const TWITCH_API = 'https://api.twitch.tv/helix';
const TWITCH_OAUTH = 'https://id.twitch.tv/oauth2/token';

function requireConfigured() {
  if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET || !TWITCH_EVENTSUB_SECRET) {
    const err = new Error('Twitch integration is not configured (TWITCH_CLIENT_ID/TWITCH_CLIENT_SECRET/TWITCH_EVENTSUB_SECRET).');
    err.isConfigError = true;
    throw err;
  }
}

// App access token (client-credentials grant) — cached in memory until it
// expires, same approach services/providers/nowpayments.js and friends
// use for their own provider auth where applicable; avoids a fresh OAuth
// round-trip on every single API call.
let cachedToken = null;
let cachedTokenExpiresAt = 0;

async function getAppAccessToken() {
  requireConfigured();
  if (cachedToken && Date.now() < cachedTokenExpiresAt - 60_000) return cachedToken;

  const { data } = await httpClient.post(TWITCH_OAUTH, null, {
    params: {
      client_id: TWITCH_CLIENT_ID,
      client_secret: TWITCH_CLIENT_SECRET,
      grant_type: 'client_credentials',
    },
  });
  cachedToken = data.access_token;
  cachedTokenExpiresAt = Date.now() + data.expires_in * 1000;
  return cachedToken;
}

// Resolves a Twitch login (username) to their numeric user ID — needed as
// the `broadcaster_user_id` condition for an EventSub subscription.
async function resolveTwitchUser(login) {
  requireConfigured();
  const token = await getAppAccessToken();
  const { data } = await httpClient.get(`${TWITCH_API}/users`, {
    params: { login },
    headers: { 'Client-Id': TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` },
  });
  const user = data.data[0];
  if (!user) throw new Error(`No Twitch user found for login "${login}".`);
  return { id: user.id, login: user.login };
}

async function createEventSubSubscription(type, broadcasterUserId, callbackUrl) {
  requireConfigured();
  const token = await getAppAccessToken();
  const { data } = await httpClient.post(
    `${TWITCH_API}/eventsub/subscriptions`,
    {
      type,
      version: '1',
      condition: { broadcaster_user_id: broadcasterUserId },
      transport: { method: 'webhook', callback: callbackUrl, secret: TWITCH_EVENTSUB_SECRET },
    },
    { headers: { 'Client-Id': TWITCH_CLIENT_ID, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
  return data.data[0].id;
}

async function deleteEventSubSubscription(subscriptionId) {
  requireConfigured();
  const token = await getAppAccessToken();
  await httpClient.delete(`${TWITCH_API}/eventsub/subscriptions`, {
    params: { id: subscriptionId },
    headers: { 'Client-Id': TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` },
  });
}

// Twitch signs every EventSub delivery with HMAC-SHA256 over
// messageId + timestamp + rawBody, prefixed "sha256=" — verified against
// req.rawBody exactly like the Stripe/PawaPay verification in
// routes/webhooks.js. Constant-time compare to avoid a timing side-channel.
function verifyEventSubSignature(headers, rawBody) {
  if (!TWITCH_EVENTSUB_SECRET) return false;
  const messageId = headers['twitch-eventsub-message-id'];
  const timestamp = headers['twitch-eventsub-message-timestamp'];
  const signature = headers['twitch-eventsub-message-signature'];
  if (!messageId || !timestamp || !signature) return false;

  const expected = 'sha256=' + crypto
    .createHmac('sha256', TWITCH_EVENTSUB_SECRET)
    .update(messageId + timestamp + rawBody)
    .digest('hex');

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ═══════════════════════════════════════════════════════════════════════════
// YouTube Live — see schema_youtube_livestream_migration.sql
// ═══════════════════════════════════════════════════════════════════════════
//
// Unlike Twitch, YouTube has no lightweight webhook equivalent for "did this
// channel just go live" (YouTube's PubSubHubbub/WebSub feed only covers new
// uploads, not live status). This is polled instead, via the YouTube Data
// API v3, from the scheduler in server.js (startYoutubeLivestreamPoller /
// stopYoutubeLivestreamPoller below) — same "requires config, fails loudly
// rather than silently no-op-ing" philosophy as the Twitch functions above.
//
// Requires YOUTUBE_API_KEY (a simple API-key credential — no OAuth needed
// for these public, read-only endpoints).

const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || null;
const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';

function requireYoutubeConfigured() {
  if (!YOUTUBE_API_KEY) {
    const err = new Error('YouTube integration is not configured (YOUTUBE_API_KEY).');
    err.isConfigError = true;
    throw err;
  }
}

// Resolves a YouTube handle (e.g. "@someCreator", with or without the
// leading @) to a channel ID + display name. Accepts a bare channel ID
// (starts with "UC", 24 chars) directly without a lookup, since that's
// already the canonical identifier the polling functions below need.
async function resolveYoutubeChannel(handleOrId) {
  requireYoutubeConfigured();
  const trimmed = (handleOrId || '').trim();

  if (/^UC[0-9A-Za-z_-]{22}$/.test(trimmed)) {
    const { data } = await httpClient.get(`${YOUTUBE_API}/channels`, {
      params: { part: 'snippet', id: trimmed, key: YOUTUBE_API_KEY },
    });
    const channel = data.items && data.items[0];
    if (!channel) throw new Error(`No YouTube channel found for ID "${trimmed}".`);
    return { id: channel.id, title: channel.snippet.title };
  }

  const handle = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  const { data } = await httpClient.get(`${YOUTUBE_API}/channels`, {
    params: { part: 'snippet', forHandle: handle, key: YOUTUBE_API_KEY },
  });
  const channel = data.items && data.items[0];
  if (!channel) throw new Error(`No YouTube channel found for handle "${handle}".`);
  return { id: channel.id, title: channel.snippet.title };
}

// Returns true if the channel currently has an active live broadcast.
// search.list with eventType=live is the standard (if quota-costly) way to
// check this without OAuth — acceptable given the poll interval is
// minutes, not seconds (see the scheduler below).
async function checkYoutubeLiveStatus(channelId) {
  requireYoutubeConfigured();
  const { data } = await httpClient.get(`${YOUTUBE_API}/search`, {
    params: { part: 'id', channelId, eventType: 'live', type: 'video', key: YOUTUBE_API_KEY },
  });
  return Array.isArray(data.items) && data.items.length > 0;
}

const YOUTUBE_POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes — balances freshness against API quota cost
let youtubePollHandle = null;

// Wired up in server.js alongside the other background schedulers
// (holdRelease, payoutRetryQueue, ...). Sweeps every linked YouTube channel
// once per interval, checks live status, and only touches the DB / fires
// an alert when the status actually changed — same "don't do work that
// didn't need doing" shape as services/reconciliation.js.
async function pollYoutubeLiveStatus(db, alertBus) {
  if (!YOUTUBE_API_KEY) return; // not configured — nothing to poll
  const links = await db.listLivestreamLinksByPlatform('youtube');
  for (const link of links) {
    try {
      const isLive = await checkYoutubeLiveStatus(link.platform_channel_id);
      if (isLive !== link.is_live) {
        await db.setLivestreamLiveStatus(link.platform_channel_id, isLive, 'youtube');
        alertBus.publish(link.username, { type: 'stream_status', isLive });
        console.log(`[livestream] @${link.username} is now ${isLive ? 'LIVE' : 'offline'} on YouTube.`);

        // Same "went live" fan-out as the Twitch EventSub path in
        // routes/livestream.js — see services/fanFollows.js. Wrapped so a
        // notification failure can never break the poll sweep itself.
        if (isLive) {
          fanFollows.notifyFollowersOfLiveStream(link.username, { platform: 'YouTube' })
            .catch(err => console.error(`[fanFollows] Live notification fan-out failed for @${link.username}:`, err.message));
        }
      } else {
        await db.touchLivestreamPolled(link.id);
      }
    } catch (err) {
      console.warn(`[livestream] YouTube poll failed for @${link.username}:`, err.message);
    }
  }
}

function startYoutubeLivestreamPoller(db, alertBus) {
  if (!YOUTUBE_API_KEY) {
    console.log('[livestream] YOUTUBE_API_KEY not set — YouTube live-status polling disabled.');
    return null;
  }
  pollYoutubeLiveStatus(db, alertBus).catch(err => console.error('[livestream] Initial YouTube poll failed:', err.message));
  youtubePollHandle = setInterval(() => {
    pollYoutubeLiveStatus(db, alertBus).catch(err => console.error('[livestream] Scheduled YouTube poll failed:', err.message));
  }, YOUTUBE_POLL_INTERVAL_MS);
  console.log(`[livestream] YouTube poller started — checking every ${Math.round(YOUTUBE_POLL_INTERVAL_MS / 60000)} minute(s).`);
  return youtubePollHandle;
}

function stopYoutubeLivestreamPoller() {
  if (youtubePollHandle) clearInterval(youtubePollHandle);
  youtubePollHandle = null;
}

module.exports = {
  requireConfigured,
  getAppAccessToken,
  resolveTwitchUser,
  createEventSubSubscription,
  deleteEventSubSubscription,
  verifyEventSubSignature,
  requireYoutubeConfigured,
  resolveYoutubeChannel,
  checkYoutubeLiveStatus,
  startYoutubeLivestreamPoller,
  stopYoutubeLivestreamPoller,
};
