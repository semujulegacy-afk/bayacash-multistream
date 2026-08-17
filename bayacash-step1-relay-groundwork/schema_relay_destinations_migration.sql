-- BayaCash — Multistream relay destinations + platform subscription migration
-- Idempotent: safe on a fresh DB or an existing one.
--
-- Step 1 of the multistream build (relay server, mobile capture, desktop
-- studio — see the build-order blueprint). This migration only touches the
-- existing Node/Express backend: it adds the table a creator's fan-out
-- targets live in, and the table backing the $17/month "multistream" tier
-- that gates access to relaying. No relay server, no mobile/desktop app
-- code lives here — this is groundwork both of those will call into over
-- HTTP once they exist.
--
-- ── relay_destinations ───────────────────────────────────────────────────
-- One row per platform a creator wants their stream fanned out to
-- (YouTube, Twitch, Facebook, Kick, TikTok, or a raw custom RTMP target).
-- The RTMP URL and stream key are the actual broadcasting credentials for
-- that creator's channel elsewhere — treated the same sensitivity as a
-- payout destination or a provider API key, so both are stored encrypted
-- (see services/encryption.js) rather than in plaintext. A row here does
-- nothing by itself; the relay server (step 2 of the build order) reads
-- these via GET /api/relay/status/:username (routes/relay.js) to know
-- where to fan a creator's incoming RTMP stream out to.
--
-- One destination per named platform per creator (a creator has exactly
-- one YouTube channel to relay to), enforced with a partial unique index
-- that deliberately excludes 'custom' — a creator may have any number of
-- custom RTMP targets (e.g. a second platform not in the named list, or a
-- personal recording server).
CREATE TABLE IF NOT EXISTS relay_destinations (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id             UUID REFERENCES creators(id) NOT NULL,

    platform               TEXT NOT NULL
                            CHECK (platform IN ('youtube', 'twitch', 'facebook', 'kick', 'tiktok', 'custom')),
    label                  TEXT, -- creator-facing name, e.g. "Backup Twitch" — required for 'custom' (enforced in services/relayDestinations.js), optional otherwise

    rtmp_url_encrypted     TEXT NOT NULL, -- AES-256-GCM ciphertext, services/encryption.js format — never stored in plaintext
    stream_key_encrypted   TEXT NOT NULL,

    enabled                BOOLEAN NOT NULL DEFAULT true, -- creator can pause a single destination without deleting its config

    created_at             TIMESTAMPTZ DEFAULT now(),
    updated_at             TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_relay_destinations_creator
  ON relay_destinations(creator_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_destinations_unique_named_platform
  ON relay_destinations(creator_id, platform)
  WHERE platform <> 'custom';

COMMENT ON TABLE relay_destinations IS
  'Per-creator fan-out targets for the multistream relay. RTMP URL and '
  'stream key are encrypted at rest — see services/encryption.js and '
  'services/relayDestinations.js. Read by the relay server via '
  'GET /api/relay/status/:username (middleware/relayAuth.js), never '
  'exposed decrypted to the creator-facing API after initial save.';

-- ── platform_subscriptions ───────────────────────────────────────────────
-- Gates access to the relay: a creator must be on the $17/month
-- "multistream" tier for the relay server's status check to return any
-- fan-out targets at all (services/relayDestinations.js still lets them
-- configure destinations without paying — the gate is enforced at
-- relay-status-check time, not at config time, so a creator can set
-- everything up before deciding to subscribe).
--
-- Deliberately modeled as its own table rather than reusing `subscriptions`
-- (schema_subscriptions_migration.sql): that table is fan-to-creator money
-- (a fan pays a creator recurring tips), platform_subscriptions is
-- creator-to-BayaCash money (a creator pays BayaCash for a platform
-- feature). Mixing the two into one table would mean every subscriber-list
-- or MRR query on the fan-facing table would need to filter out platform
-- billing rows, and vice versa — same reasoning schema_creator_webhooks
-- kept outbound webhooks separate from schema_webhook_replay's inbound
-- provider webhooks.
--
-- One row per creator (UNIQUE creator_id) since there is only one tier
-- today. If a second paid tier is ever added, this becomes UNIQUE
-- (creator_id, tier) instead — noted here rather than built now, since
-- building for a second tier that doesn't exist yet is exactly the kind
-- of speculative complexity this migration is trying to avoid.
CREATE TABLE IF NOT EXISTS platform_subscriptions (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    creator_id                UUID UNIQUE REFERENCES creators(id) NOT NULL,

    tier                      TEXT NOT NULL DEFAULT 'multistream'
                              CHECK (tier IN ('multistream')),

    status                    TEXT NOT NULL DEFAULT 'incomplete'
                              CHECK (status IN ('incomplete', 'active', 'past_due', 'cancelled')),
    -- incomplete → Checkout Session created, creator hasn't finished paying yet
    -- active     → checkout.session.completed fired, billing normally, relay unlocked
    -- past_due   → most recent invoice failed; Stripe is retrying (Smart Retries) — relay access is cut immediately, no grace period, same as the invoice.paid/invoice.payment_failed handling for fan subscriptions in routes/webhooks.js
    -- cancelled  → creator cancelled, or Stripe gave up retrying

    provider                  TEXT NOT NULL DEFAULT 'stripe',
    provider_customer_id      TEXT,
    provider_subscription_id  TEXT UNIQUE,
    checkout_session_id       TEXT UNIQUE,

    current_period_end        TIMESTAMPTZ,
    cancel_at_period_end       BOOLEAN DEFAULT false,
    cancelled_at                TIMESTAMPTZ,

    created_at                 TIMESTAMPTZ DEFAULT now(),
    updated_at                  TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_platform_subscriptions_status
  ON platform_subscriptions(status);
CREATE INDEX IF NOT EXISTS idx_platform_subscriptions_provider_sub_id
  ON platform_subscriptions(provider_subscription_id);
CREATE INDEX IF NOT EXISTS idx_platform_subscriptions_checkout_session_id
  ON platform_subscriptions(checkout_session_id);

COMMENT ON TABLE platform_subscriptions IS
  'Creator-to-BayaCash billing for platform feature tiers (currently just '
  '"multistream", $17/mo). Separate from `subscriptions`, which is '
  'fan-to-creator recurring tip money — see services/platformSubscriptions.js '
  'and the Stripe event handling in routes/webhooks.js.';
