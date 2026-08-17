// services/physicalOrderAutoConfirm.js
//
// Third leg of PHYSICAL order proof-of-delivery, alongside the delivery
// PIN (schema_delivery_pin_migration.sql) and the fan's own "I received
// this" button (routes/products.js confirm-delivery). Those two cover a
// fan who's actively engaged; this covers the fan who just goes quiet —
// package shows up, they never bother tapping anything, never disputes,
// and the order would otherwise sit in 'shipped' forever, blocking the
// creator from ever treating the sale as done.
//
// After PHYSICAL_ORDER_AUTO_CONFIRM_DAYS days (default 10 — inside the
// 7-14 day range this kind of window typically lands in) with no status
// change out of 'shipped', the order is auto-flipped to 'delivered' on
// the fan's behalf. This is a courtesy default, not a hard cutoff: a fan
// who actually never received it still has "Report an issue" on the
// order (routes/products.js my-purchases → messaging → refunds/disputes)
// available after auto-confirm exactly the same as after a manual
// confirm — auto-confirming does not, and must not, forfeit a dispute
// right the fan would otherwise have had.
//
// Same three-entry-point shape as services/holdRelease.js:
//   runAutoConfirmSweep()      — checks every stale 'shipped' PHYSICAL
//                                 order, auto-confirms each one. Used by
//                                 the scheduler.
//   startAutoConfirmScheduler() — call once from server.js on boot. Runs
//                                 runAutoConfirmSweep() immediately, then
//                                 on POLL_INTERVAL_MS.
//   stopAutoConfirmScheduler() — call from server.js's graceful shutdown.

const db = require('./db');
const messaging = require('./messaging');
const notifications = require('./notifications');
const notifier = require('./notifier');

// Configurable per deployment — a creator base skewed toward slower
// national postal services vs. same-city boda boda drop-offs might want
// this shorter or longer than the default.
const AUTO_CONFIRM_DAYS = Number(process.env.PHYSICAL_ORDER_AUTO_CONFIRM_DAYS) || 10;

// No need to poll every few minutes for a days-long window — checking a
// few times a day is more than enough resolution, and keeps this cheap
// to run for the life of the process. Matches the cadence style of
// services/kycQueueMonitor.js/services/withdrawalSlaMonitor.js (hourly-
// or-slower monitors) rather than the tight card-hold/payout-retry loops.
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

/**
 * Auto-confirms a single stale 'shipped' order. Mirrors the same
 * status-transition side effects as a creator-driven PATCH to 'delivered'
 * (routes/products.js) and a fan self-confirm (confirm-delivery route) —
 * messaging thread update, creator notification, fan email — so an
 * auto-confirmed order is indistinguishable in every downstream view from
 * one either side closed out manually, except for the wording explaining
 * WHY it moved.
 *
 * @param {object} order - a row from db.getStaleShippedPurchases()
 * @returns {Promise<boolean>} true if this order was actually confirmed
 */
async function autoConfirmOne(order) {
  try {
    const updated = await db.updatePurchaseFulfillment(order.purchaseId, { status: 'delivered' });

    const note = `No delivery confirmation or dispute within ${AUTO_CONFIRM_DAYS} days of shipping — this order was automatically marked as delivered. If it never actually arrived, use "Report an issue" on this order.`;

    messaging.postOrderUpdate({
      creatorUsername: order.creatorUsername,
      fanId: order.fanId,
      purchaseId: order.purchaseId,
      body: `Order auto-confirmed as delivered (${AUTO_CONFIRM_DAYS}+ days since shipped, no response). ${order.fanId ? 'If this didn\'t actually arrive, reply here or use "Report an issue" on the order.' : ''}`,
    }).catch(err => console.error('[messaging] postOrderUpdate (auto-confirm) error:', err.message));

    notifications.notify(order.creatorUsername, {
      type: 'product.auto_confirmed_delivery',
      title: 'Order auto-confirmed as delivered',
      body: `${order.productTitle} was automatically marked delivered — shipped ${AUTO_CONFIRM_DAYS}+ days ago with no fan confirmation or dispute.`,
      data: { purchaseId: order.purchaseId },
    }).catch(err => console.error('[notifications] notify (auto-confirm) error:', err.message));

    if (order.fanId) {
      notifications.notifyFan(order.fanId, {
        type: 'product.auto_confirmed_delivery',
        title: 'Order marked as delivered',
        body: `${order.productTitle} from @${order.creatorUsername} was automatically marked delivered. Didn't arrive? Use "Report an issue" on this order.`,
        data: { purchaseId: order.purchaseId },
      }).catch(err => console.error('[notifications] notifyFan (auto-confirm) error:', err.message));
    }

    notifier.sendShippingUpdateEmail({
      payerEmail: updated.payerEmail,
      productTitle: order.productTitle,
      creatorUsername: order.creatorUsername,
      status: 'delivered',
      trackingCarrier: updated.trackingCarrier,
      trackingNumber: updated.trackingNumber,
      customBody: note,
    }).catch(err => console.error('[notifier] sendShippingUpdateEmail (auto-confirm) error:', err.message));

    console.log(`[physicalOrderAutoConfirm] Auto-confirmed order ${order.purchaseId} for @${order.creatorUsername} (shipped ${AUTO_CONFIRM_DAYS}+ days ago, no response).`);
    return true;
  } catch (err) {
    // Never let one bad row break the sweep for every other stale order —
    // same posture as holdRelease.js releaseOne()'s per-tx try/catch.
    console.warn(`[physicalOrderAutoConfirm] Failed to auto-confirm ${order.purchaseId}: ${err.message}`);
    return false;
  }
}

/**
 * Checks every PHYSICAL order stuck in 'shipped' past the auto-confirm
 * window and confirms it. Safe to call repeatedly — an order that's
 * already moved out of 'shipped' (by either the fan, the creator, or a
 * prior sweep) simply won't be returned by db.getStaleShippedPurchases()
 * again.
 *
 * @param {number} [days] - override the configured window (used by tests)
 * @returns {Promise<{ confirmedCount: number }>}
 */
async function runAutoConfirmSweep(days = AUTO_CONFIRM_DAYS) {
  const stale = await db.getStaleShippedPurchases(days);
  let confirmedCount = 0;

  for (const order of stale) {
    const confirmed = await autoConfirmOne(order);
    if (confirmed) confirmedCount++;
  }

  if (confirmedCount > 0) {
    console.log(`[physicalOrderAutoConfirm] Sweep complete — auto-confirmed ${confirmedCount} stale order(s).`);
  }

  return { confirmedCount };
}

let intervalHandle = null;

/**
 * Starts an in-process interval that calls runAutoConfirmSweep()
 * periodically. Call once from server.js on boot. Runs once immediately
 * so orders that matured while the server was down aren't stuck waiting
 * for the first interval tick.
 */
function startAutoConfirmScheduler(intervalMs = DEFAULT_INTERVAL_MS) {
  runAutoConfirmSweep().catch(err =>
    console.error('[physicalOrderAutoConfirm] Initial sweep failed:', err.message)
  );

  intervalHandle = setInterval(() => {
    runAutoConfirmSweep().catch(err =>
      console.error('[physicalOrderAutoConfirm] Scheduled sweep failed:', err.message)
    );
  }, intervalMs);

  console.log(`[physicalOrderAutoConfirm] Scheduler started — checking every ${Math.round(intervalMs / 3600000)} hour(s) for orders shipped ${AUTO_CONFIRM_DAYS}+ days ago with no confirmation.`);
  return intervalHandle;
}

function stopAutoConfirmScheduler() {
  if (intervalHandle) clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  runAutoConfirmSweep,
  startAutoConfirmScheduler,
  stopAutoConfirmScheduler,
};
