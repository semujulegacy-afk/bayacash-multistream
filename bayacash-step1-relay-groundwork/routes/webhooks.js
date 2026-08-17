// routes/webhooks.js
//
// Real payment confirmations arrive here — NOT through the /process-tip response.
// req.rawBody is set by the global bodyParser in server.js so signature engines
// get the exact bytes the provider signed. Do NOT add express.json() here again.

const express = require('express');
const crypto  = require('crypto');
const Decimal = require('decimal.js');
const { v4: uuidv4 } = require('uuid');
const router  = express.Router();

const db                    = require('../services/db');
const pawapayProvider       = require('../services/providers/pawapay');
const mercadopagoProvider   = require('../services/providers/mercadopago');
const xenditProvider        = require('../services/providers/xendit');
const nowpaymentsProvider   = require('../services/providers/nowpayments');
const dojahProvider         = require('../services/providers/dojah');
const { reconcileFee }       = require('../services/feeEngine');
const { sendFanReceipt, sendCreatorAlert, sendPayoutFailureAlert, sendOpsAlert, sendSubscriptionPaymentFailedEmail } = require('../services/notifier');
const { dispatchEvent: dispatchWebhookEvent } = require('../services/creatorWebhooks');
const push = require('../services/pushNotifications');
const notifications = require('../services/notifications');
const fanFollows = require('../services/fanFollows');
const alertBus               = require('../services/alertBus');
const digitalProducts        = require('../services/digitalProducts');
const messaging               = require('../services/messaging');
// Only used for its exported applyWidgetKycResult() helper (see the /dojah
// handler below) — routes/payouts.js does not require this file back, so
// there's no circular dependency.
const payoutsRoutes          = require('./payouts');

// Wraps async handlers so DB or provider errors reach the global error handler
const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ── Ledger ────────────────────────────────────────────────────────────────────

// Hold period config — matches Twitch's model:
//   Cards (Stripe)                      → 15 days (highest chargeback risk)
//   Local rails (mobile money, Pix,    →  7 days (lower risk, settlement
//     Xendit, Paystack, PawaPay)           buffer before auto-pay fires)
const HOLD_DAYS = {
  CARD:  15, // Stripe — full chargeback window
  LOCAL:  7, // Mobile money, Pix, Xendit, Paystack, PawaPay — settlement buffer
};

/**
 * Returns the hold type for a transaction.
 *   'CARD'  — 15-day hold, chargeback risk
 *   'LOCAL' —  7-day hold, settlement buffer
 */
function getHoldType(tx) {
  const provider = (tx.providerName || tx.provider || '').toLowerCase();
  const method   = (tx.paymentMethod || '').toUpperCase();

  // Card rails — highest chargeback risk — 15 day hold
  if (provider === 'stripe') return 'CARD';

  // Local payment rails — 7 day settlement buffer
  if (['pawapay', 'paystack', 'mercadopago', 'xendit'].includes(provider)) return 'LOCAL';

  // Crypto — blockchain transactions are irreversible; no chargeback risk.
  // Crypto tips bypass the hold system entirely and credit instantly.
  // The 12%/88% split happens atomically in creditCryptoTip() below.
  if (provider === 'nowpayments') return 'CRYPTO';

  // Default — treat unknown providers as local rail
  return 'LOCAL';
}

function isCardRailTx(tx) {
  return getHoldType(tx) === 'CARD';
}

/**
 * Credits a creator's balance exactly once via held balance.
 *
 * Uses db.claimTransactionForCredit() — an atomic `UPDATE ... WHERE
 * credited = false` — as the single gate on "has this been credited yet?".
 * A plain SELECT-then-branch-in-JS (the old approach) is a TOCTOU race:
 * two concurrent deliveries of the same webhook event (explicitly expected
 * behavior for these providers) can both read credited=false and both
 * proceed. The atomic UPDATE means only one caller can ever win the claim;
 * everyone else gets null back and returns immediately, no balance touched.
 * db.adjustCreatorBalance()'s SELECT...FOR UPDATE row-lock remains a second
 * layer of protection against concurrent mutation of the creator row itself.
 *
 * IMPORTANT: an initial status check happens first (cheap, no mutation);
 * the actual "was this already credited" decision is made entirely by
 * whether claimTransactionForCredit() returns a row.
 *
 * ALL tips enter heldBalance first:
 *   CARD  → 15 days (chargeback window)
 *   LOCAL →  7 days (settlement buffer)
 * holdRelease.js auto-pays the creator once the hold matures.
 *
 * CO-STREAM SPLIT TIPS: if this transaction has a split_group_id (see
 * schema_costream_split_tip_migration.sql), after crediting IT this also
 * mirrors the confirmation onto its sibling row(s) and credits them too —
 * each sibling gets its own hold period, balance credit, creator alert,
 * leaderboard entry, and overlay event, exactly like any ordinary tip.
 * `opts.sendReceipt: false` suppresses the fan receipt on the recursive
 * sibling call so a fan who split-tipped two creators gets exactly one
 * email, not two.
 */
async function creditCreatorIfNeeded(txId, actualNetworkFee = null, opts = {}) {
  const { sendReceipt = true } = opts;
  const tx = await db.getTransaction(txId);
  if (!tx) {
    console.warn(`[ledger] Transaction ${txId} not found.`);
    return;
  }
  if (tx.status !== 'success' || tx.credited) return;

  // Atomic claim — only one concurrent caller for this txId gets a row back.
  const claimed = await db.claimTransactionForCredit(txId);
  if (!claimed) {
    console.log(`[ledger] tx ${txId} already claimed for credit by another call — skipping.`);
    return;
  }

  const creator = await db.getCreator(tx.creator);
  if (!creator) {
    console.error(`[ledger] Creator @${tx.creator} not found for tx ${txId}`);
    return;
  }

  let actualFeeForReceipt = null;

  if (actualNetworkFee !== null) {
    const rec = reconcileFee(tx.networkFee || '0', actualNetworkFee);
    actualFeeForReceipt = rec.actualFee;
    if (rec.overcharged) {
      console.warn(
        `[ledger] Fee overcharge on ${txId}: quoted ${tx.networkFee}, ` +
        `actual ${rec.actualFee} (Δ ${rec.variance})`
      );
    }
  }

  const holdType = getHoldType(tx);
  const holdDays = HOLD_DAYS[holdType];

  const releaseAt = new Date(Date.now() + holdDays * 24 * 60 * 60 * 1000).toISOString();
  await db.updateTransaction(txId, {
    holdReleaseAt: releaseAt,
    held:          true,
    holdType,
  });
  await db.adjustCreatorBalance(creator.username, { heldBalance: `+${tx.creatorReceives}` });

  console.log(
    `[ledger] Held ${tx.creatorReceives} ${tx.currency} for @${creator.username} ` +
    `(${holdType} rail, ${holdDays} days, releases ${releaseAt}, tx: ${txId})`
  );

  const freshCreator = await db.getCreator(creator.username);
  const isCardRail   = isCardRailTx(tx);

  // Digital product fulfillment — no-op for every ordinary tip/gift
  // (fulfillPurchase() returns null immediately when tx.productId is
  // null). Run BEFORE the receipt below so the download link is already
  // known and goes out in the SAME email as everything else — not a
  // second, separate receipt. Wrapped so a fulfillment hiccup (e.g.
  // storage misconfigured) can never roll back or block the real money
  // that already moved. If this throws, the purchase transaction is
  // still credited/paid; a support agent can re-trigger fulfillment
  // manually from the admin panel using the same idempotent
  // db.createDigitalProductPurchase().
  let productFulfillment = null;
  if (tx.productId) {
    try {
      productFulfillment = await digitalProducts.fulfillPurchase(tx);
      if (productFulfillment) {
        console.log(`[digitalProducts] Fulfilled ${tx.productId} for tx ${txId} — purchase ${productFulfillment.purchase.purchaseId}`);
        if (productFulfillment.purchase.fanId) {
          notifications.notifyFan(productFulfillment.purchase.fanId, productFulfillment.isPhysical ? {
            type: 'product.ordered',
            title: 'Order received',
            body: `Your order for ${productFulfillment.product.title} is confirmed — @${creator.username} will ship it soon.`,
            data: { purchaseId: productFulfillment.purchase.purchaseId, productId: tx.productId },
          } : {
            type: 'product.purchased',
            title: 'Your download is ready',
            body: `${productFulfillment.product.title} is ready to download.`,
            data: { downloadUrl: productFulfillment.downloadUrl, productId: tx.productId },
          }).catch(err => console.error('[notifications] notifyFan (product) error:', err.message));
        }
        // PHYSICAL only — this is the one place a creator can see the
        // shipping address a fan just paid to have something sent to. No
        // in-app notification center entry exists for "new order" the way
        // tip.received does below (that fires unconditionally for every
        // credited tx, including this one) — the order itself shows up in
        // GET /api/products/manage/orders, which is the actual queue.
        if (productFulfillment.isPhysical) {
          console.log(`[digitalProducts] New PHYSICAL order ${productFulfillment.purchase.purchaseId} for @${creator.username} — ${productFulfillment.product.title}`);

          // Auto-opens the creator/fan messaging thread (or reuses it) and
          // drops the order into it as a system message, tagged with this
          // purchaseId — see services/messaging.js#postOrderUpdate. This is
          // what gives the fan and creator a place to sort out delivery
          // details (landmark, gate code, which bodaboda rider to expect)
          // from the moment the order exists, without either side having
          // to remember to "start a conversation" first. Best-effort, same
          // as every other notification fired off this webhook — never
          // allowed to affect the payment/fulfillment that already
          // succeeded above.
          if (productFulfillment.purchase.fanId) {
            messaging.postOrderUpdate({
              creatorUsername: creator.username,
              fanId: productFulfillment.purchase.fanId,
              purchaseId: productFulfillment.purchase.purchaseId,
              body: `New order: ${productFulfillment.product.title}. Use this chat to work out delivery details (landmark, gate code, preferred drop-off time) with @${creator.username} — they'll post shipping updates here too.`,
            }).catch(err => console.error('[messaging] postOrderUpdate (order placed) error:', err.message));
          }
        }
      }
    } catch (err) {
      console.error(`[digitalProducts] Fulfillment failed for tx ${txId} (product ${tx.productId}):`, err.message);
    }
  }

  // Suppressed for split-tip sibling rows (opts.sendReceipt: false, set by
  // the mirroring call at the bottom of this function) — the fan already
  // got one receipt for the single charge that created both rows.
  if (sendReceipt) {
    sendFanReceipt({
      payerEmail:      tx.payerEmail || null,
      totalCharged:    tx.totalCharged,
      tipAmount:       tx.tipAmount,
      networkFee:      actualFeeForReceipt || tx.networkFee,
      currency:        tx.currency,
      creatorUsername: creator.username,
      txId,
      // NULL for a plain tip/gift — populated for a product purchase, so
      // the fan gets one receipt with the download link included rather
      // than a generic "you tipped" email plus a separate purchase email.
      productName: productFulfillment ? productFulfillment.product.title : null,
      downloadUrl: productFulfillment ? productFulfillment.downloadUrl : null,
      // PHYSICAL only — tells sendFanReceipt to show a "we'll email
      // tracking once it ships" line instead of a download link, and to
      // echo the address back so the fan can catch a typo early.
      shippingAddress: productFulfillment && productFulfillment.isPhysical
        ? productFulfillment.purchase.shippingAddress
        : null,
      // Contactless proof-of-delivery PIN — see
      // schema_delivery_pin_migration.sql. This receipt is the fan's
      // PRIMARY way of learning their PIN (also visible later under "My
      // purchases"), so it has to go out now, not just once the order ships.
      deliveryPin: productFulfillment && productFulfillment.isPhysical
        ? productFulfillment.purchase.deliveryPin
        : null,
    }).catch(err => console.error('[notifier] sendFanReceipt error:', err.message));
  }

  sendCreatorAlert({
    creatorUsername:  creator.username,
    creatorEmail:     creator.email || null,
    creatorReceives:  tx.creatorReceives,
    currency:         tx.currency,
    txId,
    newBalance:       freshCreator.balance,
    held:             isCardRail,
    holdReleaseAt:    isCardRail ? releaseAt : null,
  }).catch(err => console.error('[notifier] sendCreatorAlert error:', err.message));

  // PHYSICAL purchases get their own "go ship this" alert instead of the
  // generic tip-received one below — the creator needs to know there's an
  // order sitting in GET /api/products/manage/orders, not just that money
  // moved. Every other tip/gift/digital-product purchase is unaffected.
  const isPhysicalOrder = !!(productFulfillment && productFulfillment.isPhysical);
  const pushTitle = isPhysicalOrder ? 'New order — ready to ship' : 'New tip received';
  const pushBody  = isPhysicalOrder
    ? `${productFulfillment.product.title} — pack it up and mark it shipped from your orders queue.`
    : `You received ${tx.creatorReceives} ${tx.currency}${tx.giftName ? ` (${tx.giftName})` : ''}.`;

  // Push notification — best-effort, no-op if the creator hasn't
  // subscribed or PUSH_VAPID keys aren't configured (see
  // services/pushNotifications.js). Layered alongside the email alert
  // above, never a replacement for it.
  push.sendPush(creator.username, {
    title: pushTitle,
    body:  pushBody,
    url:   isPhysicalOrder ? '/dashboard#orders' : '/dashboard',
  }).catch(err => console.error('[push] sendPush error:', err.message));

  // In-app notification center — the durable fallback view if the push
  // above was missed and the email above lands in spam (see
  // services/notifications.js). Never blocks the credit path above.
  notifications.notify(creator.username, {
    type: isPhysicalOrder ? 'product.order_received' : 'tip.received',
    title: pushTitle,
    body: pushBody,
    data: isPhysicalOrder
      ? { txId, purchaseId: productFulfillment.purchase.purchaseId }
      : { txId, amount: tx.creatorReceives, currency: tx.currency },
  });

  // Live on-stream alert — pops up on the OBS overlay if it's open right
  // now. publish() is a no-op if nobody's connected, so this is safe to
  // call unconditionally and never blocks/affects the credit above.
  alertBus.publish(creator.username, {
    type:     'tip',
    amount:   tx.tipAmount,
    currency: tx.currency,
    txId,
    // NULL for a plain custom-amount tip — populated when the fan sent
    // one of the gifts from services/giftCatalog.js. routes/overlay.js
    // can use this to render a gift-specific alert (e.g. "sent the
    // Phoenix!") instead of a generic tip amount.
    giftId:   tx.giftId   || null,
    giftName: tx.giftName || null,
  });

  // Tip goal progress — no-op if the creator doesn't have an active goal
  // (services/db.js incrementGoalProgress returns null in that case, never
  // throws for it). Uses tipAmount (the gross amount the fan tipped, in the
  // creator's own ledger currency), not creatorReceives, so the goal tracks
  // what fans actually contributed rather than the platform-fee-adjusted
  // net — matches how a goal is framed to fans ("help us raise $500").
  // Deliberately AFTER the balance credit and alert above, and wrapped so a
  // failure here can never roll back or block the real money that already
  // moved.
  try {
    const goal = await db.incrementGoalProgress(creator.username, tx.tipAmount);
    if (goal) {
      alertBus.publish(creator.username, {
        type:           'goal_progress',
        goalId:         goal.goalId,
        label:          goal.label,
        targetAmount:   goal.targetAmount,
        currentAmount:  goal.currentAmount,
        currency:       goal.currency,
        status:         goal.status, // 'active' or 'completed' — the widget shows a distinct state when it flips
      });
      if (goal.status === 'completed') {
        dispatchWebhookEvent(db, creator.username, 'goal.completed', {
          creatorUsername: creator.username,
          goalId:          goal.goalId,
          label:           goal.label,
          targetAmount:    goal.targetAmount,
          currency:        goal.currency,
        }).catch(err => console.error(`[creator-webhooks] goal.completed dispatch failed for @${creator.username}:`, err.message));

        // Fans following this creator get an in-app + push nudge too —
        // see services/fanFollows.js. Same isolation as the outbound
        // webhook dispatch just above: never allowed to affect the tip
        // credit that already happened.
        fanFollows.notifyFollowersOfGoalReached(creator.username, {
          goalId:       goal.goalId,
          label:        goal.label,
          targetAmount: goal.targetAmount,
          currency:     goal.currency,
        }).catch(err => console.error(`[fanFollows] Goal-reached notification fan-out failed for @${creator.username}:`, err.message));
      }
    }
  } catch (err) {
    console.error(`[goals] Failed to update goal progress for @${creator.username} (tx: ${txId}):`, err.message);
  }

  // Outbound creator webhooks — no-op if the creator hasn't configured one
  // (services/creatorWebhooks.js dispatchEvent handles that internally and
  // never throws). Deliberately placed after everything above so a broken
  // creator-controlled endpoint can never affect the real money movement,
  // hold accounting, or in-app alerts that already happened.
  dispatchWebhookEvent(db, creator.username, 'tip.received', {
    creatorUsername: creator.username,
    amount:          tx.tipAmount,
    currency:        tx.currency,
    txId,
    giftId:          tx.giftId   || null,
    giftName:        tx.giftName || null,
  }).catch(err => console.error(`[creator-webhooks] dispatch failed for @${creator.username}:`, err.message));

  // Co-stream split-tip sibling mirroring — no-op for every ordinary tip
  // (splitGroupId is only ever set by routes/checkout.js's
  // /co/:slug/process-tip). This row (txId) just finished crediting
  // normally above; now mirror that same confirmation onto its sibling
  // row(s) so the other creator gets credited too. Each sibling runs
  // through this exact function again — its own hold period, its own
  // balance credit (its own creatorReceives, already split at quote time —
  // see feeEngine.js splitInboundQuote), its own creator alert, its own
  // overlay event, its own goal progress — with sendReceipt:false so the
  // fan doesn't get a second receipt for one payment.
  //
  // Recursion is safe from double-crediting: the sibling call re-enters
  // this function from the top, where `tx.status !== 'success' ||
  // tx.credited` and the atomic claimTransactionForCredit() gate apply
  // exactly as they do for a top-level webhook call — so even if this ever
  // raced with the sibling's own webhook delivery (it shouldn't; only row
  // A talks to a provider), only one caller could ever win the credit.
  if (tx.splitGroupId) {
    const siblings = await db.getSplitSiblings(tx.splitGroupId, txId);
    for (const sibling of siblings) {
      if (sibling.status !== 'success') {
        await db.updateTransaction(sibling.transactionId, {
          status:      'success',
          providerRef: tx.providerRef,
        });
      }
      try {
        await creditCreatorIfNeeded(sibling.transactionId, null, { sendReceipt: false });
      } catch (err) {
        // A sibling failing to credit must never unwind the row that DID
        // succeed above — that creator's money already moved. Log loudly;
        // services/reconciliation.js's sweep and the admin transaction
        // view both surface a stuck 'pending' split row for manual review.
        console.error(`[ledger] Failed to credit split sibling ${sibling.transactionId} (of ${txId}):`, err.message);
      }
    }
  }
}

// ── Signature Verifiers ───────────────────────────────────────────────────────

function verifyPaystackSignature(rawBody, signature) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    // Buffer.from throws if signature has a different byte length than expected
    // (e.g. malformed/truncated header) — that's just an invalid signature.
    return false;
  }
}

function verifyStripeSignature(rawBody, header) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !header) return false;
  const parts = Object.fromEntries(
    header.split(',').map(p => {
      const idx = p.indexOf('=');
      return [p.slice(0, idx), p.slice(idx + 1)];
    })
  );
  const timestamp = parts['t'];
  const signature = parts['v1'];
  if (!timestamp || !signature) return false;
  // Reject payloads older than 5 minutes — replay attack protection
  if (Math.abs(Date.now() / 1000 - parseInt(timestamp, 10)) > 300) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}


function verifyMercadoPagoSignature(req) {
  const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (!secret) return false;
  const xSignature = req.headers['x-signature'];
  const xRequestId = req.headers['x-request-id'];
  const dataId = req.body?.data?.id;
  if (!xSignature || !xRequestId || !dataId) return false;
  const parts = Object.fromEntries(
    xSignature.split(',').map(p => {
      const idx = p.indexOf('=');
      return [p.slice(0, idx).trim(), p.slice(idx + 1).trim()];
    })
  );
  const ts = parts['ts'];
  const v1 = parts['v1'];
  if (!ts || !v1) return false;
  const signed = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const expected = crypto.createHmac('sha256', secret).update(signed).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
  } catch {
    return false;
  }
}

/**
 * Verify Xendit webhook callback token.
 * Xendit sends a plain token in the x-callback-token header.
 * This is NOT an HMAC — it's a static secret set in the Xendit dashboard.
 */
function verifyXenditToken(token) {
  const secret = process.env.XENDIT_WEBHOOK_TOKEN;
  if (!secret || !token) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(token));
  } catch {
    return false;
  }
}

/**
 * Verify PawaPay webhook signature.
 *
 * PawaPay signs each webhook request using HMAC-SHA256.
 * The signature is sent in the "X-PawaPay-Signature" header as a hex string.
 *
 * PawaPay signs: timestamp + "." + rawBody
 * The timestamp is in the "X-PawaPay-Timestamp" header (Unix seconds as string).
 *
 * Docs: https://docs.pawapay.io/webhooks#verifying-webhook-signatures
 */
function verifyPawaPaySignature(rawBody, signatureHeader, timestampHeader) {
  const secret = process.env.PAWAPAY_WEBHOOK_SECRET;
  if (!secret || !signatureHeader || !timestampHeader) return false;

  // Replay attack protection — reject payloads older than 5 minutes
  const nowSecs = Math.floor(Date.now() / 1000);
  const msgSecs = parseInt(timestampHeader, 10);
  if (isNaN(msgSecs) || Math.abs(nowSecs - msgSecs) > 300) return false;

  const signed   = `${timestampHeader}.${rawBody}`;
  const expected = crypto.createHmac('sha256', secret).update(signed).digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(signatureHeader, 'hex')
    );
  } catch {
    // Buffer.from throws if signatureHeader contains non-hex chars or wrong length
    return false;
  }
}

// ── Webhook Handlers ──────────────────────────────────────────────────────────

// ── Paystack — charge.success ─────────────────────────────────────────────────
router.post('/paystack', asyncHandler(async (req, res) => {
  const signature = req.headers['x-paystack-signature'];
  if (!signature || !verifyPaystackSignature(req.rawBody, signature)) {
    console.warn('[webhook/paystack] Invalid signature — rejected');
    return res.sendStatus(401);
  }

  const event     = req.body;
  const reference = event?.data?.reference;

  if (event?.event === 'charge.success' && reference) {
    const tx = await db.getTransaction(reference);
    if (!tx || tx.credited) return res.sendStatus(200);

    await db.updateTransaction(reference, { status: 'success' });

    // Paystack reports fees in kobo/pesewas (smallest unit) — divide by 100
    const rawFees = event?.data?.fees;
    const actualNetworkFee = rawFees != null
      ? new Decimal(rawFees).dividedBy(100).toFixed(2)
      : null;

    await creditCreatorIfNeeded(reference, actualNetworkFee);
  }

  // Fan disputed/charged back a card payment via Paystack. Same clawback
  // pattern as the Stripe handler above — claw back from held balance if
  // the hold hasn't released yet, otherwise from withdrawable balance
  // (allowed to go negative, recovered from future tips).
  //
  // NOTE ON PAYLOAD SHAPE: Paystack's public docs describe the event types
  // (charge.dispute.create fires when a dispute is logged; charge.dispute.remind
  // every 4h until resolved; charge.dispute.resolve when settled) but do not
  // publish a full sample payload for charge.dispute.create. The reference
  // lookup below tries every field name Paystack is known to nest a
  // transaction reference under elsewhere in their API (transaction.reference,
  // a flat transaction_reference, or a top-level reference) — but this has
  // NOT been confirmed against a real dispute payload. Before relying on
  // this in production, trigger a test-mode dispute from the Paystack
  // dashboard and confirm which field actually carries the reference; adjust
  // the fallbacks below if needed. Until then, an unresolvable dispute logs
  // loudly and requires manual reconciliation — it never fails silently.
  if (event?.event === 'charge.dispute.create') {
    const dispute = event?.data || {};
    const disputeReference =
      dispute.transaction?.reference ||
      dispute.transaction_reference ||
      dispute.reference ||
      null;

    let tx = disputeReference ? await db.getTransaction(disputeReference) : null;
    if (!tx && dispute.transaction?.id) {
      tx = await db.getTransactionByProviderRef(String(dispute.transaction.id));
    }

    if (!tx) {
      console.warn(
        `[webhook/paystack] Dispute for unresolvable transaction — ` +
        `reference=${disputeReference || 'none'}. ` +
        `Cannot claw back automatically — manual reconciliation required. ` +
        `Raw dispute payload: ${JSON.stringify(dispute).slice(0, 500)}`
      );
      return res.sendStatus(200);
    }

    const txId = tx.transactionId;

    // Same idempotency guard as the Stripe handler — Paystack also retries
    // webhook delivery (every 3 min for the first 4 tries, then hourly for
    // 72h on non-2xx), and additionally sends charge.dispute.remind every 4h
    // for the SAME dispute while unresolved. Only one delivery may proceed.
    const claimedTx = await db.claimTransactionForDispute(txId);
    if (!claimedTx) {
      console.log(`[dispute] Already processed — skipping duplicate delivery (tx: ${txId})`);
      return res.sendStatus(200);
    }

    const clawback  = claimedTx.creatorReceives || '0';
    const stillHeld = claimedTx.held && !claimedTx.holdReleased;
    const clawedBackFrom = stillHeld ? 'held_balance' : 'withdrawable_balance';

    try {
      if (stillHeld) {
        await db.adjustCreatorBalance(claimedTx.creator, { heldBalance: `-${clawback}` });
        console.warn(
          `[dispute] Clawed back ${clawback} ${claimedTx.currency} from @${claimedTx.creator}'s ` +
          `HELD balance via Paystack dispute (tx: ${txId})`
        );
      } else {
        await db.adjustCreatorBalance(claimedTx.creator, {
          balance: `-${clawback}`,
          allowNegative: true,
        });
        console.warn(
          `[dispute] Clawed back ${clawback} ${claimedTx.currency} from @${claimedTx.creator}'s ` +
          `WITHDRAWABLE balance via Paystack dispute (tx: ${txId}) — may go negative, recovered from future tips.`
        );
      }
    } catch (err) {
      console.error(`[dispute] Paystack clawback failed for ${txId} (status already marked disputed — manual reconciliation required):`, err.message);
    }

    // Surface this dispute in the admin queue (GET /api/admin/disputes)
    // regardless of whether the clawback itself succeeded — an admin needs
    // to see it either way. Best-effort: a failure here must never mask
    // the clawback outcome above, so it's logged and alerted, not thrown.
    try {
      await db.insertDispute({
        transactionId:     txId,
        creatorUsername:   claimedTx.creator,
        provider:          'paystack',
        providerDisputeId: dispute.id ? String(dispute.id) : null,
        reason:            dispute.category || dispute.reason || null,
        amountAtRisk:      clawback,
        currency:          claimedTx.currency,
        clawedBackFrom,
        respondBy:         dispute.dueAt || dispute.due_at || null,
      });

      notifications.notify(claimedTx.creator, {
        type: 'dispute.opened',
        title: 'A payment dispute was opened',
        body: `A fan's bank disputed a tip (tx ${txId}); ${clawback} ${claimedTx.currency} was held back pending review.`,
        data: { transactionId: txId, amountAtRisk: clawback, currency: claimedTx.currency },
      });
    } catch (err) {
      console.error(`[dispute] Failed to record dispute_queue row for ${txId}:`, err.message);
      await sendOpsAlert(
        'Dispute queue write failed',
        `tx ${txId}, creator @${claimedTx.creator}, provider=paystack — the clawback itself ` +
        `already ran independently of this; only the admin-facing dispute queue entry is ` +
        `missing. DB error: ${err.message}`
      );
    }
  }

  res.sendStatus(200);
}));

// ── PawaPay — deposit completed/failed ───────────────────────────────────────
//
// PawaPay sends webhook events for both deposits (collections) and payouts.
// We use separate sub-paths so server.js can register them individually,
// but a single handler is fine since we discriminate on the event body.
//
// PawaPay webhook verification uses HMAC-SHA256 (see verifyPawaPaySignature).
// Fails CLOSED, not open, if PAWAPAY_WEBHOOK_SECRET isn't configured — same
// as every other provider verifier in this file (verifyPaystackSignature,
// verifyStripeSignature, verifyMercadoPagoSignature, verifyXenditToken all
// reject rather than process an unsigned request). This used to warn and
// process anyway when the secret was missing, which meant anyone could POST
// a fake "COMPLETED" deposit webhook and get arbitrary mobile-money credit
// for any creator. server.js's startup check already requires
// PAWAPAY_WEBHOOK_SECRET whenever NODE_ENV=production, so this should never
// actually be reached there — this closes the gap for whatever runs this
// module outside that guarantee (e.g. local dev without the env var set).
//
// Docs: https://docs.pawapay.io/webhooks

router.post('/pawapay/deposit', asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-pawapay-signature'];
  const timestampHeader = req.headers['x-pawapay-timestamp'];

  if (!process.env.PAWAPAY_WEBHOOK_SECRET) {
    console.error(
      '[webhook/pawapay] PAWAPAY_WEBHOOK_SECRET is not set — rejecting all deposit ' +
      'webhooks until it is configured. Mobile money tip credits will not be processed until this is set.'
    );
    return res.sendStatus(401);
  }

  if (!verifyPawaPaySignature(req.rawBody, signatureHeader, timestampHeader)) {
    console.warn('[webhook/pawapay] Invalid HMAC signature — rejected');
    return res.sendStatus(401);
  }

  const event = req.body;

  // PawaPay deposit webhook body:
  // { depositId, status: 'COMPLETED'|'FAILED', amount, currency,
  //   correspondent, payer, metadata: [{fieldName,fieldValue},...], ... }

  const depositId = event?.depositId;
  const rawStatus = event?.status;

  if (!depositId) {
    console.warn('[webhook/pawapay] Deposit webhook missing depositId');
    return res.sendStatus(400);
  }

  // Recover BayaCash txId from PawaPay metadata
  const txId = extractMetadataValue(event?.metadata, 'txId')
    || `tx_${depositId}`; // fallback: depositId was derived from txId with "tx_" stripped

  try {
    const tx = await db.getTransaction(txId);
    if (!tx || tx.credited) return res.sendStatus(200);

    const normalizedStatus = pawapayProvider.normalizePawaPayStatus(rawStatus);

    if (normalizedStatus === 'success') {
      await db.updateTransaction(txId, {
        status:      'success',
        providerRef: depositId,
      });

      // PawaPay does not report network fees in the webhook —
      // we quoted the fee upfront (stored in tx.networkFee) so pass null
      // to creditCreatorIfNeeded and use the quoted fee.
      await creditCreatorIfNeeded(txId, null);

    } else if (normalizedStatus === 'failed') {
      await db.updateTransaction(txId, {
        status:      'failed',
        providerRef: depositId,
      });
      console.warn(
        `[webhook/pawapay] Deposit FAILED — depositId: ${depositId}, txId: ${txId}, ` +
        `reason: ${event?.failureReason?.failureCode || 'unknown'}`
      );
    } else {
      // Still CREATED / pending — PawaPay may send intermediate updates
      console.log(`[webhook/pawapay] Deposit still pending — depositId: ${depositId}`);
    }
  } catch (err) {
    console.error('[webhook/pawapay] Deposit handler error:', err.message);
    const isTransient = !err.response || err.response?.status >= 500;
    return res.sendStatus(isTransient ? 500 : 200);
  }

  // Always return 200 — PawaPay retries on non-2xx for up to 24 hours
  res.sendStatus(200);
}));

// ── PawaPay — payout completed/failed ────────────────────────────────────────
// Fails CLOSED if PAWAPAY_WEBHOOK_SECRET isn't configured — same fix as the
// deposit webhook above, and for the same reason: an unsigned "FAILED"
// payout webhook here would trigger an automatic balance restoration
// (see the FAILED branch below), so this endpoint needs the same guarantee.
router.post('/pawapay/payout', asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-pawapay-signature'];
  const timestampHeader = req.headers['x-pawapay-timestamp'];

  if (!process.env.PAWAPAY_WEBHOOK_SECRET) {
    console.error(
      '[webhook/pawapay/payout] PAWAPAY_WEBHOOK_SECRET is not set — rejecting all payout webhooks until it is configured.'
    );
    return res.sendStatus(401);
  }

  if (!verifyPawaPaySignature(req.rawBody, signatureHeader, timestampHeader)) {
    console.warn('[webhook/pawapay/payout] Invalid HMAC signature — rejected');
    return res.sendStatus(401);
  }

  const event = req.body;

  // PawaPay payout webhook body mirrors the deposit structure:
  // { payoutId, status: 'COMPLETED'|'FAILED', amount, currency, ... }

  const pawaPayPayoutId = event?.payoutId;
  const rawStatus       = event?.status;

  if (!pawaPayPayoutId) {
    console.warn('[webhook/pawapay/payout] Payout webhook missing payoutId');
    return res.sendStatus(400);
  }

  // payoutId in DB has "wd_" prefix; PawaPay payoutId has it stripped
  const dbPayoutId = `wd_${pawaPayPayoutId}`;
  const payoutIdFromMeta = extractMetadataValue(event?.metadata, 'payoutId');
  const resolvedPayoutId = payoutIdFromMeta || dbPayoutId;

  try {
    const normalizedStatus = pawapayProvider.normalizePawaPayStatus(rawStatus);

    // IDEMPOTENCY GUARD: read the transaction's status BEFORE
    // db.updateWithdrawal() below overwrites it. PawaPay uses at-least-once
    // webhook delivery (and our own signature check allows redelivery within
    // its 5-minute replay window), so this same 'failed' event can arrive
    // more than once. Every other credit/refund path in this file guards
    // against exactly this (tx.credited, ledger_applied, tx.status !==
    // 'pending') — without an equivalent guard here, a redelivered 'failed'
    // webhook would call adjustCreatorBalance(+amount) a second time for a
    // withdrawal that only actually failed once, double-crediting the creator.
    const preUpdateTx = await db.getTransaction(resolvedPayoutId);
    const alreadyProcessedFailure = preUpdateTx?.status === 'failed';

    // Update the withdrawal record in DB
    // db.updateWithdrawal() must exist in your db service — it updates
    // the withdrawals table row identified by withdrawalId.
    if (typeof db.updateWithdrawal === 'function') {
      await db.updateWithdrawal(resolvedPayoutId, {
        status:    normalizedStatus === 'success' ? 'success' : normalizedStatus,
        reference: pawaPayPayoutId,
      });
    }

    if (normalizedStatus === 'failed') {
      const failureCode = event?.failureReason?.failureCode || 'unknown';
      console.error(
        `[webhook/pawapay/payout] Payout FAILED — payoutId: ${pawaPayPayoutId}, ` +
        `reason: ${failureCode}`
      );

      if (alreadyProcessedFailure) {
        console.log(
          `[webhook/pawapay/payout] Duplicate FAILED webhook for ${pawaPayPayoutId} ` +
          `(txId: ${resolvedPayoutId}) — balance already restored by a previous delivery. Skipping refund.`
        );
      } else {
        // Look up the creator so we can notify them their withdrawal failed
        // and their balance has been restored. We restore balance first (done
        // by services/payouts.js before calling disburseFunds), then notify.
        try {
          const tx = preUpdateTx;
          if (tx) {
            const creator = await db.getCreator(tx.creator);
            // Restore balance — the payout was debited before disburseFunds was
            // called. Since the network confirms failure via this webhook, refund now.
            await db.adjustCreatorBalance(tx.creator, { balance: `+${tx.withdrawAmount || tx.creatorReceives || '0'}` });
            console.log(`[webhook/pawapay/payout] Balance restored for @${tx.creator} after failed payout ${pawaPayPayoutId}`);

            sendPayoutFailureAlert({
              creatorUsername: tx.creator,
              creatorEmail:    creator?.email || null,
              amount:          tx.withdrawAmount || tx.creatorReceives,
              currency:        tx.currency,
              txId:            resolvedPayoutId,
              reason:          failureCode,
            }).catch(err => console.error('[notifier] sendPayoutFailureAlert error:', err.message));

            notifications.notify(tx.creator, {
              type: 'payout.failed',
              title: 'Payout failed — funds restored',
              body: `Your withdrawal of ${tx.withdrawAmount || tx.creatorReceives} ${tx.currency} failed (${failureCode}). The funds have been restored to your balance.`,
              data: { txId: resolvedPayoutId, reason: failureCode },
            });
          }
        } catch (notifyErr) {
          console.error('[webhook/pawapay/payout] Error restoring balance / notifying creator:', notifyErr.message);
        }
      }
    } else if (normalizedStatus === 'success') {
      console.log(`[webhook/pawapay/payout] Payout confirmed — payoutId: ${pawaPayPayoutId}`);
    }
  } catch (err) {
    console.error('[webhook/pawapay/payout] Handler error:', err.message);
    const isTransient = !err.response || err.response?.status >= 500;
    return res.sendStatus(isTransient ? 500 : 200);
  }

  res.sendStatus(200);
}));

// ── Stripe — payment_intent.succeeded + charge.dispute.created ───────────────
router.post('/stripe', asyncHandler(async (req, res) => {
  const header = req.headers['stripe-signature'];
  if (!header || !verifyStripeSignature(req.rawBody, header)) {
    console.warn('[webhook/stripe] Invalid signature — rejected');
    return res.sendStatus(401);
  }

  const event = req.body;

  if (event?.type === 'payment_intent.succeeded') {
    const txId = event?.data?.object?.metadata?.txId;
    if (txId) {
      const tx = await db.getTransaction(txId);
      if (!tx || tx.credited) return res.sendStatus(200);

      await db.updateTransaction(txId, { status: 'success' });

      // Stripe reports fees in cents
      const stripeFee = event?.data?.object?.charges?.data?.[0]
        ?.balance_transaction?.fee;
      const actualNetworkFee = stripeFee != null
        ? new Decimal(stripeFee).dividedBy(100).toFixed(2)
        : null;

      await creditCreatorIfNeeded(txId, actualNetworkFee);
    }
  }

  // ── Recurring/subscription tips (services/subscriptions.js) ────────────────
  // See schema_subscriptions_migration.sql for the table shapes and the
  // "fee split computed once, reused every period" design this relies on.

  // Fan finished entering card details on the Stripe Checkout page — this is
  // what actually starts the subscription (Stripe Checkout in
  // mode:'subscription' creates the underlying Subscription + Customer at
  // this point, not before).
  if (event?.type === 'checkout.session.completed' && event?.data?.object?.mode === 'subscription') {
    const session = event.data.object;

    // ── Multistream platform subscription (services/platformSubscriptions.js) ──
    // Creator-to-BayaCash billing, not a fan recurring tip — distinguished
    // by metadata.type since both use the same Stripe event/mode. Handled
    // and returned here so the fan-subscription logic below (which expects
    // client_reference_id to be a sub_xxx fan-subscription ID) never runs
    // against a platform-subscription session.
    if (session.metadata?.type === 'platform_subscription') {
      const creatorUsername = session.metadata?.creatorUsername;
      if (!creatorUsername) {
        console.warn('[webhook/stripe] platform_subscription checkout.session.completed with no creatorUsername — cannot link back.');
        return res.sendStatus(200);
      }
      await db.activatePlatformSubscription(creatorUsername, {
        providerCustomerId: session.customer,
        providerSubscriptionId: session.subscription,
      });
      console.log(`[webhook/stripe] Multistream subscription activated for @${creatorUsername} (Stripe sub: ${session.subscription})`);
      notifications.notify(creatorUsername, {
        type: 'platform_subscription.activated',
        title: 'Multistream is active',
        body: 'Your BayaCash Multistream subscription is active — you can now configure relay destinations and go live to all of them at once.',
        data: {},
      });
      return res.sendStatus(200);
    }

    const subscriptionId = session.client_reference_id || session.metadata?.subscriptionId;
    if (!subscriptionId) {
      console.warn('[webhook/stripe] checkout.session.completed (subscription) with no subscriptionId — cannot link back.');
      return res.sendStatus(200);
    }
    const sub = await db.getSubscriptionById(subscriptionId);
    if (!sub) {
      console.warn(`[webhook/stripe] checkout.session.completed for unknown subscription ${subscriptionId}`);
      return res.sendStatus(200);
    }
    await db.activateSubscription(subscriptionId, {
      providerCustomerId: session.customer,
      providerSubscriptionId: session.subscription,
    });
    console.log(`[webhook/stripe] Subscription ${subscriptionId} activated for @${sub.creatorUsername} (Stripe sub: ${session.subscription})`);
  }

  // A recurring charge succeeded — every period after the first (the first
  // invoice is typically paid as part of checkout.session.completed itself,
  // but Stripe still fires invoice.paid for it too; addSubscriptionCharge's
  // stripe_invoice_id UNIQUE constraint means that's harmless even if this
  // fires before or after the checkout.session.completed handler above —
  // creditCreatorIfNeeded() only needs a transaction row to exist, not an
  // active subscription row).
  if (event?.type === 'invoice.paid') {
    const invoice = event.data.object;
    const providerSubscriptionId = invoice.subscription;
    if (!providerSubscriptionId) return res.sendStatus(200); // one-off invoice, not ours

    // ── Multistream platform subscription renewal ───────────────────────────
    // No transactions/ledger row here — unlike a fan subscription charge,
    // this is BayaCash's own revenue, not money passing through to a
    // creator, so there's nothing to credit. Just roll the period forward
    // and clear any prior past_due state, same recovery path a fan
    // subscription's failed-then-retried card takes below.
    const platformSub = await db.getPlatformSubscriptionByProviderId(providerSubscriptionId);
    if (platformSub) {
      await db.updatePlatformSubscriptionStatus(providerSubscriptionId, {
        status: 'active',
        currentPeriodEnd: invoice.lines?.data?.[0]?.period?.end
          ? new Date(invoice.lines.data[0].period.end * 1000).toISOString()
          : null,
      });
      console.log(`[webhook/stripe] Multistream subscription renewed (Stripe sub: ${providerSubscriptionId}).`);
      return res.sendStatus(200);
    }

    const sub = await db.getSubscriptionByProviderId(providerSubscriptionId);
    if (!sub) {
      console.warn(`[webhook/stripe] invoice.paid for unknown Stripe subscription ${providerSubscriptionId}`);
      return res.sendStatus(200);
    }

    const txId = `tx_${uuidv4()}`;
    const stripeFee = invoice.charge?.balance_transaction?.fee;
    const actualNetworkFee = stripeFee != null ? new Decimal(stripeFee).dividedBy(100).toFixed(2) : null;

    try {
      await db.addTransaction({
        transactionId: txId,
        type: 'tip',
        idempotencyKey: `sub-invoice-${invoice.id}`, // Stripe invoice IDs are unique — doubles as our webhook-redelivery guard
        creator: sub.creatorUsername,
        currency: sub.currency,
        tipAmount: sub.tipAmount,
        networkFee: sub.networkFee,
        totalCharged: sub.totalCharge,
        platformFee: sub.platformFee,
        creatorReceives: sub.creatorReceives,
        payerEmail: sub.fanEmail,
        payerName: sub.fanName,
        paymentMethod: 'CARD',
        provider: 'stripe',
        providerRef: invoice.payment_intent || invoice.charge || null,
        status: 'success',
        credited: false,
      });
    } catch (err) {
      if (err.isIdempotencyConflict) {
        console.log(`[webhook/stripe] Duplicate invoice.paid delivery for ${invoice.id} — already recorded.`);
        return res.sendStatus(200);
      }
      throw err;
    }

    await db.addSubscriptionCharge({
      subscriptionRowId: sub.id,
      transactionId: txId,
      stripeInvoiceId: invoice.id,
      status: 'success',
    });

    // Clears any prior past_due state and rolls the period forward — same
    // recovery path a failed-then-retried card takes.
    await db.updateSubscriptionStatus(providerSubscriptionId, {
      status: 'active',
      currentPeriodEnd: invoice.lines?.data?.[0]?.period?.end
        ? new Date(invoice.lines.data[0].period.end * 1000).toISOString()
        : null,
    });

    // Reuses the exact same credit/hold/receipt/overlay-alert/goal-progress
    // path a one-off tip goes through — a recurring charge is a tip in
    // every way that matters once it's landed.
    await creditCreatorIfNeeded(txId, actualNetworkFee);
  }

  // A recurring charge failed. Stripe will retry automatically (Smart
  // Retries) before eventually giving up and firing
  // customer.subscription.deleted — mark past_due now so the creator
  // dashboard reflects it immediately rather than waiting for that.
  if (event?.type === 'invoice.payment_failed') {
    const invoice = event.data.object;
    const providerSubscriptionId = invoice.subscription;
    if (!providerSubscriptionId) return res.sendStatus(200);

    // ── Multistream platform subscription payment failure ───────────────────
    // Cuts relay access immediately (getRelayFanoutStatus only reports
    // active:true for status === 'active') — no grace period, same
    // no-grace-period stance the migration's header comment documents for
    // past_due. Stripe will keep retrying (Smart Retries) and invoice.paid
    // above recovers this automatically if a retry succeeds.
    const platformSub = await db.getPlatformSubscriptionByProviderId(providerSubscriptionId);
    if (platformSub) {
      await db.updatePlatformSubscriptionStatus(providerSubscriptionId, { status: 'past_due' });
      sendOpsAlert(
        'Multistream subscription payment failed',
        `Platform subscription for @${platformSub.creatorUsername} — invoice ${invoice.id} failed. Stripe will retry automatically. Relay access is suspended until it recovers.`
      ).catch(err => console.error('[notifier] sendOpsAlert error:', err.message));
      notifications.notify(platformSub.creatorUsername, {
        type: 'platform_subscription.payment_failed',
        title: 'Multistream payment failed',
        body: invoice.next_payment_attempt
          ? 'Your Multistream payment failed — relay access is paused until it succeeds. Stripe will retry automatically.'
          : "Your Multistream payment failed and Stripe won't retry again — relay access is paused. Resubscribe to restore it.",
        data: {},
      });
      return res.sendStatus(200);
    }

    const sub = await db.getSubscriptionByProviderId(providerSubscriptionId);
    if (!sub) return res.sendStatus(200);

    await db.addSubscriptionCharge({
      subscriptionRowId: sub.id,
      transactionId: null,
      stripeInvoiceId: invoice.id,
      status: 'failed',
    });
    await db.updateSubscriptionStatus(providerSubscriptionId, { status: 'past_due' });

    sendOpsAlert(
      'Recurring tip payment failed',
      `Subscription ${sub.subscriptionId} (@${sub.creatorUsername}, fan ${sub.fanEmail}) — invoice ${invoice.id} failed. Stripe will retry automatically.`
    ).catch(err => console.error('[notifier] sendOpsAlert error:', err.message));

    // Tell the creator too, in-app — every other balance-affecting event
    // (tip.received, payout.failed, kyc.decision) already fires notify();
    // this one didn't, so a creator only found out by opening the dashboard
    // and noticing the past_due badge themselves.
    notifications.notify(sub.creatorUsername, {
      type: 'subscription.payment_failed',
      title: 'A recurring tip payment failed',
      body: invoice.next_payment_attempt
        ? `A fan's recurring tip of ${sub.totalCharge} ${(sub.currency || '').toUpperCase()} failed to renew. Stripe will retry automatically.`
        : `A fan's recurring tip of ${sub.totalCharge} ${(sub.currency || '').toUpperCase()} failed to renew and Stripe won't retry again.`,
      data: { subscriptionId: sub.subscriptionId, amount: sub.totalCharge, currency: sub.currency },
    });

    // Tell the fan too — previously this was internal-only, so a fan whose
    // card declined had no idea until Stripe eventually gave up retrying and
    // the subscription vanished out from under them.
    sendSubscriptionPaymentFailedEmail({
      fanEmail: sub.fanEmail,
      creatorUsername: sub.creatorUsername,
      amount: sub.totalCharge,
      currency: sub.currency,
      nextRetryAt: invoice.next_payment_attempt || null,
    }).catch(err => console.error('[notifier] sendSubscriptionPaymentFailedEmail error:', err.message));
  }

  // Stripe gave up retrying (or the creator cancelled) — multistream final
  // status flip. Independent of the fan-subscription block right below:
  // Stripe subscription IDs are globally unique, so this only ever
  // matches a platform_subscriptions row, never a fan one.
  if (event?.type === 'customer.subscription.deleted') {
    const stripeSub = event.data.object;
    const platformSub = await db.getPlatformSubscriptionByProviderId(stripeSub.id);
    if (platformSub) {
      await db.updatePlatformSubscriptionStatus(stripeSub.id, {
        status: 'cancelled',
        cancelledAt: new Date().toISOString(),
      });
      console.log(`[webhook/stripe] Multistream subscription (@${platformSub.creatorUsername}) cancelled.`);
      notifications.notify(platformSub.creatorUsername, {
        type: 'platform_subscription.cancelled',
        title: 'Multistream ended',
        body: 'Your BayaCash Multistream subscription has ended — relay access is now paused. You can resubscribe any time.',
        data: {},
      });
    }
  }

  // Stripe gave up retrying (or the fan/creator cancelled) — final status flip.
  if (event?.type === 'customer.subscription.deleted') {
    const stripeSub = event.data.object;
    const sub = await db.getSubscriptionByProviderId(stripeSub.id);
    if (sub) {
      await db.updateSubscriptionStatus(stripeSub.id, {
        status: 'cancelled',
        cancelledAt: new Date().toISOString(),
      });
      console.log(`[webhook/stripe] Subscription ${sub.subscriptionId} (@${sub.creatorUsername}) cancelled.`);

      // Only worth a nudge if it wasn't already a deliberate cancel-at-period-end
      // the creator or fan chose — but Stripe doesn't distinguish that here, and
      // a "your recurring tip ended" notice is harmless either way, so always send it.
      notifications.notify(sub.creatorUsername, {
        type: 'subscription.cancelled',
        title: 'A recurring tip subscription ended',
        body: `A fan's ${sub.totalCharge} ${(sub.currency || '').toUpperCase()} recurring tip subscription has been cancelled.`,
        data: { subscriptionId: sub.subscriptionId },
      });
    }
  }

  // Fan disputed/charged back a card payment. Claw back the creator's share.
  // From heldBalance if hold hasn't released (most common case), otherwise
  // from withdrawable balance (can go negative; recovered from future tips).
  if (event?.type === 'charge.dispute.created') {
    const dispute = event?.data?.object || {};

    // IMPORTANT: a charge.dispute.created event's data.object is a Dispute,
    // NOT a PaymentIntent. Stripe never copies our PaymentIntent metadata
    // onto the Dispute, and dispute.payment_intent / dispute.charge are
    // plain string IDs here (not expanded objects) — so
    // dispute.payment_intent.metadata.txId is always undefined. Reading
    // metadata off the dispute object doesn't work; we resolve the
    // transaction the same way routes/checkout.js identifies it elsewhere:
    // by matching providerRef (the Stripe PaymentIntent ID we stored at
    // checkout time) against dispute.payment_intent, falling back to
    // dispute.charge.
    //
    // dispute.metadata is checked first only as a courtesy in case a future
    // integration ever sets it directly on the dispute — it's not populated
    // by default and should not be relied on.
    const metaTxId = dispute.metadata?.txId || null;

    let tx = metaTxId ? await db.getTransaction(metaTxId) : null;
    if (!tx && dispute.payment_intent) {
      tx = await db.getTransactionByProviderRef(String(dispute.payment_intent));
    }
    if (!tx && dispute.charge) {
      tx = await db.getTransactionByProviderRef(String(dispute.charge));
    }

    if (!tx) {
      console.warn(
        `[webhook/stripe] Dispute for unresolvable transaction — ` +
        `payment_intent=${dispute.payment_intent || 'none'} charge=${dispute.charge || 'none'}. ` +
        `Cannot claw back automatically — manual reconciliation required.`
      );
      return res.sendStatus(200);
    }

    const txId = tx.transactionId;

    // IDEMPOTENCY GUARD: Stripe uses at-least-once webhook delivery and can
    // redeliver a dispute event (timeout, manual redelivery from the
    // dashboard). Every other credit path in this file guards against
    // exactly this shape of race with an atomic claim (claimTransactionForCredit,
    // the PawaPay pre-update status read, etc.) — this does the same via a
    // single conditional UPDATE (`WHERE status != 'disputed'`) so that only
    // one of two concurrent deliveries can ever proceed to claw back the
    // balance. A null return means some other delivery already claimed and
    // processed this dispute; skip out rather than clawing back twice.
    const claimedTx = await db.claimTransactionForDispute(txId);
    if (!claimedTx) {
      console.log(`[dispute] Already processed — skipping duplicate delivery (tx: ${txId})`);
      return res.sendStatus(200);
    }

    const clawback  = claimedTx.creatorReceives || '0';
    const stillHeld = claimedTx.held && !claimedTx.holdReleased;
    const clawedBackFrom = stillHeld ? 'held_balance' : 'withdrawable_balance';

    try {
      if (stillHeld) {
        await db.adjustCreatorBalance(claimedTx.creator, { heldBalance: `-${clawback}` });
        console.warn(
          `[dispute] Clawed back ${clawback} ${claimedTx.currency} from @${claimedTx.creator}'s ` +
          `HELD balance (tx: ${txId})`
        );
      } else {
        // Deliberately allow balance to go negative — recovered from future
        // tips. Uses the same row-locked SELECT...FOR UPDATE path as every
        // other balance mutation (via allowNegative), instead of an
        // unlocked getCreator()->saveCreator() read-modify-write, which
        // could silently clobber a concurrent tip credit landing in the
        // window between the read and the write.
        await db.adjustCreatorBalance(claimedTx.creator, {
          balance: `-${clawback}`,
          allowNegative: true,
        });
        console.warn(
          `[dispute] Clawed back ${clawback} ${claimedTx.currency} from @${claimedTx.creator}'s ` +
          `WITHDRAWABLE balance (tx: ${txId}) — may go negative, recovered from future tips.`
        );
      }
    } catch (err) {
      // Note: status is already 'disputed' at this point (the claim above
      // already committed it). If the balance mutation itself fails, the
      // transaction is correctly flagged as disputed but not yet clawed
      // back — this is surfaced loudly so it's caught by log monitoring
      // and reconciled manually, rather than silently retried (a retry
      // here would re-run against an already-'disputed' row and, absent
      // the guard above, do nothing — manual reconciliation is required).
      console.error(`[dispute] Clawback failed for ${txId} (status already marked disputed — manual reconciliation required):`, err.message);
      await sendOpsAlert(
        'Dispute clawback failed — manual reconciliation required',
        `tx ${txId}, creator @${claimedTx.creator}, ${clawback} ${claimedTx.currency} ` +
        `(${stillHeld ? 'held' : 'withdrawable'} balance) — status is already 'disputed' but the ` +
        `balance mutation threw: ${err.message}`
      );
    }

    // Surface this dispute in the admin queue (GET /api/admin/disputes)
    // regardless of whether the clawback itself succeeded above — an admin
    // needs to see it either way. Best-effort, same rationale as the
    // Paystack handler: never let this write mask the clawback outcome.
    try {
      await db.insertDispute({
        transactionId:     txId,
        creatorUsername:   claimedTx.creator,
        provider:          'stripe',
        providerDisputeId: dispute.id || null,
        reason:            dispute.reason || null,
        amountAtRisk:      clawback,
        currency:          claimedTx.currency,
        clawedBackFrom,
        respondBy:         dispute.evidence_details?.due_by
          ? new Date(dispute.evidence_details.due_by * 1000) // Stripe sends unix seconds
          : null,
      });

      notifications.notify(claimedTx.creator, {
        type: 'dispute.opened',
        title: 'A payment dispute was opened',
        body: `A fan's bank disputed a tip (tx ${txId}); ${clawback} ${claimedTx.currency} was held back pending review.`,
        data: { transactionId: txId, amountAtRisk: clawback, currency: claimedTx.currency },
      });
    } catch (err) {
      console.error(`[dispute] Failed to record dispute_queue row for ${txId}:`, err.message);
      await sendOpsAlert(
        'Dispute queue write failed',
        `tx ${txId}, creator @${claimedTx.creator}, provider=stripe — the clawback itself ` +
        `already ran independently of this; only the admin-facing dispute queue entry is ` +
        `missing. DB error: ${err.message}`
      );
    }
  }

  res.sendStatus(200);
}));


// ── Mercado Pago — payment confirmed ─────────────────────────────────────────
router.post('/mercadopago', asyncHandler(async (req, res) => {
  if (!verifyMercadoPagoSignature(req)) {
    console.warn('[webhook/mercadopago] Invalid signature — rejected');
    return res.sendStatus(401);
  }

  const { type, data } = req.body || {};
  if (type === 'payment' && data?.id) {
    try {
      const verification = await mercadopagoProvider.verify(data.id);
      const txId = verification?.raw?.external_reference;

      if (!txId) {
        console.warn(`[webhook/mercadopago] No external_reference on payment ${data.id}`);
        return res.sendStatus(200);
      }

      const tx = await db.getTransaction(txId);
      if (!tx || tx.credited) return res.sendStatus(200);

      if (verification.status === 'success') {
        await db.updateTransaction(txId, { status: 'success', providerRef: String(data.id) });

        const feeDetails = verification?.raw?.fee_details;
        const actualNetworkFee = Array.isArray(feeDetails) && feeDetails[0]?.amount != null
          ? new Decimal(feeDetails[0].amount).toFixed(2)
          : null;

        await creditCreatorIfNeeded(txId, actualNetworkFee);
      } else {
        await db.updateTransaction(txId, { status: verification.status, providerRef: String(data.id) });
      }
    } catch (err) {
      console.error(`[webhook/mercadopago] Error verifying payment ${data.id}:`, err.message);
      const isTransient = !err.response || err.response?.status >= 500;
      return res.sendStatus(isTransient ? 500 : 200);
    }
  }

  res.sendStatus(200);
}));

// ── Xendit — Invoice paid / settled ──────────────────────────────────────────
//
// Xendit sends webhooks for multiple event types.
// We listen for: invoice.paid and invoice.settled
// The callback token is a static secret set in Xendit dashboard →
// Settings → Webhooks → Callback token
router.post('/xendit', asyncHandler(async (req, res) => {
  const token = req.headers['x-callback-token'];
  if (!verifyXenditToken(token)) {
    console.warn('[webhook/xendit] Invalid callback token — rejected');
    return res.sendStatus(401);
  }

  const event  = req.body;
  const isPaid = event?.status === 'PAID' || event?.status === 'SETTLED';

  if (isPaid) {
    const txId = event?.metadata?.txId || event?.external_id;

    if (!txId) {
      console.warn('[webhook/xendit] No txId found in metadata or external_id');
      return res.sendStatus(200);
    }

    const tx = await db.getTransaction(txId);
    if (!tx || tx.credited) return res.sendStatus(200);

    await db.updateTransaction(txId, {
      status:      'success',
      providerRef: event?.id,
    });

    const actualNetworkFee = event?.fees_paid_amount != null
      ? new Decimal(event.fees_paid_amount).toFixed(2)
      : null;

    await creditCreatorIfNeeded(txId, actualNetworkFee);
  }

  // Always return 200 — Xendit retries on non-2xx
  res.sendStatus(200);
}));


// ── NOWPayments — crypto payment confirmed (IPN webhook) ─────────────────────
//
// NOWPayments sends an IPN (Instant Payment Notification) POST request to
// /api/webhooks/nowpayments each time a payment status changes.
//
// We act only on status='finished' — that is when funds are confirmed in our
// NOWPayments account. All other statuses (confirming, sending, etc.) are
// logged but do not credit anyone.
//
// MONEY SPLIT — happens atomically in a single DB transaction:
//   actually_paid × 12%  →  platform_crypto_treasury[coin]   (BayaCash share)
//   actually_paid × 88%  →  creators.crypto_balances[coin]   (creator share)
//
// These two buckets never mix. The creator's fiat balance (creators.balance)
// is completely untouched — crypto earnings are always shown separately on
// the dashboard under crypto_balances.
//
// CREATOR WITHOUT A WALLET ADDRESS:
//   Tips still credit normally to creators.crypto_balances.
//   The creator just cannot withdraw until they set an address via
//   POST /api/payouts/crypto-address. No tips are held or returned.
//
// Docs: https://documenter.getpostman.com/view/7907941/2s93JusNJt#ipn-notifications

// ── NOWPayments — payout (creator crypto withdrawal) status ──────────────────
//
// Separate from the '/nowpayments' handler below, which only ever covers
// INBOUND tips. This one reports what actually happened to an OUTBOUND
// crypto withdrawal created by services/providers/nowpayments.js disburse()
// — without it, a payout that comes back CREATING at request time (which is
// every payout, since NOWPayments 2FA is on by default — see disburse()'s
// comments) never gets a final answer: not confirmed as sent, not refunded
// if it's rejected. This is what closes that loop.
//
// Payload shape (same for the create-payout response and this webhook):
//   { id, batch_withdrawal_id, status, currency, amount, address,
//     extra_id, fee, hash, ... }
// `id` is the INDIVIDUAL withdrawal id — same value disburse() stores as
// providerRef — not the batch id.
router.post('/nowpayments/payout', asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-nowpayments-sig'];

  if (!nowpaymentsProvider.verifyWebhookSignature(req.rawBody, signatureHeader)) {
    console.warn('[webhook/nowpayments/payout] Invalid HMAC-SHA512 signature — rejected');
    return res.sendStatus(401);
  }

  const event         = req.body;
  const individualId  = event?.id != null ? String(event.id) : null;
  const rawStatus     = (event?.status || '').toUpperCase();

  if (!individualId) {
    console.warn('[webhook/nowpayments/payout] Payout webhook missing id');
    return res.sendStatus(400);
  }

  console.log(`[webhook/nowpayments/payout] id=${individualId} status=${rawStatus}`);

  // Non-final statuses (CREATING, WAITING, PROCESSING, SENDING) — nothing
  // to do yet; wait for the next update.
  if (!['FINISHED', 'FAILED', 'REJECTED'].includes(rawStatus)) {
    return res.sendStatus(200);
  }

  try {
    const tx = await db.getTransactionByProviderRef(individualId);
    if (!tx) {
      console.error(
        `[webhook/nowpayments/payout] Cannot find withdrawal transaction for payout id=${individualId} — ` +
        `manual reconciliation required.`
      );
      return res.sendStatus(200);
    }

    // Idempotency guard — NOWPayments may redeliver, and this same terminal
    // status could already have been applied (e.g. reconciliation caught it
    // first). Never refund/finalize twice.
    if (tx.status === 'success' || tx.status === 'failed') {
      console.log(`[webhook/nowpayments/payout] ${tx.transactionId} already ${tx.status} — skipping duplicate delivery.`);
      return res.sendStatus(200);
    }

    if (rawStatus === 'FINISHED') {
      await db.updateTransaction(tx.transactionId, { status: 'success' });
      console.log(`[webhook/nowpayments/payout] ${tx.transactionId} confirmed sent (${tx.withdrawAmount} ${tx.cryptoCoin}).`);
      return res.sendStatus(200);
    }

    // FAILED or REJECTED (includes the 2FA-not-verified-in-time auto-reject)
    // — the crypto was debited from the creator's balance up front in
    // routes/payouts.js /crypto-withdraw; refund it now that NOWPayments has
    // confirmed the send never went through.
    await db.refundCreatorCrypto(tx.creator, tx.cryptoCoin, tx.withdrawAmount);
    await db.updateTransaction(tx.transactionId, { status: 'failed' });
    console.warn(
      `[webhook/nowpayments/payout] ${tx.transactionId} ${rawStatus} — refunded ${tx.withdrawAmount} ${tx.cryptoCoin} to @${tx.creator}.`
    );

    const creator = await db.getCreator(tx.creator).catch(() => null);
    sendPayoutFailureAlert({
      creatorUsername: tx.creator,
      creatorEmail:    creator?.email || null,
      amount:          tx.withdrawAmount,
      currency:        tx.cryptoCoin,
      txId:            tx.transactionId,
      reason:          event?.error || `NOWPayments payout ${rawStatus.toLowerCase()} (likely 2FA not verified in time)`,
    }).catch(err => console.error('[notifier] sendPayoutFailureAlert error:', err.message));

    notifications.notify(tx.creator, {
      type: 'payout.failed',
      title: 'Crypto payout failed — funds restored',
      body: `Your withdrawal of ${tx.withdrawAmount} ${tx.cryptoCoin} failed. The funds have been restored to your balance.`,
      data: { txId: tx.transactionId, reason: rawStatus },
    });
  } catch (err) {
    console.error('[webhook/nowpayments/payout] Handler error:', err.message);
    const isTransient = !err.response || err.response?.status >= 500;
    return res.sendStatus(isTransient ? 500 : 200);
  }

  res.sendStatus(200);
}));

router.post('/nowpayments', asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-nowpayments-sig'];

  if (!nowpaymentsProvider.verifyWebhookSignature(req.rawBody, signatureHeader)) {
    console.warn('[webhook/nowpayments] Invalid HMAC-SHA512 signature — rejected');
    return res.sendStatus(401);
  }

  const event = req.body;

  // NOWPayments IPN payload fields we care about:
  //   payment_id       — their internal ID (matches providerRef / crypto_nowpayments_id)
  //   payment_status   — 'finished' means funds are in our account
  //   order_id         — our txId (set as order_id when we created the payment)
  //   actually_paid    — crypto the FAN sent, in the coin the FAN chose (pay_currency)
  //   pay_currency     — coin slug the fan paid in, e.g. 'btc'
  //   outcome_amount   — crypto BAYACASH actually received, after NOWPayments'
  //                      account-level auto-conversion (if enabled)
  //   outcome_currency — the coin BayaCash actually received it in
  //
  // IMPORTANT: outcome_currency/outcome_amount reflect what's REALLY sitting
  // in BayaCash's NOWPayments balance. If the account's "Outcome Wallet"
  // setting (NOWPayments Dashboard → Settings → Payments → Payment details)
  // is configured to auto-convert everything to one coin (e.g. USDT), a fan
  // paying in BTC will still show pay_currency:"btc" here — but the coin
  // that actually landed, and the amount, is in outcome_currency/outcome_amount.
  // Crediting off pay_currency/actually_paid in that case would credit the
  // wrong coin entirely — the ledger would claim BTC that was never really
  // received, while the real BTC-turned-USDT sits uncredited. We credit off
  // outcome_* whenever NOWPayments provides it, and only fall back to
  // pay_currency/actually_paid on older/sandbox payloads that omit it (in
  // which case the two are the same coin anyway, so it's a safe fallback).

  const nowpaymentsId  = event?.payment_id   ? String(event.payment_id) : null;
  const rawStatus      = event?.payment_status || '';
  const orderTxId      = event?.order_id       || null;  // our txId
  const actuallyPaid   = (event?.outcome_amount   != null ? String(event.outcome_amount)
                        :  event?.actually_paid   != null ? String(event.actually_paid)
                        :  null);
  const coin           = ((event?.outcome_currency || event?.pay_currency || '') + '').toLowerCase();

  if (!nowpaymentsId) {
    console.warn('[webhook/nowpayments] Missing payment_id in IPN payload');
    return res.sendStatus(400);
  }

  const normalizedStatus = nowpaymentsProvider.normalizeStatus(rawStatus);

  // Log every status change for audit trail — only act on 'finished'
  console.log(
    `[webhook/nowpayments] payment_id=${nowpaymentsId} status=${rawStatus} ` +
    `(${normalizedStatus}) coin=${coin} actually_paid=${actuallyPaid}`
  );

  // Non-final statuses — acknowledge but don't credit yet
  if (normalizedStatus === 'pending') {
    return res.sendStatus(200);
  }

  // Payment failed, refunded, or expired — mark in DB and stop
  if (normalizedStatus === 'failed') {
    // Find transaction by NOWPayments ID first, fall back to order_id
    const tx = orderTxId
      ? await db.getTransaction(orderTxId)
      : await db.getTransactionByNowpaymentsId(nowpaymentsId);

    if (tx && tx.status === 'pending') {
      await db.updateTransaction(tx.transactionId, { status: 'failed' });
      console.warn(
        `[webhook/nowpayments] Payment failed/expired — ` +
        `nowpaymentsId=${nowpaymentsId} txId=${tx.transactionId} status=${rawStatus}`
      );
    }
    return res.sendStatus(200);
  }

  // ── status = 'success' (finished/confirmed) ────────────────────────────────

  // Resolve the BayaCash transaction — try order_id first, then DB lookup
  let tx = null;
  if (orderTxId) {
    tx = await db.getTransaction(orderTxId);
  }
  if (!tx && nowpaymentsId) {
    tx = await db.getTransactionByNowpaymentsId(nowpaymentsId);
  }

  if (!tx) {
    console.error(
      `[webhook/nowpayments] Cannot find transaction — ` +
      `order_id=${orderTxId} payment_id=${nowpaymentsId}. ` +
      'This tip will NOT be credited. Manual reconciliation required.'
    );
    // Return 200 so NOWPayments stops retrying — we log it for manual review
    return res.sendStatus(200);
  }

  // Idempotency guard — if already credited, just acknowledge
  if (tx.credited) {
    console.log(`[webhook/nowpayments] Already credited — txId=${tx.transactionId}`);
    return res.sendStatus(200);
  }

  // Guard: we need the actual received amount to do the split
  if (!actuallyPaid || new Decimal(actuallyPaid).lte(0)) {
    console.error(
      `[webhook/nowpayments] actually_paid is zero or missing on a 'finished' event — ` +
      `txId=${tx.transactionId} payment_id=${nowpaymentsId}. Cannot credit.`
    );
    return res.sendStatus(200);
  }

  if (!coin) {
    console.error(
      `[webhook/nowpayments] pay_currency missing — txId=${tx.transactionId}. Cannot credit.`
    );
    return res.sendStatus(200);
  }

  try {
    // ── Compute the 12% / 88% split ─────────────────────────────────────────
    // Both amounts are in the same coin. No conversion. No rounding gap.
    const { platformFee, creatorAmount } = nowpaymentsProvider.splitCrypto(actuallyPaid);

    const creator = await db.getCreator(tx.creator);
    if (!creator) {
      console.error(`[webhook/nowpayments] Creator @${tx.creator} not found — cannot credit`);
      return res.sendStatus(200);
    }

    // ── Atomic claim + split + mark, all inside one row-locked DB tx ─────────
    // The earlier `if (tx.credited)` check above is a cheap pre-check, not
    // the actual guard — two concurrent deliveries of the same 'finished'
    // event could both pass it. creditCryptoSplitAndMarkTx() locks the
    // transaction row for the whole operation (SELECT...FOR UPDATE), so a
    // second concurrent caller blocks until the first commits and then
    // gets null back — no double split, no double credit.
    const result = await db.creditCryptoSplitAndMarkTx(tx.transactionId, {
      username: creator.username,
      coin,
      creatorAmount,
      platformFee,
      providerRef: nowpaymentsId,
      cryptoFields: {
        coin,
        amount:        actuallyPaid,
        platformFee,
        creatorAmount,
        nowpaymentsId,
      },
    });

    if (!result) {
      console.log(`[webhook/nowpayments] tx ${tx.transactionId} already credited by another call — skipping.`);
      return res.sendStatus(200);
    }

    console.log(
      `[webhook/nowpayments] CREDITED — txId=${tx.transactionId} coin=${coin} ` +
      `received=${actuallyPaid} creator=${creatorAmount} (88%) platform=${platformFee} (12%) ` +
      `@${creator.username} | platform_crypto_treasury updated`
    );

    // Notify creator — async, non-blocking; failure here never blocks the credit
    const freshCreator = await db.getCreator(creator.username);
    sendCreatorAlert({
      creatorUsername: creator.username,
      creatorEmail:    creator.email || null,
      // Show crypto amount, not fiat
      creatorReceives: `${creatorAmount} ${coin.toUpperCase()}`,
      currency:        coin.toUpperCase(),
      txId:            tx.transactionId,
      newBalance:      freshCreator.balance, // fiat balance unchanged
      held:            false,                // crypto has no hold
      holdReleaseAt:   null,
    }).catch(err => console.error('[notifier] sendCreatorAlert error:', err.message));

    notifications.notify(creator.username, {
      type: 'tip.received',
      title: 'New crypto tip received',
      body: `You received ${creatorAmount} ${coin.toUpperCase()}.`,
      data: { txId: tx.transactionId, amount: creatorAmount, currency: coin.toUpperCase() },
    });

    // Fan receipt — is_fee_paid_by_user is enabled on the NOWPayments invoice,
    // so the fan paid tx.networkFee on top of tx.tipAmount (quoted at checkout
    // time, in the creator's fiat currency). actuallyPaid is the crypto that
    // landed in our account and is what gets split 88/12 below.
    sendFanReceipt({
      payerEmail:      tx.payerEmail || null,
      totalCharged:    tx.totalCharged ? `${tx.totalCharged} ${tx.currency}` : `${actuallyPaid} ${coin.toUpperCase()}`,
      tipAmount:       tx.tipAmount ? `${tx.tipAmount} ${tx.currency}` : `${actuallyPaid} ${coin.toUpperCase()}`,
      networkFee:      tx.networkFee ? `${tx.networkFee} ${tx.currency}` : '0',
      currency:        coin.toUpperCase(),
      creatorUsername: creator.username,
      txId:            tx.transactionId,
    }).catch(err => console.error('[notifier] sendFanReceipt error:', err.message));

    // Live on-stream alert — crypto tips credit through this separate path
    // (not creditCreatorIfNeeded above), so they need their own publish call.
    // Mirrors the shape creditCreatorIfNeeded() publishes for every other
    // rail (type + giftId/giftName) — without these, a fan sending a
    // crypto GIFT lost the gift-specific alert/animation overlay.js renders
    // when giftId is present, falling back to a generic tip popup instead.
    // tx.giftId/tx.giftName are stored for crypto tips exactly the same way
    // as every other payment method (see routes/checkout.js
    // resolveTipAmount() → addTransaction), so this was purely a missing
    // field on the publish call, not a data-availability gap.
    alertBus.publish(creator.username, {
      type:     'tip',
      amount:   creatorAmount,
      currency: coin.toUpperCase(),
      txId:     tx.transactionId,
      giftId:   tx.giftId   || null,
      giftName: tx.giftName || null,
    });

  } catch (err) {
    console.error(
      `[webhook/nowpayments] Error processing credit for txId=${tx.transactionId}:`,
      err.message
    );
    // Return 500 so NOWPayments retries — the credited=true guard above
    // ensures a successful retry won't double-credit
    const isTransient = !err.response || err.response?.status >= 500;
    return res.sendStatus(isTransient ? 500 : 200);
  }

  res.sendStatus(200);
}));

// ── Dojah — eKYC widget verification result ────────────────────────────────────
//
// Not a payment webhook — this credits nothing. It carries the result of a
// creator's Dojah eKYC widget session (services/providers/dojah.js "eKYC
// WIDGET" section, routes/payouts.js GET /kyc/widget/config). Subscribed
// as service `kyc_widget` (Dojah dashboard or POST /api/v1/webhook/subscribe
// — see https://docs.dojah.io/docs/technical-reference/subscribe-to-service).
//
// Unlike the other handlers in this file, the payload has NO `entity`
// wrapper (Dojah's own docs call this out explicitly) — fields are at the
// top level, same shape returned by GET /api/v1/kyc/verification.
router.post('/dojah', asyncHandler(async (req, res) => {
  const signatureHeader = req.headers['x-dojah-signature'];

  if (!dojahProvider.verifyWidgetWebhookSignature(req.rawBody, signatureHeader)) {
    console.warn('[webhook/dojah] Invalid or missing x-dojah-signature — rejected');
    return res.sendStatus(401);
  }

  const check = dojahProvider.parseWidgetNotification(req.body || {});

  if (!check.referenceId) {
    console.warn('[webhook/dojah] Notification missing reference_id — ignored');
    return res.sendStatus(200); // ack — nothing we can do with it, no point retrying
  }

  const creator = await db.getCreatorByWidgetReferenceId(check.referenceId);
  if (!creator) {
    // Could be a stale reference from an abandoned/expired session, a
    // sandbox test event, or a reference this instance's DB doesn't know
    // about yet under a read replica lag — none of those are worth
    // retrying, so ack rather than 4xx/5xx (which would just cause Dojah
    // to keep redelivering something we can never resolve).
    console.warn(`[webhook/dojah] No creator found for reference_id=${check.referenceId} — ignored`);
    return res.sendStatus(200);
  }

  try {
    // Shares the exact same decision rule as GET /api/payouts/kyc/widget/status
    // — see applyWidgetKycResult()'s own comment in routes/payouts.js for
    // why that matters (both this webhook and that polling route can race
    // to resolve the same submission; db.reviewKyc()'s WHERE kyc_status =
    // 'pending' guard makes whichever runs first win and the other a no-op).
    await payoutsRoutes.applyWidgetKycResult(creator, check);
  } catch (err) {
    console.error(`[webhook/dojah] Failed to apply widget KYC result for @${creator.username}:`, err.message);
    return res.sendStatus(500); // let Dojah retry — this was our failure, not a bad payload
  }

  res.sendStatus(200);
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Extracts a named value from a PawaPay metadata array.
 * PawaPay metadata format: [{ fieldName: string, fieldValue: string }, ...]
 *
 * @param {Array|undefined} metadata
 * @param {string} fieldName
 * @returns {string|null}
 */
function extractMetadataValue(metadata, fieldName) {
  if (!Array.isArray(metadata)) return null;
  const entry = metadata.find(m => m.fieldName === fieldName);
  return entry?.fieldValue || null;
}

module.exports = router;
// Exposed for tests (tests/webhookSplitCredit.test.js) — router.js still
// exports the plain Express router as the default (unchanged for
// server.js's app.use('/api/webhooks', webhookRoutes)); this is just an
// extra property on that same function/object, which Express and every
// existing caller ignore.
module.exports.creditCreatorIfNeeded = creditCreatorIfNeeded;
