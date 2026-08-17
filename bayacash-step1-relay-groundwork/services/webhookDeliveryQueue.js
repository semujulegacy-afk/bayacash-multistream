// services/webhookDeliveryQueue.js
//
// Backs webhook_delivery_queue (see schema_creator_webhooks_migration.sql,
// schema_webhook_delivery_locking_migration.sql). Same shape as
// services/payoutRetryQueue.js: wakes up periodically, finds due rows,
// replays delivery. After too many consecutive failures on one webhook,
// auto-disables it and emails ops — a creator's broken endpoint (typo'd
// URL, server down for weeks) should not retry forever.
//
// CLAIMING: due rows are claimed via db.claimDueWebhookDeliveries(), which
// atomically flips 'pending' -> 'processing' with FOR UPDATE SKIP LOCKED —
// not a plain SELECT. This matters more here than on most of this
// codebase's other in-process monitors: a plain SELECT would let two
// server instances both grab the same due row and both fire the real
// outbound HTTP webhook at the creator's own endpoint, which is an
// externally-visible duplicate (the creator's integration sees the same
// tip.received event twice), not just an internal double-write. See
// db.claimDueWebhookDeliveries()'s own header comment for the full
// reasoning — it's the exact fix schema_payout_retry_migration.sql already
// applied to payouts, applied here to webhook deliveries.

const db = require('./db');
const { attemptDelivery } = require('./creatorWebhooks');
const { sendOpsAlert } = require('./notifier');

const BACKOFF_MINUTES = [1, 5, 20, 60, 180, 480]; // 1m, 5m, 20m, 1h, 3h, 8h
const MAX_ATTEMPTS = 6;
const DEAD_LETTER_DISABLE_THRESHOLD = 10; // consecutive dead-lettered deliveries → auto-disable
const POLL_INTERVAL_MS = 60 * 1000; // 1 minute
const STUCK_PROCESSING_MINUTES = 15; // same threshold payoutRetryQueue.js uses

function nextBackoffDate(attemptCount) {
  const idx = Math.min(attemptCount, BACKOFF_MINUTES.length - 1);
  return new Date(Date.now() + BACKOFF_MINUTES[idx] * 60 * 1000);
}

async function processOneDelivery(row) {
  if (!row.enabled) {
    // Webhook was disabled since this was queued — nothing to deliver to.
    await db.markWebhookDeliveryResult(row.id, {
      status: 'dead_letter', attemptCount: row.attempt_count, lastError: 'Webhook disabled before delivery.',
    });
    return;
  }

  const attemptCount = row.attempt_count + 1;
  try {
    await attemptDelivery(row.url, row.secret, row.event_type, row.payload);
    await db.markWebhookDeliveryResult(row.id, { status: 'delivered', attemptCount });
  } catch (err) {
    if (attemptCount >= MAX_ATTEMPTS) {
      await db.markWebhookDeliveryResult(row.id, {
        status: 'dead_letter', attemptCount, lastError: err.message,
      });

      const recent = await db.listRecentDeliveriesForWebhook(row.webhook_id, DEAD_LETTER_DISABLE_THRESHOLD);
      const recentDeadLetters = recent.filter(d => d.status === 'dead_letter').length;
      if (recentDeadLetters >= DEAD_LETTER_DISABLE_THRESHOLD) {
        console.warn(`[webhook-delivery] Auto-disabling webhook ${row.webhook_id} after ${recentDeadLetters} consecutive dead-lettered deliveries.`);
        await db.disableWebhookById(row.webhook_id, `Auto-disabled after ${recentDeadLetters} consecutive failed deliveries.`).catch(() => {});
        await sendOpsAlert(
          'Creator webhook auto-disabled',
          `Webhook ${row.webhook_id} (${row.url}) auto-disabled after ${recentDeadLetters} consecutive failed deliveries.`
        ).catch(() => {});
      }
    } else {
      await db.markWebhookDeliveryResult(row.id, {
        status: 'pending', attemptCount, nextAttemptAt: nextBackoffDate(attemptCount), lastError: err.message,
      });
    }
  }
}

// If a process dies mid-delivery (crash, OOM kill, forced deploy) between
// claiming a row and resolving it, that row is stuck in 'processing'
// forever — claimDueWebhookDeliveries() will never pick it up again since
// it only looks at 'pending' rows. Over years of uptime, a crash mid-
// delivery is not a hypothetical. This reclaims anything that's been
// "processing" far longer than any real delivery attempt should take
// (attemptDelivery() has its own timeout well under this) and puts it
// back in the pending pool so the next poll (on this instance or another)
// picks it up. Exact mirror of payoutRetryQueue.js's reclaimStuckRetries().
async function reclaimStuckDeliveries() {
  try {
    const reclaimed = await db.reclaimStuckWebhookDeliveries(STUCK_PROCESSING_MINUTES);
    if (reclaimed > 0) {
      console.warn(`[webhook-delivery] Reclaimed ${reclaimed} row(s) stuck in 'processing' for >${STUCK_PROCESSING_MINUTES}m (likely a prior crash) — requeued as pending.`);
    }
  } catch (err) {
    console.error('[webhook-delivery] Failed to reclaim stuck deliveries:', err.message);
  }
}

async function processDueDeliveries() {
  await reclaimStuckDeliveries();

  let due;
  try {
    due = await db.claimDueWebhookDeliveries();
  } catch (err) {
    console.error('[webhook-delivery] Failed to claim due deliveries:', err.message);
    return;
  }
  for (const row of due) {
    try {
      await processOneDelivery(row);
    } catch (err) {
      console.error(`[webhook-delivery] Unexpected error processing delivery ${row.id}:`, err.message);
    }
  }
}

let intervalHandle = null;

function startWebhookDeliveryScheduler() {
  processDueDeliveries().catch(err =>
    console.error('[webhook-delivery] Initial sweep failed:', err.message)
  );
  intervalHandle = setInterval(() => {
    processDueDeliveries().catch(err =>
      console.error('[webhook-delivery] Scheduled sweep failed:', err.message)
    );
  }, POLL_INTERVAL_MS);
  console.log(`[webhook-delivery] Scheduler started — checking every ${Math.round(POLL_INTERVAL_MS / 1000)} second(s).`);
  return intervalHandle;
}

function stopWebhookDeliveryScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  processDueDeliveries,
  processOneDelivery,
  reclaimStuckDeliveries, // exposed for tests
  startWebhookDeliveryScheduler,
  stopWebhookDeliveryScheduler,
};
