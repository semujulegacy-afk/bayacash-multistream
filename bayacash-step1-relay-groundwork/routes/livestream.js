// routes/livestream.js
//
// Creator Twitch channel linking + the Twitch EventSub webhook receiver.
// See services/livestream.js for the Twitch API calls and signature
// verification. The webhook route needs req.rawBody (see server.js's raw
// body capture for /api/livestream, same pattern as /api/webhooks).

const express = require('express');
const router = express.Router();

const db = require('../services/db');
const alertBus = require('../services/alertBus');
const verifyToken = require('../middleware/auth');
const livestream = require('../services/livestream');
const fanFollows = require('../services/fanFollows');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// POST /api/livestream/twitch/link — body: { twitchLogin }
// Resolves the Twitch username to a user ID, registers a stream.online +
// stream.offline EventSub subscription pointed at our webhook, and stores
// the link.
router.post('/twitch/link', verifyToken, asyncHandler(async (req, res) => {
  const { twitchLogin } = req.body;
  if (!twitchLogin) return res.status(400).json({ success: false, message: 'twitchLogin is required.' });

  if (!process.env.APP_BASE_URL) {
    return res.status(503).json({ success: false, message: 'Livestream integration is not configured on this server.' });
  }

  try {
    const twitchUser = await livestream.resolveTwitchUser(twitchLogin);
    const callbackUrl = `${process.env.APP_BASE_URL}/api/livestream/twitch/webhook`;

    const subscriptionId = await livestream.createEventSubSubscription('stream.online', twitchUser.id, callbackUrl);
    // stream.offline uses its own subscription — only the first ID is
    // stored (schema_livestream_migration.sql's subscription_id is
    // singular); losing track of the offline sub on unlink is a known,
    // acceptable trade-off for this first pass, flagged here rather than
    // silently swallowed.
    await livestream.createEventSubSubscription('stream.offline', twitchUser.id, callbackUrl).catch(err =>
      console.warn(`[livestream] stream.offline subscription failed for @${req.user.username}:`, err.message)
    );

    const link = await db.upsertLivestreamLink(req.user.username, {
      platform: 'twitch', platformChannelId: twitchUser.id, platformLogin: twitchUser.login, subscriptionId,
    });

    console.log(`[livestream] @${req.user.username} linked Twitch channel @${twitchUser.login}.`);
    return res.status(201).json({ success: true, link });
  } catch (err) {
    if (err.isConfigError) return res.status(503).json({ success: false, message: err.message });
    console.error(`[livestream] Link failed for @${req.user.username}:`, err.message);
    return res.status(502).json({ success: false, message: `Could not link Twitch channel: ${err.message}` });
  }
}));

// GET /api/livestream/status — own link status.
// ?platform=twitch|youtube returns just that platform's link (original
// shape, kept for backward compatibility with existing callers); with no
// query param, returns every platform the creator has linked at once —
// a creator can now hold both a Twitch and a YouTube link simultaneously
// (see schema_youtube_livestream_migration.sql).
router.get('/status', verifyToken, asyncHandler(async (req, res) => {
  if (req.query.platform) {
    const link = await db.getLivestreamLinkForCreator(req.user.username, req.query.platform);
    return res.status(200).json({ success: true, link });
  }
  const links = await db.listLivestreamLinksForCreator(req.user.username);
  return res.status(200).json({ success: true, links });
}));

// DELETE /api/livestream/twitch/link — unlink and clean up the
// subscription on Twitch's side.
router.delete('/twitch/link', verifyToken, asyncHandler(async (req, res) => {
  const link = await db.getLivestreamLinkForCreator(req.user.username);
  if (!link) return res.status(404).json({ success: false, message: 'No Twitch channel linked.' });

  if (link.subscriptionId) {
    await livestream.deleteEventSubSubscription(link.subscriptionId).catch(err =>
      console.warn(`[livestream] Failed to delete Twitch subscription ${link.subscriptionId}:`, err.message)
    );
  }
  await db.deleteLivestreamLink(req.user.username);
  return res.status(200).json({ success: true, message: 'Twitch channel unlinked.' });
}));

// POST /api/livestream/youtube/link — body: { channel } (a YouTube handle
// like "@someCreator", or a bare channel ID). Unlike Twitch there's no
// webhook subscription to register — live status is polled instead (see
// services/livestream.js's startYoutubeLivestreamPoller, wired up in
// server.js). Runs one immediate check so the initial link reflects the
// creator's actual current status rather than waiting up to a full poll
// interval.
router.post('/youtube/link', verifyToken, asyncHandler(async (req, res) => {
  const { channel } = req.body;
  if (!channel) return res.status(400).json({ success: false, message: 'channel is required.' });

  try {
    const youtubeChannel = await livestream.resolveYoutubeChannel(channel);
    const isLive = await livestream.checkYoutubeLiveStatus(youtubeChannel.id).catch(() => false);

    const link = await db.upsertLivestreamLink(req.user.username, {
      platform: 'youtube', platformChannelId: youtubeChannel.id, platformLogin: youtubeChannel.title,
    });
    await db.setLivestreamLiveStatus(youtubeChannel.id, isLive, 'youtube');

    console.log(`[livestream] @${req.user.username} linked YouTube channel "${youtubeChannel.title}".`);
    return res.status(201).json({ success: true, link: { ...link, isLive } });
  } catch (err) {
    if (err.isConfigError) return res.status(503).json({ success: false, message: err.message });
    console.error(`[livestream] YouTube link failed for @${req.user.username}:`, err.message);
    return res.status(502).json({ success: false, message: `Could not link YouTube channel: ${err.message}` });
  }
}));

// DELETE /api/livestream/youtube/link — unlink. No subscription cleanup
// needed (polling-based, not webhook-based), unlike the Twitch unlink above.
router.delete('/youtube/link', verifyToken, asyncHandler(async (req, res) => {
  const link = await db.getLivestreamLinkForCreator(req.user.username, 'youtube');
  if (!link) return res.status(404).json({ success: false, message: 'No YouTube channel linked.' });

  await db.deleteLivestreamLink(req.user.username, 'youtube');
  return res.status(200).json({ success: true, message: 'YouTube channel unlinked.' });
}));

// POST /api/livestream/twitch/webhook — Twitch EventSub delivery.
// Handles the challenge handshake (Twitch calls this once when a
// subscription is first created, expecting the raw challenge string
// echoed back) and the actual stream.online/stream.offline notifications.
router.post('/twitch/webhook', asyncHandler(async (req, res) => {
  const messageType = req.header('twitch-eventsub-message-type');
  const signatureValid = livestream.verifyEventSubSignature(req.headers, req.rawBody || '');

  if (!signatureValid) {
    console.warn('[livestream] Rejected Twitch EventSub delivery with invalid signature.');
    return res.status(403).send('Invalid signature.');
  }

  if (messageType === 'webhook_callback_verification') {
    // Twitch expects the raw challenge string back, text/plain, no wrapper.
    return res.status(200).type('text/plain').send(req.body.challenge);
  }

  if (messageType === 'notification') {
    const { subscription, event } = req.body;
    const channelId = event.broadcaster_user_id;
    const isLive = subscription.type === 'stream.online';

    const link = await db.setLivestreamLiveStatus(channelId, isLive);
    if (link) {
      const linkedCreator = await db.getLivestreamLinkByChannelId(channelId);
      const username = linkedCreator ? linkedCreator.username : null;
      if (username) {
        alertBus.publish(username, { type: 'stream_status', isLive });
        console.log(`[livestream] @${username} is now ${isLive ? 'LIVE' : 'offline'} on Twitch.`);

        // "Went live" is the moment worth interrupting a fan for — see
        // services/fanFollows.js. Never called on "went offline," and
        // never allowed to affect this webhook's 200 OK to Twitch.
        if (isLive) {
          fanFollows.notifyFollowersOfLiveStream(username, { platform: 'Twitch' })
            .catch(err => console.error(`[fanFollows] Live notification fan-out failed for @${username}:`, err.message));
        }
      }
    }
    return res.status(200).send('OK');
  }

  if (messageType === 'revocation') {
    console.warn(`[livestream] Twitch revoked a subscription: ${JSON.stringify(req.body.subscription)}`);
    return res.status(200).send('OK');
  }

  return res.status(200).send('OK');
}));

module.exports = router;
