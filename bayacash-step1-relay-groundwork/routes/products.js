// routes/products.js
//
// Digital product sales — one-off paid downloads (music/beats with no
// streaming, no royalty split), digital merch, and video. Reuses the existing
// checkout/fee-split machinery entirely (see routes/checkout.js's
// resolveTipAmount productId branch) — this file only covers the catalog
// (creator CRUD + file upload), the public storefront listing, and file
// delivery after purchase. See schema_digital_products_migration.sql and
// services/digitalProducts.js for the rest of the design.

const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();

const db = require('../services/db');
const productFiles = require('../services/productFiles');
const digitalProducts = require('../services/digitalProducts');
const notifier = require('../services/notifier');
const notifications = require('../services/notifications');
const refunds = require('../services/refunds');
const messaging = require('../services/messaging');
const { validateUsername, sanitizeString } = require('../middleware/validate');
const { isValidAmount } = require('../services/feeEngine');
const verifyToken = require('../middleware/auth');
const fanAuth = require('../middleware/fanAuth');
const { optionalFanAuth } = fanAuth;

const asyncHandler = fn => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const MAX_TITLE_LEN = 120;
const MAX_DESCRIPTION_LEN = 1000;

// PHYSICAL is the odd one out here — no file, no S3, no download link.
// BayaCash processes the payment; the creator is the one who has to pack
// and ship the actual item. See schema_digital_product_physical_migration.sql.
const PRODUCT_TYPES = new Set(['MUSIC', 'MERCH', 'VIDEO', 'PHYSICAL']);
const FULFILLMENT_STATUSES = new Set(['pending', 'shipped', 'delivered', 'cancelled']);
const SHIP_COUNTRY_RE = /^[A-Z]{2}$/;

// Multer keeps the upload in memory (not disk) — files are streamed
// straight to S3 by services/productFiles.js, never written to this
// server's own disk. fileSize is capped at the largest of the type
// limits here; the per-type limit (MUSIC vs MERCH vs VIDEO) is enforced
// again inside the handler once we know which type this is.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Math.max(productFiles.MAX_MERCH_BYTES, productFiles.MAX_VIDEO_BYTES) },
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/:username — public storefront listing
// Query: ?type=MUSIC|MERCH|VIDEO (optional filter)
// Used by public/store.html and the routes/overlay.js product strip.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:username', validateUsername, asyncHandler(async (req, res) => {
  const creator = await db.getCreator(req.params.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }
  const type = PRODUCT_TYPES.has(req.query.type) ? req.query.type : undefined;
  const products = await digitalProducts.listStorefront(req.params.username, { type });
  return res.status(200).json({ success: true, products });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/manage/mine — creator's own catalog (incl. drafts/archived)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/manage/mine', verifyToken, asyncHandler(async (req, res) => {
  const products = await db.listDigitalProductsForCreator(req.user.username);
  return res.status(200).json({ success: true, products });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/products/manage — create a new product (starts in 'draft'
// status until POST /manage/:productId/file finishes the upload).
// Body: { type: 'MUSIC'|'MERCH'|'VIDEO', title, description?, price, currency, coverImageUrl? }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/manage', verifyToken, asyncHandler(async (req, res) => {
  const { type, price, currency, coverImageUrl } = req.body;
  const title = sanitizeString(req.body.title, MAX_TITLE_LEN);
  const description = sanitizeString(req.body.description, MAX_DESCRIPTION_LEN);

  if (!PRODUCT_TYPES.has(type)) {
    return res.status(400).json({ success: false, message: "type must be 'MUSIC', 'MERCH', 'VIDEO', or 'PHYSICAL'." });
  }
  if (!title) {
    return res.status(400).json({ success: false, message: 'title is required.' });
  }
  if (!isValidAmount(price)) {
    return res.status(400).json({ success: false, message: 'Invalid price.' });
  }
  if (!currency || typeof currency !== 'string') {
    return res.status(400).json({ success: false, message: 'currency is required.' });
  }

  // PHYSICAL-only fields — silently ignored (never sent to db.createDigitalProduct)
  // for every other type, same as the DB's own chk_shipping_fee_physical_only.
  let shippingFee = null, shipsFromCountry = null, processingNote = null;
  if (type === 'PHYSICAL') {
    if (req.body.shippingFee !== undefined && req.body.shippingFee !== null && req.body.shippingFee !== '') {
      if (!isValidAmount(req.body.shippingFee)) {
        return res.status(400).json({ success: false, message: 'Invalid shippingFee.' });
      }
      shippingFee = String(req.body.shippingFee);
    }
    if (req.body.shipsFromCountry) {
      const country = String(req.body.shipsFromCountry).trim().toUpperCase();
      if (!SHIP_COUNTRY_RE.test(country)) {
        return res.status(400).json({ success: false, message: 'shipsFromCountry must be a 2-letter country code.' });
      }
      shipsFromCountry = country;
    }
    processingNote = sanitizeString(req.body.processingNote, MAX_DESCRIPTION_LEN);
  }

  const productId = `prod_${uuidv4()}`;
  const product = await db.createDigitalProduct(req.user.username, {
    productId, type, title, description, price: String(price),
    currency: currency.toUpperCase(), coverImageUrl: coverImageUrl || null,
    shippingFee, shipsFromCountry, processingNote,
  });

  // PHYSICAL has no file to upload — POST /manage/:productId/file rejects
  // it outright (see below). A PHYSICAL product goes straight to 'active'
  // once it has a cover image, via PATCH /manage/:productId, same publish
  // gate every other type already has to clear.
  return res.status(201).json({ success: true, product });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/products/manage/:productId/file — upload the actual file.
// multipart/form-data, field name "file". For MUSIC and VIDEO, also
// generates a short preview clip server-side before the product goes
// 'active' — a fan never gets a chance to see a MUSIC/VIDEO listing with
// no preview.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/manage/:productId/file', verifyToken, upload.single('file'), asyncHandler(async (req, res) => {
  const product = await db.getDigitalProduct(req.params.productId);
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found.' });
  }
  if (product.creator !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your product.' });
  }
  if (product.type === 'PHYSICAL') {
    return res.status(400).json({
      success: false,
      message: 'Physical products have nothing to upload here — add a cover image and publish directly.',
    });
  }
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No file uploaded (expected field "file").' });
  }

  const maxBytes = product.type === 'MUSIC' ? productFiles.MAX_MUSIC_BYTES
    : product.type === 'VIDEO' ? productFiles.MAX_VIDEO_BYTES
    : productFiles.MAX_MERCH_BYTES;
  if (req.file.size > maxBytes) {
    return res.status(413).json({
      success: false,
      message: `File too large — max ${Math.round(maxBytes / (1024 * 1024))}MB for ${product.type}.`,
    });
  }

  let uploaded;
  try {
    uploaded = await productFiles.uploadFile({
      creatorUsername: req.user.username,
      productId: product.productId,
      buffer: req.file.buffer,
      fileName: req.file.originalname,
      contentType: req.file.mimetype,
    });
  } catch (err) {
    if (err.isStorageNotConfigured) {
      return res.status(503).json({ success: false, message: 'Product file storage is not configured yet — contact support.' });
    }
    throw err;
  }

  let previewKey = null;
  let previewDurationSeconds = null;
  if (product.type === 'MUSIC' || product.type === 'VIDEO') {
    try {
      const preview = product.type === 'MUSIC'
        ? await productFiles.generateAndUploadPreview({
            creatorUsername: req.user.username,
            productId: product.productId,
            buffer: req.file.buffer,
            fileName: req.file.originalname,
            durationSeconds: Number(req.body.previewDurationSeconds) || 18,
          })
        : await productFiles.generateAndUploadVideoPreview({
            creatorUsername: req.user.username,
            productId: product.productId,
            buffer: req.file.buffer,
            fileName: req.file.originalname,
            durationSeconds: Number(req.body.previewDurationSeconds) || 15,
          });
      previewKey = preview.key;
      previewDurationSeconds = preview.durationSeconds;
    } catch (err) {
      // Full file is already stored — don't leave the product stuck
      // half-uploaded over a preview-generation failure (e.g. a corrupt
      // audio/video file, ffmpeg hiccup). Log loudly; creator can re-upload.
      console.error(`[products] Preview generation failed for ${product.productId}:`, err.message);
      await productFiles.deleteFile(uploaded.key);
      return res.status(422).json({
        success: false,
        message: product.type === 'MUSIC'
          ? 'Could not read this as an audio file — please upload a valid audio track.'
          : 'Could not read this as a video file — please upload a valid video.',
      });
    }
  }

  const updated = await db.attachDigitalProductFile(product.productId, {
    fileKey: uploaded.key,
    fileName: req.file.originalname,
    fileSizeBytes: uploaded.sizeBytes,
    previewFileKey: previewKey,
    previewDurationSeconds,
  });

  return res.status(200).json({ success: true, product: updated });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/products/manage/:productId/cover — upload the product's cover
// image (the actual photo/artwork, not a symbol). multipart/form-data,
// field name "file". This is what shows on the storefront, checkout, and
// both the live overlay and its ?download=png twin — a product only falls
// back to a generic ♪/🛍️ glyph in those renderers if this was never set
// or the stored image becomes unreachable.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/manage/:productId/cover', verifyToken, upload.single('file'), asyncHandler(async (req, res) => {
  const product = await db.getDigitalProduct(req.params.productId);
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found.' });
  }
  if (product.creator !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your product.' });
  }
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'No image uploaded (expected field "file").' });
  }
  if (req.file.size > productFiles.MAX_COVER_BYTES) {
    return res.status(413).json({
      success: false,
      message: `Cover image too large — max ${Math.round(productFiles.MAX_COVER_BYTES / (1024 * 1024))}MB.`,
    });
  }

  let uploaded;
  try {
    uploaded = await productFiles.uploadCoverImage({
      creatorUsername: req.user.username,
      productId: product.productId,
      buffer: req.file.buffer,
      fileName: req.file.originalname,
      contentType: req.file.mimetype,
    });
  } catch (err) {
    if (err.isInvalidCoverType) {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (err.isStorageNotConfigured) {
      return res.status(503).json({ success: false, message: 'Product file storage is not configured yet — contact support.' });
    }
    throw err;
  }

  const updated = await db.updateDigitalProduct(product.productId, { coverImageUrl: uploaded.url });
  return res.status(200).json({ success: true, product: updated });
}));

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/products/manage/:productId — edit title/description/price/status
// ─────────────────────────────────────────────────────────────────────────────
router.patch('/manage/:productId', verifyToken, asyncHandler(async (req, res) => {
  const product = await db.getDigitalProduct(req.params.productId);
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found.' });
  }
  if (product.creator !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your product.' });
  }

  const { price, status, coverImageUrl } = req.body;
  if (price !== undefined && !isValidAmount(price)) {
    return res.status(400).json({ success: false, message: 'Invalid price.' });
  }
  if (status !== undefined && !['draft', 'active', 'archived'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Invalid status.' });
  }
  // A product only ever shows a generic symbol on the storefront/overlay
  // as a last-resort fallback for a broken image — never as the normal
  // state for something fans can actually buy. Block the one path that
  // would otherwise let that happen: publishing without real cover art.
  if (status === 'active' && !coverImageUrl && !product.coverImageUrl) {
    return res.status(400).json({ success: false, message: 'Upload a cover image before publishing this product.' });
  }

  // PHYSICAL-only fields — ignored for every other type (mirrors POST
  // /manage above and the DB's own chk_shipping_fee_physical_only).
  let shippingFee = null, shipsFromCountry = null, processingNote = null;
  if (product.type === 'PHYSICAL') {
    if (req.body.shippingFee !== undefined && req.body.shippingFee !== null && req.body.shippingFee !== '') {
      if (!isValidAmount(req.body.shippingFee)) {
        return res.status(400).json({ success: false, message: 'Invalid shippingFee.' });
      }
      shippingFee = String(req.body.shippingFee);
    }
    if (req.body.shipsFromCountry) {
      const country = String(req.body.shipsFromCountry).trim().toUpperCase();
      if (!SHIP_COUNTRY_RE.test(country)) {
        return res.status(400).json({ success: false, message: 'shipsFromCountry must be a 2-letter country code.' });
      }
      shipsFromCountry = country;
    }
    if (req.body.processingNote !== undefined) {
      processingNote = sanitizeString(req.body.processingNote, MAX_DESCRIPTION_LEN);
    }
  }

  const updated = await db.updateDigitalProduct(req.params.productId, {
    title: sanitizeString(req.body.title, MAX_TITLE_LEN),
    description: sanitizeString(req.body.description, MAX_DESCRIPTION_LEN),
    price: price !== undefined ? String(price) : null,
    coverImageUrl: coverImageUrl || null,
    status: status || null,
    shippingFee, shipsFromCountry, processingNote,
  });

  return res.status(200).json({ success: true, product: updated });
}));

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/products/manage/:productId
// ─────────────────────────────────────────────────────────────────────────────
router.delete('/manage/:productId', verifyToken, asyncHandler(async (req, res) => {
  const product = await db.getDigitalProduct(req.params.productId);
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found.' });
  }
  if (product.creator !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your product.' });
  }

  await productFiles.deleteFile(product.fileKey);
  await productFiles.deleteFile(product.previewFileKey);
  await db.deleteDigitalProduct(req.params.productId);

  return res.status(200).json({ success: true });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/download/:token — resolves a purchase's download token
// into a short-lived S3 URL and redirects. The token itself doesn't
// expire (a fan can come back later from "My purchases"), but each S3
// link handed out is 1-hour, so a leaked/forwarded link goes stale fast.
// No auth required — the token itself (32 random bytes) is the secret;
// same trust model as a Stripe receipt link or an unsubscribe link.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/download/:token', asyncHandler(async (req, res) => {
  // resolveDownload() already returns null for a PHYSICAL purchase (it has
  // no file_key — see chk_no_file_on_physical) — this 404 covers that case
  // too, same message as any other invalid/expired token.
  const result = await digitalProducts.resolveDownload(req.params.token);
  if (!result) {
    return res.status(404).json({ success: false, message: 'Download link not found or product unavailable.' });
  }
  return res.redirect(302, result.url);
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/manage/orders — a creator's PHYSICAL order queue.
// Query: ?status=pending|shipped|delivered|cancelled (optional filter,
// default: all statuses, newest first). This is the actual "handle
// shipping" screen — the shipping address a fan entered at checkout only
// ever surfaces here, never on the public storefront or anywhere else.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/manage/orders', verifyToken, asyncHandler(async (req, res) => {
  const status = req.query.status;
  if (status !== undefined && !FULFILLMENT_STATUSES.has(status)) {
    return res.status(400).json({ success: false, message: 'Invalid status filter.' });
  }
  const orders = await db.listOrdersForCreator(req.user.username, { status });
  // deliveryPin is fan-only (see schema_delivery_pin_migration.sql) — the
  // creator asks the fan for it verbally at drop-off, never reads it off
  // their own dashboard, or it stops proving anything.
  return res.status(200).json({ success: true, orders: orders.map(({ deliveryPin, ...o }) => o) });
}));

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/products/manage/orders/:purchaseId — mark an order shipped/
// delivered/cancelled, and/or attach tracking info. This is the ONLY way
// fulfillment status ever changes — BayaCash has no carrier integration to
// pull it from automatically, so it's entirely the creator's hand entering
// it here. Sends the fan a shipping-update email the moment status moves
// to 'shipped' or 'delivered' (not on 'cancelled' or a tracking-only edit —
// see the guard below).
// Body: { status?, trackingCarrier?, trackingNumber?, creatorNote?, deliveryPin? }
// deliveryPin is REQUIRED when status is 'delivered' on an order that has
// one (see schema_delivery_pin_migration.sql) — the fan reads it out to
// whoever is dropping the package off. Ignored for every other status.
// ─────────────────────────────────────────────────────────────────────────────
router.patch('/manage/orders/:purchaseId', verifyToken, asyncHandler(async (req, res) => {
  const order = await db.getPurchaseByPurchaseId(req.params.purchaseId);
  if (!order || order.productType !== 'PHYSICAL') {
    return res.status(404).json({ success: false, message: 'Order not found.' });
  }
  if (order.creatorUsername !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your order.' });
  }

  const { status, trackingCarrier, trackingNumber, creatorNote, deliveryPin } = req.body;
  if (status !== undefined && !FULFILLMENT_STATUSES.has(status)) {
    return res.status(400).json({ success: false, message: 'Invalid status.' });
  }

  const wasAlreadyInStatus = status && order.fulfillmentStatus === status;

  // Contactless proof-of-delivery PIN (Jumia-style) — see
  // schema_delivery_pin_migration.sql. The creator/rider only learns this
  // by asking the fan for it once the package is physically handed over,
  // so requiring a match here is the actual proof, not just a formality.
  // order.deliveryPin is NULL for any order created before this migration
  // shipped — those fall back to the old honor-system flow rather than
  // getting permanently stuck unable to ever reach "delivered".
  if (status === 'delivered' && !wasAlreadyInStatus && order.deliveryPin) {
    const providedPin = sanitizeString(deliveryPin, 10);
    if (!providedPin || providedPin !== order.deliveryPin) {
      return res.status(400).json({
        success: false,
        message: 'Enter the delivery PIN the fan gave you (it was sent to them in their order confirmation) to confirm this as delivered.',
      });
    }
  }

  const updated = await db.updatePurchaseFulfillment(req.params.purchaseId, {
    status: status || null,
    trackingCarrier: sanitizeString(trackingCarrier, 60),
    trackingNumber: sanitizeString(trackingNumber, 100),
    creatorNote: sanitizeString(creatorNote, MAX_DESCRIPTION_LEN),
  });

  // Cancelling a physical order refunds the fan — as BayaCash platform
  // credit when they have an account (which every physical purchase now
  // requires — see routes/checkout.js), or a real provider refund as a
  // fallback for a legacy order made before that requirement existed.
  // Only fires on an actual transition INTO 'cancelled' — same
  // once-per-transition guard as the shipped/delivered notifications
  // below, so re-saving a note on an already-cancelled order never
  // re-triggers a second refund attempt (claimRefund's own idempotency
  // guard would also catch that, but this avoids even trying).
  let cancellationOutcome = null;
  if (status === 'cancelled' && !wasAlreadyInStatus) {
    const tx = await db.getTransaction(order.transactionId);
    if (!tx || tx.status !== 'success') {
      console.warn(`[products] Order ${req.params.purchaseId} cancelled but its transaction isn't in a refundable state (status: ${tx && tx.status}) — no refund issued.`);
    } else {
      const refundParams = {
        transaction: tx,
        reason: `Physical order cancelled by @${req.user.username}${creatorNote ? `: ${creatorNote}` : ''}`,
        initiatedBy: req.user.username,
      };
      cancellationOutcome = tx.fanId
        ? await refunds.issueCreditRefund({ ...refundParams, purchaseId: req.params.purchaseId })
        : await refunds.issueRefund(refundParams);

      if (cancellationOutcome.outcome !== 'succeeded') {
        console.error(`[products] Refund on cancellation failed for order ${req.params.purchaseId} (tx ${order.transactionId}): ${cancellationOutcome.outcome} — ${cancellationOutcome.message || ''}`);
      }
    }
  }

  // Only fire the email on an actual status TRANSITION into shipped/
  // delivered — not on a tracking-number edit made after the fact, and
  // not when the creator re-saves the same status (e.g. adding a note
  // later doesn't re-notify the fan that their item shipped).
  if (status && !wasAlreadyInStatus && (status === 'shipped' || status === 'delivered')) {
    notifier.sendShippingUpdateEmail({
      payerEmail: updated.payerEmail,
      productTitle: order.productTitle,
      creatorUsername: req.user.username,
      status,
      trackingCarrier: updated.trackingCarrier,
      trackingNumber: updated.trackingNumber,
    }).catch(err => console.error('[notifier] sendShippingUpdateEmail error:', err.message));

    if (updated.fanId) {
      notifications.notifyFan(updated.fanId, {
        type: status === 'shipped' ? 'product.shipped' : 'product.delivered',
        title: status === 'shipped' ? 'Your order has shipped' : 'Your order was delivered',
        body: `${order.productTitle} from @${req.user.username}${updated.trackingNumber ? ` — tracking: ${updated.trackingNumber}` : ''}.`,
        data: { purchaseId: req.params.purchaseId },
      }).catch(err => console.error('[notifications] notifyFan (shipping) error:', err.message));

      // Drop the same update into the order's messaging thread (see
      // services/messaging.js#postOrderUpdate), not just a push/email —
      // this is what keeps rider/tracking info visible in the same place
      // the fan and creator are already coordinating drop-off details, and
      // gives both sides a durable, timestamped record of "when did this
      // move to shipped/delivered" if a dispute comes up later.
      const carrierLine = updated.trackingCarrier
        ? `${updated.trackingCarrier}${updated.trackingNumber ? ` — ${updated.trackingNumber}` : ''}`
        : (updated.trackingNumber || null);
      messaging.postOrderUpdate({
        creatorUsername: req.user.username,
        fanId: updated.fanId,
        purchaseId: req.params.purchaseId,
        body: status === 'shipped'
          ? `Order marked as shipped.${carrierLine ? ` ${carrierLine}.` : ' No tracking info entered yet — check back here for rider/courier details.'}`
          : `Order marked as delivered.${carrierLine ? ` Delivered via ${carrierLine}.` : ''} If this didn't actually arrive, reply here or use "Report an issue" on your order.`,
      }).catch(err => console.error('[messaging] postOrderUpdate (shipping) error:', err.message));
    }
  }

  // Cancellation gets its own notification — separate from the
  // shipped/delivered block above since the wording and outcome (refund
  // vs credit) are different, and this only fires once a real
  // refund/credit outcome is known.
  if (status === 'cancelled' && !wasAlreadyInStatus && cancellationOutcome) {
    const wasCredited = cancellationOutcome.outcome === 'succeeded' && !!updated.fanId;
    const emailBody = cancellationOutcome.outcome === 'succeeded'
      ? (wasCredited
          ? `Your order for ${order.productTitle} from @${req.user.username} was cancelled. The amount you paid has been added to your BayaCash balance — use it toward another product or tip any creator.`
          : `Your order for ${order.productTitle} from @${req.user.username} was cancelled and refunded to your original payment method.`)
      : `Your order for ${order.productTitle} from @${req.user.username} was cancelled. We're sorting out your refund — contact support if you don't hear back soon.`;

    notifier.sendShippingUpdateEmail({
      payerEmail: updated.payerEmail,
      productTitle: order.productTitle,
      creatorUsername: req.user.username,
      status: 'cancelled',
      customBody: emailBody,
    }).catch(err => console.error('[notifier] sendShippingUpdateEmail (cancelled) error:', err.message));

    if (updated.fanId) {
      notifications.notifyFan(updated.fanId, {
        type: 'product.cancelled',
        title: 'Order cancelled',
        body: emailBody,
        data: { purchaseId: req.params.purchaseId, creditedToBalance: wasCredited },
      }).catch(err => console.error('[notifications] notifyFan (cancelled) error:', err.message));

      messaging.postOrderUpdate({
        creatorUsername: req.user.username,
        fanId: updated.fanId,
        purchaseId: req.params.purchaseId,
        body: `Order cancelled.${creatorNote ? ` Note from @${req.user.username}: ${creatorNote}.` : ''} ${emailBody}`,
      }).catch(err => console.error('[messaging] postOrderUpdate (cancelled) error:', err.message));
    }
  }

  // deliveryPin is fan-only — see the strip in GET /manage/orders above
  // for why this can never go back to the creator over the API.
  const { deliveryPin: _omitDeliveryPin, ...orderForResponse } = updated;

  return res.status(200).json({
    success: true,
    order: orderForResponse,
    refund: cancellationOutcome ? {
      outcome: cancellationOutcome.outcome,
      creditedToBalance: cancellationOutcome.outcome === 'succeeded' && !!updated.fanId,
      newCreditBalanceUgx: cancellationOutcome.newCreditBalanceUgx || null,
    } : undefined,
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/manage/orders/:purchaseId/messages — creator side of
// the order's delivery-coordination thread (see
// services/messaging.js#postOrderUpdate and
// schema_messaging_order_context_migration.sql). Returns only the messages
// tagged to THIS order — the creator's full inbox with this fan (which may
// include messages about other orders, or none at all) still lives at
// GET /api/messages/:conversationId.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/manage/orders/:purchaseId/messages', verifyToken, asyncHandler(async (req, res) => {
  const order = await db.getPurchaseByPurchaseId(req.params.purchaseId);
  if (!order || order.productType !== 'PHYSICAL') {
    return res.status(404).json({ success: false, message: 'Order not found.' });
  }
  if (order.creatorUsername !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your order.' });
  }
  const messages = await db.listMessagesForOrder(req.params.purchaseId);
  return res.status(200).json({ success: true, messages });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/account/my-purchases/:purchaseId/messages — fan-side
// mirror of the above. Same ownership check as every other fan-scoped
// route here: a purchaseId alone is not authorization.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/account/my-purchases/:purchaseId/messages', optionalFanAuth, asyncHandler(async (req, res) => {
  if (!req.fan) {
    return res.status(401).json({ success: false, message: 'Log in to view this order.' });
  }
  const order = await db.getPurchaseByPurchaseId(req.params.purchaseId);
  if (!order || order.productType !== 'PHYSICAL') {
    return res.status(404).json({ success: false, message: 'Order not found.' });
  }
  if (order.fanId !== req.fan.id) {
    return res.status(403).json({ success: false, message: 'Not your order.' });
  }
  const messages = await db.listMessagesForOrder(req.params.purchaseId);
  return res.status(200).json({ success: true, messages });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/products/account/my-purchases/:purchaseId/confirm-delivery —
// fan self-confirm ("I received this"). Second, independent proof-of-
// delivery layer alongside the PIN (schema_delivery_pin_migration.sql):
// the PIN covers the case where the creator/rider is the one closing out
// the order, this covers the case where the fan wants to close it out
// themselves the moment the package is in hand, without having to relay a
// PIN back to anyone. Either path lands on the same 'delivered' status —
// neither requires the other.
//
// Only valid from 'shipped' — a fan can't confirm an order that hasn't
// shipped yet, and re-confirming an already-'delivered' order is a no-op
// (idempotent success, not an error) rather than a 400, since a fan
// double-tapping the button is the expected case, not a bug.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/account/my-purchases/:purchaseId/confirm-delivery', optionalFanAuth, asyncHandler(async (req, res) => {
  if (!req.fan) {
    return res.status(401).json({ success: false, message: 'Log in to confirm this order.' });
  }
  const order = await db.getPurchaseByPurchaseId(req.params.purchaseId);
  if (!order || order.productType !== 'PHYSICAL') {
    return res.status(404).json({ success: false, message: 'Order not found.' });
  }
  if (order.fanId !== req.fan.id) {
    return res.status(403).json({ success: false, message: 'Not your order.' });
  }

  if (order.fulfillmentStatus === 'delivered') {
    // Already confirmed (by the fan themselves, or the creator via PIN) —
    // idempotent no-op so a double-tap or a retried request never errors.
    const { deliveryPin, ...orderForResponse } = order;
    return res.status(200).json({ success: true, order: orderForResponse, alreadyConfirmed: true });
  }
  if (order.fulfillmentStatus !== 'shipped') {
    return res.status(400).json({
      success: false,
      message: order.fulfillmentStatus === 'cancelled'
        ? 'This order was cancelled — nothing to confirm.'
        : 'This order hasn\'t been marked as shipped yet.',
    });
  }

  const updated = await db.updatePurchaseFulfillment(req.params.purchaseId, { status: 'delivered' });

  // Tell the creator it was the FAN who closed this out, not them — the
  // messaging thread (same place shipping updates land, see
  // services/messaging.js#postOrderUpdate) is the shared, timestamped
  // record both sides can point to if a dispute comes up later.
  messaging.postOrderUpdate({
    creatorUsername: order.creatorUsername,
    fanId: req.fan.id,
    purchaseId: req.params.purchaseId,
    body: `Fan confirmed this order as delivered.`,
  }).catch(err => console.error('[messaging] postOrderUpdate (fan confirm) error:', err.message));

  notifications.notify(order.creatorUsername, {
    type: 'product.fan_confirmed_delivery',
    title: 'Order confirmed delivered',
    body: `The fan who ordered ${order.productTitle} confirmed it arrived.`,
    data: { purchaseId: req.params.purchaseId },
  }).catch(err => console.error('[notifications] notify (fan confirm) error:', err.message));

  const { deliveryPin, ...orderForResponse } = updated;
  return res.status(200).json({ success: true, order: orderForResponse });
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/products/my-purchases — a logged-in fan's purchase history
// ─────────────────────────────────────────────────────────────────────────────
router.get('/account/my-purchases', optionalFanAuth, asyncHandler(async (req, res) => {
  if (!req.fan) {
    return res.status(401).json({ success: false, message: 'Log in to view your purchases.' });
  }
  const purchases = await db.listPurchasesForFan(req.fan.id);
  return res.status(200).json({ success: true, purchases });
}));

module.exports = router;
