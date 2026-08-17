// migrate.js
//
// Tracked migration runner for BayaCash's Postgres schema.
//
// WHY THIS EXISTS
// ═══════════════════════════════════════════════════════════════════════════
// Until now, every schema_*_migration.sql file (21 of them, plus schema.sql)
// was applied by hand against the production database, in whatever order an
// operator remembered to run them. Nothing recorded which files had already
// been applied to which database. That's fine for one person who was there
// for every migration — it stops being fine the moment a second operator
// touches the database, a new environment is provisioned (staging, a
// teammate's local DB), or six months pass and nobody remembers whether
// schema_kyc_migration.sql already ran against prod.
//
// This script fixes that with a `schema_migrations` tracking table: one row
// per applied file, written inside the SAME transaction as the migration
// itself, so a migration and its tracking record can never disagree (either
// both commit or both roll back). Re-running `node migrate.js` is always
// safe — already-applied files are skipped.
//
// USAGE
//   node migrate.js            Apply every not-yet-applied migration, in order.
//   node migrate.js --status   List applied vs. pending, apply nothing.
//   node migrate.js --dry-run  Print what WOULD run, apply nothing.
//
// ORDER
// ═══════════════════════════════════════════════════════════════════════════
// Migration files have no numeric prefix, so alphabetical order does NOT
// match the order they need to run in (e.g. schema_crypto_convert_migration.sql
// sorts before schema_crypto_migration.sql alphabetically, but depends on it —
// see that file's own header comment). MIGRATION_ORDER below is the explicit,
// hand-verified dependency order, reconstructed from each file's header
// comments and original commit timestamps. Any NEW migration file must be
// added to the end of this array — it will NOT be picked up by a directory
// scan, on purpose. An unlisted file is treated as an error rather than
// silently skipped or silently run in the wrong place.

'use strict';

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const { Pool } = require('pg');

const MIGRATION_ORDER = [
  'schema.sql',
  'schema_crypto_migration.sql',
  'schema_crypto_convert_migration.sql',
  'schema_fan_currency_migration.sql',
  'schema_gift_catalog_migration.sql',
  'schema_hold_release_index_migration.sql',
  'schema_payout_otp_migration.sql',
  'schema_tip_goals_migration.sql',
  'schema_leaderboard_migration.sql',
  'schema_fraud_check_migration.sql',
  'schema_payout_retry_migration.sql',
  'schema_admin_audit_migration.sql',
  'schema_subscriptions_migration.sql',
  'schema_costream_split_tip_migration.sql',
  'schema_kyc_migration.sql',
  'schema_dispute_queue_migration.sql',
  'schema_admin_users_migration.sql',
  'schema_admin_role_and_reset_migration.sql',
  'schema_fan_accounts_migration.sql',
  'schema_fan_email_verification_migration.sql',
  'schema_creator_fan_password_reset_migration.sql',
  'schema_dispute_restore_migration.sql',
  'schema_refunds_migration.sql',
  'schema_creator_profile_migration.sql',
  'schema_creator_discoverable_migration.sql',
  'schema_account_deletion_migration.sql',
  'schema_scheduled_payouts_migration.sql',
  'schema_creator_webhooks_migration.sql',
  'schema_tax_docs_migration.sql',
  'schema_referrals_migration.sql',
  'schema_push_subscriptions_migration.sql',
  'schema_creator_2fa_migration.sql',
  'schema_api_keys_migration.sql',
  'schema_livestream_migration.sql',
  'schema_earnings_digest_migration.sql',
  'schema_team_members_migration.sql',
  'schema_dispute_creator_response_migration.sql',
  'schema_notifications_migration.sql',
  'schema_webhook_replay_migration.sql',
  'schema_youtube_livestream_migration.sql',
  'schema_api_key_tiers_migration.sql',
  'schema_smile_id_kyc_migration.sql',
  'schema_id_verification_fee_migration.sql',
  'schema_dojah_kyc_migration.sql',
  'schema_dojah_document_analysis_migration.sql',
  'schema_dojah_liveness_migration.sql',
  'schema_withdrawal_sla_index_migration.sql',
  'schema_dispute_respond_by_index_migration.sql',
  'schema_creator_email_verification_migration.sql',
  // Was missing from this list entirely — migrate.js's own unregistered-file
  // guard (below) meant it would refuse to run at all until this was added.
  'schema_messaging_migration.sql',
  'schema_messaging_v2_migration.sql',
  'schema_messaging_order_context_migration.sql',
  // Adds the Dojah hosted eKYC widget columns (services/providers/dojah.js
  // getWidgetVerificationDetails/parseWidgetNotification/
  // verifyWidgetWebhookSignature, routes/payouts.js GET /kyc/widget/config +
  // GET /kyc/widget/status, routes/admin.js GET /kyc/:username/widget-images).
  // Was present on disk but missing from this list, which means migrate.js's
  // own unregistered-file guard below would refuse to run at all until it
  // was added here.
  'schema_dojah_widget_kyc_migration.sql',
  // Partial index backing services/widgetKycExpiryMonitor.js's stale-session
  // sweep (creators stuck at kyc_widget_status = 'Ongoing' past the
  // timeout). No column changes — see that file's own header comment.
  'schema_widget_kyc_expiry_migration.sql',
  // Partial index backing services/payoutOtpExpiryMonitor.js's sweep for
  // payout-destination-change OTP codes left unconsumed past expires_at.
  // No column changes — see that file's own header comment.
  'schema_payout_otp_expiry_migration.sql',
  // Adds the 'processing' claim status + updated_at column to
  // webhook_delivery_queue so services/webhookDeliveryQueue.js can claim
  // due rows with FOR UPDATE SKIP LOCKED instead of a plain SELECT — see
  // that file's own header comment for why a plain SELECT there was an
  // actual multi-instance bug (duplicate outbound webhook deliveries),
  // not just a theoretical one.
  'schema_webhook_delivery_locking_migration.sql',
  // Admin TOTP 2FA — direct mirror of schema_creator_2fa_migration.sql's
  // columns, applied to admin_users instead of creators. See that file's
  // own header comment for why admins (higher blast radius than a
  // creator) shouldn't have been single-factor in the first place.
  'schema_admin_2fa_migration.sql',
  // Fan follow relationships (fan_follows) — lets a fan opt in to a
  // creator's activity instead of the only prior fan/creator link being a
  // one-off tip. See that file's own header comment.
  'schema_fan_follows_migration.sql',
  // Fan-side in-app notification center (fan_notifications) — the fan
  // counterpart to schema_notifications_migration.sql's creator_notifications,
  // fed by services/fanFollows.js whenever a followed creator goes live or
  // hits a goal.
  'schema_fan_notifications_migration.sql',
  // Fan-side Web Push subscriptions (fan_push_subscriptions) — the fan
  // counterpart to schema_push_subscriptions_migration.sql's
  // push_subscriptions, so "creator you follow just went live" can reach a
  // fan even when the app isn't open.
  'schema_fan_push_subscriptions_migration.sql',
  // Digital products (one-off music/beats + digital merch sales) — the
  // creator's catalog (digital_products), product columns on transactions
  // mirroring gift_id/gift_name, and the fulfillment record
  // (digital_product_purchases) that unlocks a download link once a
  // purchase's transaction is credited. Was present on disk but missing
  // from this list — migrate.js's own unregistered-file guard (see
  // applyMigrations() below) refused to run at all until this was added.
  'schema_digital_products_migration.sql',
  // Adds VIDEO as a third digital-product type alongside MUSIC/MERCH —
  // loosens digital_products_type_check and renames/loosens
  // chk_preview_only_on_music so a VIDEO row can also carry a public
  // preview clip. No new columns — see that file's own header comment.
  'schema_digital_product_video_migration.sql',
  // Adds PHYSICAL as a fourth digital-product type (shipping address
  // captured at checkout, fulfillment_status lifecycle) — depends on
  // schema_digital_products_migration.sql above. Was present on disk but
  // missing from this list, caught by migrate.js's own unregistered-file
  // guard while validating the relay migration below; added here rather
  // than silently — see that file's own header comment for the full
  // design rationale.
  'schema_digital_product_physical_migration.sql',
  // Contactless proof-of-delivery PIN for PHYSICAL orders — depends on
  // schema_digital_product_physical_migration.sql immediately above. Same
  // "found missing, added in dependency order" situation as that file.
  'schema_delivery_pin_migration.sql',
  // Fan platform credit (store credit issued when a creator cancels a
  // PHYSICAL order) — depends on schema_digital_product_physical_migration.sql.
  // Same "found missing, added in dependency order" situation as the two
  // files above.
  'schema_fan_credit_migration.sql',
  // Multistream relay: relay_destinations (per-creator encrypted RTMP
  // fan-out targets) and platform_subscriptions (creator-to-BayaCash
  // billing for the $17/mo multistream tier). See that file's own header
  // comment — step 1 of the multistream build-order blueprint.
  'schema_relay_destinations_migration.sql',
];

const TRACKING_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id          SERIAL PRIMARY KEY,
    filename    TEXT UNIQUE NOT NULL,
    checksum    TEXT NOT NULL,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function loadAppliedMigrations(pool) {
  const { rows } = await pool.query('SELECT filename, checksum FROM schema_migrations');
  const applied = new Map();
  for (const row of rows) applied.set(row.filename, row.checksum);
  return applied;
}

async function run() {
  const args = new Set(process.argv.slice(2));
  const statusOnly = args.has('--status');
  const dryRun     = args.has('--dry-run');

  if (!process.env.DATABASE_URL) {
    console.error('[migrate] DATABASE_URL is not set — cannot connect.');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  try {
    await pool.query(TRACKING_TABLE_SQL);
    const applied = await loadAppliedMigrations(pool);

    // Fail loudly on any *_migration.sql or schema.sql on disk that isn't
    // in MIGRATION_ORDER — this is the guard against a new migration file
    // being added and silently never applied because nobody remembered to
    // register it here.
    const onDisk = fs.readdirSync(__dirname)
      .filter(f => f === 'schema.sql' || /^schema_.*_migration\.sql$/.test(f));
    const unregistered = onDisk.filter(f => !MIGRATION_ORDER.includes(f));
    if (unregistered.length > 0) {
      console.error(
        `[migrate] Found migration file(s) on disk not listed in MIGRATION_ORDER: ` +
        `${unregistered.join(', ')}. Add them to migrate.js's MIGRATION_ORDER array ` +
        `(at the end, in the order they should run) before continuing.`
      );
      process.exit(1);
    }

    let pendingCount = 0;

    for (const filename of MIGRATION_ORDER) {
      const filePath = path.join(__dirname, filename);
      if (!fs.existsSync(filePath)) {
        console.error(`[migrate] Listed in MIGRATION_ORDER but missing on disk: ${filename}`);
        process.exit(1);
      }

      const sql = fs.readFileSync(filePath, 'utf8');
      const checksum = sha256(sql);
      const previousChecksum = applied.get(filename);

      if (previousChecksum) {
        if (previousChecksum !== checksum) {
          // The file's own header comments describe every migration as
          // idempotent/additive, so a changed-after-applied file is almost
          // always someone editing comments or adding a clarifying note —
          // but it's cheap to warn rather than assume, since a real
          // behavioral edit to an already-applied migration won't be
          // re-run by this tool (and shouldn't be silently re-run against
          // a database that already has the old version's effects).
          console.warn(
            `[migrate] ⚠ ${filename} has changed since it was applied — ` +
            `checksum mismatch. NOT re-running it. If this was a real ` +
            `schema change, write a new migration file instead of editing ` +
            `an already-applied one.`
          );
        }
        console.log(`[migrate] ✓ already applied: ${filename}`);
        continue;
      }

      pendingCount++;
      if (statusOnly) {
        console.log(`[migrate] ○ pending: ${filename}`);
        continue;
      }

      if (dryRun) {
        console.log(`[migrate] would apply: ${filename}`);
        continue;
      }

      console.log(`[migrate] applying: ${filename} ...`);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [filename, checksum]
        );
        await client.query('COMMIT');
        console.log(`[migrate] ✓ applied: ${filename}`);
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`[migrate] ✗ FAILED applying ${filename}: ${err.message}`);
        console.error(`[migrate] Stopping — migrations after this one were not attempted.`);
        process.exit(1);
      } finally {
        client.release();
      }
    }

    if (statusOnly) {
      console.log(pendingCount === 0
        ? '[migrate] All migrations applied. Nothing pending.'
        : `[migrate] ${pendingCount} migration(s) pending.`);
    } else if (dryRun) {
      console.log(pendingCount === 0
        ? '[migrate] Nothing to do.'
        : `[migrate] ${pendingCount} migration(s) would run.`);
    } else {
      console.log(pendingCount === 0
        ? '[migrate] Nothing to do — already up to date.'
        : `[migrate] Done — applied ${pendingCount} migration(s).`);
    }
  } finally {
    await pool.end();
  }
}

run().catch(err => {
  console.error('[migrate] Unexpected error:', err);
  process.exit(1);
});
