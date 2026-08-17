// services/digitalProducts.js
//
// Business logic for one-off digital product sales (music/beats with no
// streaming and no royalty split — a straight paid download — digital
// merch, and video). Sits alongside services/giftCatalog.js as the second
// "resolve this server-side, never trust the client's amount" price source
// that routes/checkout.js's resolveTipAmount() can pull from.
//
// See schema_digital_products_migration.sql for the table shapes and why
// purchases ride the existing transactions/hold/payout ledger unchanged.

'use strict';

const { v4: uuidv4 } = require('uuid');
const db = require('./db');
const productFiles = require('./productFiles');

/**
 * Server-side price resolution for a product purchase — the counterpart
 * to giftCatalog.getGiftPrice(). Whatever `amount` a client sends is
 * IGNORED for pricing; the creator's own listed price/currency always
 * wins. Unlike gifts, product prices aren't FX-converted here — a product
 * has one price in the creator's own currency (the creator set it that
 * way deliberately, e.g. a specific USD price for a beat), so a fan
 * paying in a different currency goes through the same
 * resolveFanCharge()/fx conversion routes/checkout.js already applies to
 * every tip, not a second product-specific conversion.
 *
 * For a PHYSICAL product, `amount` is price + shippingFee combined — the
 * fan is charged one total, same as every other product type (there's no
 * separate "shipping charge" transaction). shippingFee/requiresShipping
 * are also returned so routes/checkout.js knows to require a shipping
 * address on this request and so /quote can show the two line items
 * separately before the fan pays.
 *
 * @returns {Promise<{ amount: string, productDbId: string, productName: string, productType: string, currency: string, shippingFee: string|null, requiresShipping: boolean } | { error: string }>}
 */
async function resolvePurchaseAmount(productId) {
  const product = await db.getDigitalProduct(productId);
  if (!product) {
    return { error: `Unknown product: ${productId}` };
  }
  if (product.status !== 'active') {
    return { error: 'This product is no longer available.' };
  }
  const requiresShipping = product.type === 'PHYSICAL';
  const shippingFee = requiresShipping ? (product.shippingFee || '0.00') : null;
  const amount = requiresShipping
    ? (Number(product.price) + Number(shippingFee)).toFixed(2)
    : product.price;
  return {
    amount,
    productDbId: product.productId, // used as a lookup key by fulfillPurchase below
    productName: product.title,
    productType: product.type,
    currency: product.currency,
    shippingFee,
    requiresShipping,
  };
}

/**
 * Called once by routes/webhooks.js creditCreatorIfNeeded(), right after a
 * product-purchase transaction is confirmed credited — same spot gift
 * alerts and goal progress get triggered. Creates the fulfillment record
 * and, for a downloadable product, a ready-to-send download link. Safe to
 * call more than once for the same transaction (idempotent — see
 * db.createDigitalProductPurchase); a duplicate webhook delivery just
 * returns the same purchase again rather than creating a second one.
 *
 * No-ops (returns null) for any transaction that isn't a product purchase,
 * so this can be called unconditionally from the webhook handler.
 *
 * For a PHYSICAL product there is nothing to download — BayaCash's part
 * of the fulfillment ends here. `downloadUrl` is null and `isPhysical` is
 * true; the fan's shipping address (captured at checkout, carried on
 * `tx.shippingAddress`) is copied onto the purchase row, which is what
 * shows up in the creator's GET /api/products/manage/orders queue for
 * them to actually pack and ship.
 */
async function fulfillPurchase(tx) {
  if (!tx.productId) return null;

  const product = await db.getDigitalProduct(tx.productId);
  if (!product) {
    console.error(`[digitalProducts] Purchased product ${tx.productId} no longer exists (tx ${tx.transactionId}) — cannot fulfill.`);
    return null;
  }

  const isPhysical = product.type === 'PHYSICAL';

  const purchase = await db.createDigitalProductPurchase({
    purchaseId: `purch_${uuidv4()}`,
    productDbId: product.dbId,
    transactionId: tx.transactionId,
    fanId: tx.fanId || null,
    payerEmail: tx.payerEmail || null,
    shippingAddress: isPhysical ? (tx.shippingAddress || null) : null,
  });

  const downloadUrl = isPhysical
    ? null
    : `${process.env.APP_BASE_URL || ''}/api/products/download/${purchase.downloadToken}`;

  return {
    purchase,
    product,
    downloadUrl,
    isPhysical,
  };
}

/**
 * Resolves a download token into an actual time-limited S3 URL. Called by
 * GET /api/products/download/:token (routes/products.js). The token
 * itself never expires (it's how the fan re-downloads later from "My
 * purchases"), but the underlying S3 link handed out each time is
 * short-lived — see services/productFiles.js getDownloadUrl().
 */
async function resolveDownload(token) {
  const purchase = await db.getPurchaseByDownloadToken(token);
  if (!purchase) return null;

  const product = await db.getDigitalProductByDbId(purchase.productId);
  // PHYSICAL never has a file_key (chk_no_file_on_physical), so this is
  // already covered by the check below — kept as an explicit early-out so
  // the reason is obvious rather than an incidental side effect of a null
  // fileKey.
  if (!product || product.type === 'PHYSICAL' || !product.fileKey) return null;

  const url = await productFiles.getDownloadUrl(product.fileKey);
  await db.recordDownload(purchase.purchaseId);

  return { url, fileName: product.fileName, product };
}

// Types that carry a public preview clip (MUSIC's 15-20s audio sample,
// VIDEO's short teaser). MERCH never has one — see
// chk_preview_only_on_music_or_video in the schema.
const PREVIEWABLE_TYPES = new Set(['MUSIC', 'VIDEO']);

/**
 * Storefront/overlay-ready view of a creator's active catalog — includes
 * a public preview URL for MUSIC/VIDEO products, never the full-file key.
 */
async function listStorefront(username, { type } = {}) {
  const products = await db.listActiveDigitalProducts(username, { type });
  return Promise.all(products.map(async p => ({
    productId: p.productId,
    type: p.type,
    title: p.title,
    description: p.description,
    price: p.price,
    currency: p.currency,
    coverImageUrl: p.coverImageUrl,
    previewUrl: PREVIEWABLE_TYPES.has(p.type) ? await productFiles.getPreviewUrl(p.previewFileKey) : null,
    previewDurationSeconds: p.previewDurationSeconds,
    // PHYSICAL-only — null for every downloadable type. Shown on the
    // storefront so a fan knows there's a real shipping cost/wait before
    // they pay, since BayaCash itself has no visibility into either once
    // the creator takes over fulfillment.
    requiresShipping: p.type === 'PHYSICAL',
    shippingFee: p.type === 'PHYSICAL' ? (p.shippingFee || '0.00') : null,
    shipsFromCountry: p.type === 'PHYSICAL' ? p.shipsFromCountry : null,
    processingNote: p.type === 'PHYSICAL' ? p.processingNote : null,
  })));
}

module.exports = {
  resolvePurchaseAmount,
  fulfillPurchase,
  resolveDownload,
  listStorefront,
};
