// services/providers/nowpayments.js
//
// NOWPayments — crypto payment gateway (collection + disbursement).
// Docs: https://documenter.getpostman.com/view/7907941/2s93JusNJt
//
// ═══════════════════════════════════════════════════════════════════════════════
// MONEY FLOW — HOW EVERY CRYPTO TIP IS SPLIT
// ═══════════════════════════════════════════════════════════════════════════════
//
//   Fan sends crypto  →  NOWPayments deposit address (unique per tip)
//   is_fee_paid_by_user = true, so NOWPayments grosses the invoice up and the
//   FAN pays the ~0.5% network/processing fee on top of the tip — same model
//   as every other rail (Stripe, Paystack, etc.). Neither the creator nor
//   BayaCash absorbs it. actually_paid should therefore land at (or very
//   close to) the intended tip amount, not net of the fee.
//   NOWPayments fires IPN webhook when status = 'finished'
//   Webhook handler reads: actually_paid  (crypto received in our account)
//
//   Split applied to actually_paid:
//     platform_fee    = actually_paid × 0.12   → platform_crypto_treasury[coin]
//     creator_amount  = actually_paid × 0.88   → creators.crypto_balances[coin]
//
//   These two buckets are physically different DB rows/tables.
//   They NEVER overlap. See schema_crypto_migration.sql for the guarantee.
//
// ═══════════════════════════════════════════════════════════════════════════════
// CREATOR WITHOUT A CRYPTO ADDRESS
// ═══════════════════════════════════════════════════════════════════════════════
//
//   Crypto tips land in BayaCash's NOWPayments account regardless of whether
//   the creator has configured a withdrawal wallet address. The creator's 88%
//   share accumulates in their crypto_balances column. They can set their
//   withdrawal address at any time via POST /api/payouts/crypto-address and
//   then call POST /api/payouts/crypto-withdraw to send it to their wallet.
//   Tips are never held back or returned to the fan.
//
// ═══════════════════════════════════════════════════════════════════════════════
// ENV VARS
// ═══════════════════════════════════════════════════════════════════════════════
//
//   NOWPAYMENTS_API_KEY        — collection key from dashboard → API Keys
//   NOWPAYMENTS_IPN_SECRET     — from dashboard → IPN Secret Key
//                                (HMAC-SHA512 signature verification)
//   NOWPAYMENTS_PAYOUT_API_KEY — separate payout key (different from collection)
//   APP_BASE_URL               — e.g. https://your-domain.com

'use strict';

const crypto  = require('crypto');
const Decimal = require('decimal.js');
const axios   = require('../httpClient');
const { PermanentPayoutError } = require('../payoutErrors');

const NP_BASE        = 'https://api.nowpayments.io';
const PLATFORM_RATE  = new Decimal('0.12');
const CREATOR_RATE   = new Decimal('0.88');

// ── Auth headers ──────────────────────────────────────────────────────────────

function collectionHeaders() {
  const key = process.env.NOWPAYMENTS_API_KEY;
  if (!key) throw new Error('NOWPAYMENTS_API_KEY is not configured.');
  return { 'x-api-key': key, 'Content-Type': 'application/json' };
}

function payoutHeaders() {
  const key = process.env.NOWPAYMENTS_PAYOUT_API_KEY;
  if (!key) throw new Error('NOWPAYMENTS_PAYOUT_API_KEY is not configured.');
  return { 'x-api-key': key, 'Content-Type': 'application/json' };
}

// ── Initiate — fan tips creator in crypto ────────────────────────────────────

/**
 * Creates a NOWPayments payment and returns a unique deposit address for
 * the fan to send crypto to. The actual split (12% / 88%) happens later
 * in the webhook handler when NOWPayments confirms how much was received.
 *
 * CRYPTO IS GLOBAL — available for any creator regardless of country.
 * Creator does NOT need a crypto withdrawal address configured for tips
 * to go through. The address is only needed when they withdraw.
 *
 * @param {object}  params
 * @param {object}  params.creator       — DB creator record
 * @param {string}  params.tipAmount     — tip amount in price_currency (fiat or USD)
 * @param {string}  params.currency      — fiat price currency (e.g. 'USD', 'KES')
 *                                         NOWPayments converts this to crypto amount
 * @param {string}  params.payCurrency   — crypto coin slug fan pays with
 *                                         e.g. 'btc', 'eth', 'usdttrc20', 'ltc'
 * @param {string}  [params.payerEmail]  — fan email for NOWPayments receipt
 * @param {string}  params.txId          — BayaCash tx ID (stored as order_id)
 *
 * @returns {{
 *   providerRef:   string,   — NOWPayments payment_id
 *   status:        string,   — 'pending' on creation
 *   payAddress:    string,   — crypto address fan sends to
 *   payAmount:     string,   — exact crypto amount fan must send
 *   payCurrency:   string,   — coin slug (e.g. 'btc')
 *   priceCurrency: string,   — fiat currency used for pricing
 *   priceAmount:   string,   — fiat amount (informational)
 *   redirectUrl:   null,     — no redirect; checkout shows address + QR
 *   raw:           object
 * }}
 */
async function initiate({ creator, tipAmount, currency, payCurrency, payerEmail, txId }) {
  if (!process.env.NOWPAYMENTS_API_KEY) {
    throw new Error('NOWPAYMENTS_API_KEY is not configured. Crypto tips cannot be processed until it is set in .env.');
  }

  if (!payCurrency) {
    throw new Error(
      'payCurrency is required for crypto tips (e.g. "btc", "eth", "usdttrc20"). ' +
      'The fan must choose which cryptocurrency to pay with.'
    );
  }

  const response = await axios.post(
    `${NP_BASE}/v1/payment`,
    {
      price_amount:        new Decimal(tipAmount).toDecimalPlaces(8).toNumber(),
      price_currency:      (currency || 'USD').toLowerCase(),
      pay_currency:        payCurrency.toLowerCase(),
      order_id:            txId,
      order_description:   `BayaCash tip @${creator.username}`,
      ipn_callback_url:    `${process.env.APP_BASE_URL}/api/webhooks/nowpayments`,
      success_url:         `${process.env.APP_BASE_URL}/payment-success?txId=${txId}`,
      cancel_url:          `${process.env.APP_BASE_URL}/payment-failed?txId=${txId}`,
      is_fixed_rate:       false,   // float rate = fewer payment failures
      // Fan pays the NOWPayments network/processing fee on top of the tip —
      // matches every other rail. If this were false, the ~0.5% fee would be
      // silently deducted from actually_paid and eaten by the 88/12 split
      // (i.e. the creator and BayaCash would absorb it instead of the fan).
      is_fee_paid_by_user: true,
      ...(payerEmail ? { customer_email: payerEmail } : {}),
    },
    { headers: collectionHeaders() }
  );

  const data = response.data;

  return {
    providerRef:   String(data.payment_id),
    status:        normalizeStatus(data.payment_status),
    payAddress:    data.pay_address,
    payAmount:     String(data.pay_amount),
    payCurrency:   data.pay_currency,
    priceCurrency: data.price_currency,
    priceAmount:   String(data.price_amount),
    redirectUrl:   null,
    raw:           data,
  };
}

// ── Verify — poll NOWPayments for payment status ──────────────────────────────

/**
 * Polls NOWPayments for the current payment status.
 * Used as fallback when a webhook IPN is missed or for manual reconciliation.
 *
 * @param   {string} nowpaymentsId — payment_id returned by initiate()
 * @returns {{ status, actuallyReceived, payCurrency, raw }}
 */
async function verify(nowpaymentsId) {
  if (!process.env.NOWPAYMENTS_API_KEY) {
    throw new Error('NOWPAYMENTS_API_KEY is not configured — cannot verify payment.');
  }

  const response = await axios.get(
    `${NP_BASE}/v1/payment/${nowpaymentsId}`,
    { headers: collectionHeaders() }
  );

  const data = response.data;
  return {
    status:           normalizeStatus(data.payment_status),
    // actually_paid = crypto received in our NOWPayments account after miner fees.
    // This is the authoritative amount — use it for the 12/88 split, not pay_amount.
    actuallyReceived: data.actually_paid != null ? String(data.actually_paid) : null,
    payCurrency:      data.pay_currency || null,
    raw:              data,
  };
}

// ── Split — compute 12% platform / 88% creator from received crypto ───────────

/**
 * Computes the exact platform and creator shares from the crypto amount
 * NOWPayments actually received. Since is_fee_paid_by_user is true, the fan
 * has already grossed up for NOWPayments' network fee, so actuallyReceived
 * should be (at/near) the intended tip amount — the fee never eats into
 * this split.
 *
 * Both amounts are in the SAME coin as actuallyReceived — no conversion ever.
 *
 * Example:
 *   actuallyReceived = '0.00100000' BTC   (fan's intended tip, fee paid on top)
 *   platformFee      = '0.00012000' BTC   (12% of 0.00100000)
 *   creatorAmount    = '0.00088000' BTC   (88% of 0.00100000)
 *   check: 0.00012000 + 0.00088000 = 0.00100000 ✓
 *
 * @param   {string} actuallyReceived — crypto amount as string (8dp)
 * @returns {{ platformFee: string, creatorAmount: string }}
 */
function splitCrypto(actuallyReceived) {
  const received      = new Decimal(actuallyReceived);
  const platformFee   = received.times(PLATFORM_RATE).toDecimalPlaces(8);
  // Use subtraction for creator amount to guarantee no rounding gap:
  // platformFee + creatorAmount always equals actuallyReceived exactly.
  const creatorAmount = received.minus(platformFee).toDecimalPlaces(8);

  return {
    platformFee:   platformFee.toFixed(8),
    creatorAmount: creatorAmount.toFixed(8),
  };
}

// ── Creator crypto payout — send from BayaCash account to creator wallet ──────

/**
 * Sends crypto from BayaCash's NOWPayments balance to a creator's external wallet.
 *
 * Requires NOWPAYMENTS_PAYOUT_API_KEY (separate from collection key).
 *
 * walletAddress must be set by the creator via POST /api/payouts/crypto-address
 * before this can be called. If it's missing, routes/payouts.js blocks the
 * withdrawal request before ever reaching this function.
 *
 * @param {string} payoutId       — BayaCash withdrawal ID (wd_xxx)
 * @param {string} amount         — crypto amount to send (in coin units)
 * @param {string} coinSlug       — coin slug e.g. 'btc', 'eth', 'usdttrc20'
 * @param {string} walletAddress  — creator's external wallet address for this coin
 * @returns {{ status: 'success'|'pending'|'failed', reference: string }}
 */
async function disburse(payoutId, amount, coinSlug, walletAddress) {
  if (!process.env.NOWPAYMENTS_PAYOUT_API_KEY) {
    // Missing config, not a network hiccup — retrying on a timer will never
    // fix a key that isn't set.
    throw new PermanentPayoutError('NOWPAYMENTS_PAYOUT_API_KEY is not configured. Cannot disburse crypto — this would otherwise silently debit the creator without sending real funds.');
  }

  if (!walletAddress) {
    // The creator's own config problem — same outcome on every retry until
    // they set an address, so no point holding the queue open for this.
    throw new PermanentPayoutError(
      `Cannot withdraw ${coinSlug.toUpperCase()}: creator has not set a wallet address for this coin. ` +
      `Call POST /api/payouts/crypto-address first.`
    );
  }

  const sendAmount = new Decimal(amount).toDecimalPlaces(8).toNumber();

  const response = await axios.post(
    `${NP_BASE}/v1/payout`,
    {
      ipn_callback_url: `${process.env.APP_BASE_URL}/api/webhooks/nowpayments/payout`,
      withdrawals: [
        {
          address:            walletAddress,
          currency:           coinSlug.toLowerCase(),
          amount:             sendAmount,
          // This is NOWPayments' actual dedup key for withdrawals — if a
          // retry replays this same payoutId, they recognize it as the same
          // request instead of sending crypto a second time. (NOT extra_id
          // — see note below.)
          unique_external_id: payoutId,
        },
      ],
    },
    { headers: payoutHeaders() }
  );

  // NOTE: extra_id is NOWPayments' destination-tag/memo field for coins that
  // need one (XRP, XLM, etc.) — it used to be set to payoutId here as a
  // "just in case it's echoed back" measure, which would have silently
  // overwritten the real destination tag for those coins and sent funds to
  // an exchange account with no way to attribute them. unique_external_id
  // above is the correct place for our own reference; extra_id is left unset
  // since no destination-tag param is accepted by this function yet.

  const data       = response.data;
  const withdrawal = Array.isArray(data.withdrawals) ? data.withdrawals[0] : null;
  // The payout webhook (and GET /v1/payout/:id) key on the INDIVIDUAL
  // withdrawal id, not the batch id — data.id at the top level of this
  // response is the batch, withdrawals[0].id is the one this specific
  // payout will be tracked/resolved by later.
  const individualId = String(withdrawal?.id || data.id || payoutId);
  const rawStatus    = (withdrawal?.status || data.status || '').toUpperCase();

  // IMPORTANT: NOWPayments has payout 2FA enabled by default — every payout
  // requires a code (emailed to the account) submitted via
  // POST /v1/payout/:id/verify, or it's auto-rejected within ~1 hour. Until
  // that's handled (either by disabling 2FA on the account via
  // whitelist@nowpayments.io, or building an admin verification step), every
  // payout created here will come back CREATING and then silently die on
  // NOWPayments' side after an hour — the payout webhook below is what
  // finally reports that failure back so it isn't invisible, but nothing
  // here can complete the payout on its own while 2FA is on.
  return {
    status:    rawStatus === 'FINISHED' ? 'success' : rawStatus === 'FAILED' ? 'failed' : 'pending',
    reference: individualId,
  };
}

// ── Admin treasury payout — BayaCash withdraws its own platform fees ──────────

/**
 * Withdraws BayaCash's accumulated platform crypto fees to the admin's
 * own wallet. Only called from /api/admin/crypto/withdraw.
 *
 * This uses the same NOWPayments payout endpoint as creator withdrawals,
 * but the funds come from platform_crypto_treasury[coin], not any creator
 * balance. The two are completely separated at DB level.
 *
 * @param {string} adminPayoutId   — unique ID for this admin withdrawal (e.g. 'admin_wd_xxx')
 * @param {string} amount          — crypto amount to send
 * @param {string} coinSlug        — coin slug
 * @param {string} adminWallet     — BayaCash's own wallet address for this coin
 *                                   (set via NOWPAYMENTS_ADMIN_WALLET_<COIN> env var
 *                                    or passed directly from admin API call)
 * @returns {{ status, reference }}
 */
// ── Payout 2FA verification ───────────────────────────────────────────────────
//
// NOWPayments has 2FA enabled by default on payouts (see the note in
// disburse() above): every payout sits in CREATING until a code — emailed to
// the account — is confirmed here, or it's auto-rejected within ~1 hour.
// Per NOWPayments' docs this needs BOTH the payout x-api-key AND a JWT
// bearer token (same POST /v1/auth flow getJwtToken() already handles for
// the Conversion API).
//
// This is deliberately a manual, admin-triggered step (see POST
// /api/admin/crypto/payouts/verify) rather than something the retry queue
// calls automatically — there is no way to read the emailed code without a
// human in the loop. See .env.example for the alternative (disabling 2FA
// on the account).
//
// @param {string} payoutId — the INDIVIDUAL NOWPayments payout id (what
//                             disburse() stores as providerRef), NOT the
//                             batch id.
// @param {string} code     — 6-digit code from the account's email/authenticator
// @returns {{ status: 'success'|'pending'|'failed', raw: object }}
async function verifyPayout(payoutId, code) {
  if (!process.env.NOWPAYMENTS_PAYOUT_API_KEY) {
    throw new Error('NOWPAYMENTS_PAYOUT_API_KEY is not configured.');
  }

  const token = await getJwtToken();

  const response = await axios.post(
    `${NP_BASE}/v1/payout/${payoutId}/verify`,
    { verification_code: code },
    {
      headers: {
        Authorization:  `Bearer ${token}`,
        'x-api-key':    process.env.NOWPAYMENTS_PAYOUT_API_KEY,
        'Content-Type': 'application/json',
      },
    }
  );

  const data      = response.data;
  const withdrawal = Array.isArray(data.withdrawals) ? data.withdrawals[0] : data;
  const rawStatus = (withdrawal?.status || data.status || '').toUpperCase();

  return {
    status: rawStatus === 'FINISHED' ? 'success' : rawStatus === 'FAILED' || rawStatus === 'REJECTED' ? 'failed' : 'pending',
    raw:    data,
  };
}

async function adminDisburse(adminPayoutId, amount, coinSlug, adminWallet) {
  if (!adminWallet) {
    throw new PermanentPayoutError(
      `Admin wallet address for ${coinSlug.toUpperCase()} is not configured. ` +
      `Set NOWPAYMENTS_ADMIN_WALLET_${coinSlug.toUpperCase()} in .env or pass it in the request.`
    );
  }
  // Same call as creator payout — different wallet, different DB decrement target
  return disburse(adminPayoutId, amount, coinSlug, adminWallet);
}

// ── Webhook signature verification ───────────────────────────────────────────

/**
 * Verifies a NOWPayments IPN (Instant Payment Notification) webhook signature.
 *
 * NOWPayments signs payloads with HMAC-SHA512 of the ALPHABETICALLY SORTED
 * JSON body. The signature arrives in the 'x-nowpayments-sig' header.
 *
 * Docs: https://documenter.getpostman.com/view/7907941/2s93JusNJt#ipn-notifications
 *
 * @param {string} rawBody         — req.rawBody (exact bytes received, not re-parsed)
 * @param {string} signatureHeader — req.headers['x-nowpayments-sig']
 * @returns {boolean}
 */
function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = process.env.NOWPAYMENTS_IPN_SECRET;
  if (!secret) {
    // Fail CLOSED, not open — this used to `return true` here (accepting
    // every unsigned webhook) so crypto tips wouldn't silently drop during
    // initial setup. That made this the one signature verifier in the app
    // that failed open instead of closed (verifyPaystackSignature,
    // verifyStripeSignature, verifyXenditToken, and verifyPawaPaySignature
    // all correctly return false when their secret is missing) — anyone
    // could POST a fake "finished" IPN and get arbitrary crypto credited to
    // any creator. server.js's startup check already requires
    // NOWPAYMENTS_IPN_SECRET whenever NODE_ENV=production, so this should
    // never actually be reached in production; this is defense in depth for
    // whatever runs this module outside that guarantee.
    console.error(
      '[nowpayments] NOWPAYMENTS_IPN_SECRET is not set — rejecting all webhooks ' +
      'until it is configured. Crypto tip credits will not be processed until this is set.'
    );
    return false;
  }
  if (!signatureHeader) return false;

  // NOWPayments requires keys sorted alphabetically before hashing
  let sortedBody;
  try {
    const parsed = JSON.parse(rawBody);
    sortedBody = JSON.stringify(sortObjectDeep(parsed));
  } catch {
    return false;
  }

  const expected = crypto
    .createHmac('sha512', secret)
    .update(sortedBody)
    .digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected,        'hex'),
      Buffer.from(signatureHeader, 'hex')
    );
  } catch {
    // Buffer length mismatch = malformed signature header
    return false;
  }
}

/** Recursively sorts all object keys alphabetically (required by NOWPayments). */
function sortObjectDeep(obj) {
  if (Array.isArray(obj)) return obj.map(sortObjectDeep);
  if (obj !== null && typeof obj === 'object') {
    return Object.keys(obj).sort().reduce((acc, key) => {
      acc[key] = sortObjectDeep(obj[key]);
      return acc;
    }, {});
  }
  return obj;
}

// ── Status normaliser ─────────────────────────────────────────────────────────

/**
 * Maps NOWPayments payment_status → BayaCash internal status.
 *
 * NOWPayments statuses (lifecycle order — per NOWPayments' own status
 * glossary, https://nowpayments.zendesk.com/hc/en-us/articles/18395434917149):
 *   waiting        — address generated, fan has not sent yet
 *   confirming     — on-chain tx detected, gaining confirmations
 *   confirmed      — enough confirmations on the BLOCKCHAIN, but the funds
 *                    have NOT reached BayaCash's account yet — NOWPayments'
 *                    own docs place "sending" (forwarding funds to us)
 *                    AFTER "confirmed", and "finished" after that. Treating
 *                    "confirmed" as success would let the webhook lock in
 *                    actually_paid and run the 88/12 split before the coin
 *                    is actually sitting in our account.
 *   sending        — NOWPayments is forwarding the funds to us
 *   partially_paid — a TERMINAL status: funds HAVE arrived, but less than
 *                    the settled price (fan/wallet shorted the network fee).
 *                    NOWPayments explicitly does not refund these. Mapped
 *                    to 'pending' here deliberately, NOT 'success' or
 *                    'failed' — crediting it would need a product decision
 *                    (partial credit vs. treat as failed) that isn't made
 *                    anywhere else in this codebase; surfacing it as
 *                    pending avoids silently under-crediting a creator.
 *                    Flag for manual review if this status starts showing
 *                    up in logs — see NOWPayments' own guidance: don't
 *                    grant value on anything but 'finished' unless your
 *                    flow explicitly treats partially_paid as a top-up.
 *   finished       — fully received in BayaCash's account ✓ — the ONLY
 *                    status NOWPayments' own integration checklist says to
 *                    treat as final confirmation of funds received.
 *   failed         — payment failed (timeout, network error)
 *   refunded       — funds returned to fan
 *   expired        — fan did not send within time window (~7 days default)
 */
function normalizeStatus(rawStatus) {
  switch ((rawStatus || '').toLowerCase()) {
    case 'finished':
      return 'success';
    case 'failed':
    case 'refunded':
    case 'expired':
      return 'failed';
    case 'waiting':
    case 'confirming':
    case 'confirmed':
    case 'sending':
    case 'partially_paid':
    default:
      return 'pending';
  }
}

// ── List available coins ──────────────────────────────────────────────────────

/**
 * Returns the coins NOWPayments currently accepts.
 * Call this once at startup and cache the result — it changes infrequently.
 *
 * @returns {Promise<string[]>}  e.g. ['btc', 'eth', 'usdttrc20', 'ltc', ...]
 */
async function listCurrencies() {
  if (!process.env.NOWPAYMENTS_API_KEY) {
    throw new Error('NOWPAYMENTS_API_KEY is not configured — cannot fetch supported currencies.');
  }
  const response = await axios.get(
    `${NP_BASE}/v1/currencies?fixed_rate=false`,
    { headers: collectionHeaders() }
  );
  return response.data?.currencies || [];
}

// ── Conversion estimate — creator consolidates multiple coins into one ────────
//
// A creator who gets tipped in several different coins can end up with
// small, awkward balances (0.0003 ETH, 4 DOGE, etc.) that aren't worth
// setting up a separate withdrawal wallet for. This lets them convert one
// coin's balance into another before withdrawing.
//
// IMPORTANT: this calls NOWPayments' live /v1/estimate endpoint for the
// market rate — it is NEVER hardcoded or guessed, since crypto prices move
// constantly. If NOWPAYMENTS_API_KEY isn't configured, this throws rather
// than returning a fabricated number.
//
// NOWPayments' documented conversion service fee is 0.5%. Per BayaCash's
// policy, the CREATOR pays this fee — it is deducted from the amount they
// receive in the target coin, never from the platform's share.
const CONVERSION_FEE_RATE = new Decimal('0.005'); // NOWPayments' documented 0.5% conversion fee

/**
 * Gets a live quote for converting one coin balance into another.
 *
 * @param {string} fromCoin  — coin slug creator is converting FROM, e.g. 'eth'
 * @param {string} toCoin    — coin slug creator is converting TO, e.g. 'btc'
 * @param {string} amount    — amount of fromCoin to convert (8dp string)
 *
 * @returns {{
 *   fromCoin: string, toCoin: string, fromAmount: string,
 *   grossEstimate: string,  — raw market conversion before any fee
 *   fee:            string, — NOWPayments' 0.5% conversion fee, in toCoin, creator pays this
 *   netAmount:      string, — what the creator actually receives in toCoin
 * }}
 */
// ── JWT auth — required specifically for the Custody Conversion endpoints ────
//
// Every other NOWPayments call in this file uses the simple x-api-key header.
// The Conversion API is part of "Custody" and instead requires a short-lived
// JWT obtained via POST /v1/auth with your dashboard email + password (valid
// 5 minutes — https://nowpayments.zendesk.com/hc/en-us/articles/21345824322717).
// We cache the token and re-authenticate a little before it actually expires.
//
// NOTE: NOWPayments' public docs describe the Conversion feature (Custody →
// swap one coin's Custody balance into another) but do not publish a full
// worked request/response example for POST /v1/conversion the way they do
// for /v1/payment or /v1/payout. This implementation follows their documented
// field-naming convention (from_currency/to_currency/amount, matching every
// other endpoint in this API) and the documented status set
// (CREATED, WAITING, FINISHED, REJECTED). Confirm the exact field names
// against your NOWPayments dashboard's live API reference before relying on
// this in production, and watch the first few real conversions closely.
let _jwtToken = null;
let _jwtExpiresAt = 0;

async function getJwtToken() {
  const email = process.env.NOWPAYMENTS_EMAIL;
  const password = process.env.NOWPAYMENTS_PASSWORD;
  if (!email || !password) {
    throw new Error(
      'NOWPAYMENTS_EMAIL and NOWPAYMENTS_PASSWORD are not configured. These are your ' +
      'NOWPayments dashboard login credentials — required specifically for the Custody ' +
      'Conversion API (POST /v1/auth), separate from NOWPAYMENTS_API_KEY. Set them in .env ' +
      'to enable POST /api/payouts/crypto-convert.'
    );
  }

  // Reuse the cached token if it still has >30s of life left.
  if (_jwtToken && Date.now() < _jwtExpiresAt - 30_000) {
    return _jwtToken;
  }

  const response = await axios.post(`${NP_BASE}/v1/auth`, { email, password }, {
    headers: { 'Content-Type': 'application/json' },
  });

  const token = response.data?.token;
  if (!token) {
    throw new Error('NOWPayments /v1/auth did not return a token — check NOWPAYMENTS_EMAIL/NOWPAYMENTS_PASSWORD.');
  }

  _jwtToken = token;
  _jwtExpiresAt = Date.now() + 5 * 60 * 1000; // documented 5-minute validity
  return token;
}

/**
 * Executes a REAL coin-to-coin conversion inside NOWPayments' Custody balance —
 * this actually moves BayaCash's holdings from fromCoin into toCoin at
 * NOWPayments, it does not just relabel an internal ledger entry.
 *
 * @param {string} fromCoin
 * @param {string} toCoin
 * @param {string} amount   — amount of fromCoin to convert (8dp string)
 * @returns {{ providerId: string, status: 'pending'|'success'|'failed', toAmount: string|null, raw: object }}
 */
async function executeConversion(fromCoin, toCoin, amount) {
  const token = await getJwtToken();

  const response = await axios.post(
    `${NP_BASE}/v1/conversion`,
    {
      from_currency: fromCoin.toLowerCase(),
      to_currency:   toCoin.toLowerCase(),
      amount:        new Decimal(amount).toDecimalPlaces(8).toNumber(),
    },
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );

  const data = response.data;
  console.log(`[nowpayments] /v1/conversion response for ${fromCoin}→${toCoin}:`, JSON.stringify(data));
  const providerId = String(data.id ?? data.conversion_id ?? '');
  if (!providerId) {
    // Without an ID we can never poll GET /v1/conversion/:id for this
    // conversion's status again — it would be stuck "pending" forever with
    // no way to reconcile. Fail loudly here rather than silently returning
    // an empty providerId the caller can't act on.
    throw new Error(
      `NOWPayments /v1/conversion did not return a recognizable id (raw response: ${JSON.stringify(data)}). ` +
      `Cannot track this conversion — treating as failed to start.`
    );
  }

  return {
    providerId,
    status:     normalizeConversionStatus(data.status),
    toAmount:   data.to_amount != null ? String(data.to_amount) : null,
    raw:        data,
  };
}

/**
 * Polls NOWPayments for the current status of a previously-created conversion.
 * @param {string} providerId — NOWPayments' own conversion id
 */
async function getConversionStatus(providerId) {
  const token = await getJwtToken();
  const response = await axios.get(`${NP_BASE}/v1/conversion/${providerId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = response.data;
  return {
    providerId,
    status:   normalizeConversionStatus(data.status),
    toAmount: data.to_amount != null ? String(data.to_amount) : null,
    raw:      data,
  };
}

/** Maps NOWPayments' documented conversion statuses to BayaCash's set. */
function normalizeConversionStatus(rawStatus) {
  switch ((rawStatus || '').toUpperCase()) {
    case 'FINISHED': return 'success';
    case 'REJECTED': return 'failed';
    case 'CREATED':
    case 'WAITING':
    default:         return 'pending';
  }
}

async function getConversionEstimate(fromCoin, toCoin, amount) {
  if (!process.env.NOWPAYMENTS_API_KEY) {
    throw new Error('NOWPAYMENTS_API_KEY is not configured — cannot fetch a live conversion rate.');
  }
  if (fromCoin.toLowerCase() === toCoin.toLowerCase()) {
    throw new Error('fromCoin and toCoin must be different.');
  }

  const response = await axios.get(`${NP_BASE}/v1/estimate`, {
    headers: collectionHeaders(),
    params: {
      amount,
      currency_from: fromCoin.toLowerCase(),
      currency_to:   toCoin.toLowerCase(),
    },
  });

  const grossEstimate = new Decimal(response.data?.estimated_amount ?? 0);
  if (grossEstimate.lte(0)) {
    throw new Error(`NOWPayments returned no usable estimate for ${fromCoin} → ${toCoin}.`);
  }

  // Creator pays NOWPayments' 0.5% conversion service fee — deducted from
  // the amount they actually receive in the target coin. The platform's
  // treasury is never touched by this fee.
  const fee       = grossEstimate.times(CONVERSION_FEE_RATE).toDecimalPlaces(8);
  const netAmount = grossEstimate.minus(fee).toDecimalPlaces(8);

  return {
    fromCoin:       fromCoin.toLowerCase(),
    toCoin:         toCoin.toLowerCase(),
    fromAmount:     new Decimal(amount).toFixed(8),
    grossEstimate:  grossEstimate.toFixed(8),
    fee:            fee.toFixed(8),
    netAmount:      netAmount.toFixed(8),
  };
}

module.exports = {
  initiate,
  verify,
  splitCrypto,
  disburse,
  verifyPayout,
  adminDisburse,
  verifyWebhookSignature,
  normalizeStatus,
  listCurrencies,
  getConversionEstimate,
  executeConversion,
  getConversionStatus,
  PLATFORM_RATE,
  CREATOR_RATE,
  CONVERSION_FEE_RATE,
};
