// routes/payouts.js
//
// Creator withdrawal requests.
//
// MONEY FLOW (withdraw):
//   Creator requests:  X
//   Provider fee:      feeEngine.quoteOutbound() — exact, not estimated
//   Creator receives:  X − providerFee  ← this is what gets SENT via disburseFunds()
//
// BayaCash's 12% platform cut is never touched here — taken at tip time.
//
// TWO-STEP FLOW:
//   1. POST /api/payouts/quote    → creator sees exact fee → confirms
//   2. POST /api/payouts/withdraw → debits ledger → sends real money
//
// CONCURRENCY: every balance mutation in this file goes through
// db.adjustCreatorBalance(), which locks the creator's row in Postgres
// (SELECT ... FOR UPDATE) for the duration of the change. This is what
// makes it physically impossible for two withdrawal requests — or a
// withdrawal racing a webhook credit — to both read the same starting
// balance and corrupt it.

const express  = require('express');
const bcrypt   = require('bcryptjs');
const Decimal  = require('decimal.js');
const { v4: uuidv4 } = require('uuid');
const router   = express.Router();

const crypto = require('crypto');

const db                = require('../services/db');
const { disburseFunds } = require('../services/payouts');
const { quoteOutbound, quoteInbound, isValidAmount, applyIdVerificationFee } = require('../services/feeEngine');
const nowpayments = require('../services/providers/nowpayments');
const dojah        = require('../services/providers/dojah');
const { validateUsername, validatePayoutDestination, sanitizeString } = require('../middleware/validate');
const verifyToken       = require('../middleware/auth');
const { releaseMaturedHoldsFor } = require('../services/holdRelease');
const { sendPayoutOtpEmail, sendKycDecisionEmail } = require('../services/notifier');
const notifications = require('../services/notifications');
const { PermanentPayoutError }   = require('../services/payoutErrors');
const { enqueueFiatRetry, enqueueCryptoRetry } = require('../services/payoutRetryQueue');
const { generateStatement, resolvePeriod, statementToCsv, statementToPdf } = require('../services/payoutStatement');

// ── Payout destination OTP config ──────────────────────────────────────────────
// See schema_payout_otp_migration.sql for why this gate exists and why it
// only applies to CHANGING an existing destination, not first-time setup.
const OTP_EXPIRY_MINUTES = 10;
const OTP_MAX_ATTEMPTS   = 5;

function generateOtpCode() {
  // 6-digit numeric code, zero-padded — crypto.randomInt is CSPRNG-backed,
  // unlike Math.random(), which matters here since this code is the entire
  // second factor.
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

// Maps creator country → payout provider name (for fee config lookup)
// Maps creator country to the payout provider name (for fee config lookup).
// PawaPay covers all 20 African countries for mobile money payouts.
// Nigeria and South Africa use Paystack (bank transfer / EFT).
function resolvePayoutProvider(country) {
  const PAWAPAY_COUNTRIES = new Set([
    'UG', 'KE', 'TZ', 'RW', 'MZ', 'MW', 'ZM', 'ZW', // East Africa
    'GH', 'SN', 'CI', 'TG', 'BJ',                     // West Africa
    'CM', 'CD', 'CG', 'GA', 'AO',                     // Central Africa
    'MG',                                               // Indian Ocean
  ]);
  const PAYSTACK_COUNTRIES = new Set(['NG', 'ZA']);
  const LATAM              = new Set(['BR', 'MX', 'CO', 'AR', 'CL', 'PE']);
  const SEA                = new Set(['ID', 'PH', 'MY', 'TH', 'VN', 'SG']);
  if (PAWAPAY_COUNTRIES.has(country))  return 'pawapay';
  if (PAYSTACK_COUNTRIES.has(country)) return 'paystack';
  if (LATAM.has(country))              return 'mercadopago';
  if (SEA.has(country))                return 'xendit';
  return 'stripe';
}

async function verifyPin(creator, submittedPin) {
  if (!creator.payoutPin) return false;
  if (!submittedPin)      return false;
  try {
    return await bcrypt.compare(String(submittedPin), String(creator.payoutPin));
  } catch { return false; }
}

// ── KYC gate ─────────────────────────────────────────────────────────────────
// See schema_kyc_migration.sql. Every payout route (fiat /withdraw and
// /crypto-withdraw) calls this before moving any money. Returns a 4xx
// response body (or null if the creator is clear to proceed) so callers can
// do `const block = kycBlockReason(creator); if (block) return res.status(...).json(block);`
// Kept local (not imported from services/scheduledPayouts.js) to avoid a
// circular require — that service already requires this file for
// kycBlockReason/resolvePayoutProvider.
function addCadence(date, cadence) {
  const d = new Date(date);
  if (cadence === 'weekly')   d.setUTCDate(d.getUTCDate() + 7);
  if (cadence === 'biweekly') d.setUTCDate(d.getUTCDate() + 14);
  if (cadence === 'monthly')  d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

function kycBlockReason(creator) {
  if (creator.kycStatus === 'verified') return null;

  if (creator.kycStatus === 'pending') {
    return {
      status: 403,
      body: {
        success: false,
        kycStatus: 'pending',
        message: 'Your identity verification is under review. Payouts unlock once it\'s approved.',
      },
    };
  }

  if (creator.kycStatus === 'rejected') {
    return {
      status: 403,
      body: {
        success: false,
        kycStatus: 'rejected',
        message: `Your identity verification was rejected${creator.kycReviewerNote ? `: ${creator.kycReviewerNote}` : '.'} Resubmit via POST /api/payouts/kyc/submit.`,
      },
    };
  }

  return {
    status: 403,
    body: {
      success: false,
      kycStatus: 'unverified',
      message: 'Identity verification is required before your first payout. Submit via POST /api/payouts/kyc/submit.',
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 0: Set / change payout PIN
// POST /api/payouts/set-pin
// Body: { username, password, newPin, currentPin? }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/set-pin', verifyToken, validateUsername, async (req, res) => {
  const { username, password, newPin, currentPin } = req.body;

  if (!newPin || !/^\d{4,6}$/.test(String(newPin))) {
    return res.status(400).json({
      success: false,
      message: 'newPin must be 4-6 digits.',
    });
  }

  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  // The JWT subject must match the account being modified.
  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  if (!password || !creator.passwordHash) {
    return res.status(401).json({ success: false, message: 'Account password is required to set a payout PIN.' });
  }
  const passwordOk = await bcrypt.compare(String(password), String(creator.passwordHash));
  if (!passwordOk) {
    return res.status(401).json({ success: false, message: 'Incorrect password.' });
  }

  // If a PIN already exists, require the current one before changing it.
  if (creator.payoutPin) {
    if (!(await verifyPin(creator, currentPin))) {
      return res.status(401).json({ success: false, message: 'Incorrect current PIN.' });
    }
  }

  const newPinHash = await bcrypt.hash(String(newPin), 12);
  await db.setPayoutPin(username, newPinHash);

  console.log(`[payouts] PIN ${currentPin ? 'changed' : 'set'} for @${username}`);

  return res.status(200).json({
    success: true,
    message: 'Payout PIN set successfully. Keep it secret — it authorizes withdrawals.',
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Dashboard bootstrap data
// GET /api/payouts/config
// ─────────────────────────────────────────────────────────────────────────────
router.get('/config', verifyToken, async (req, res) => {
  // Release any holds that matured since the last sweep, so the numbers
  // below are always up to date, not just whatever the last 15-minute
  // sweep saw.
  await releaseMaturedHoldsFor(req.user.username);

  const creator = await db.getCreator(req.user.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  // Lazily generate a widget token if one doesn't exist yet — this token is
  // ONLY valid for the read-only widget feed, never for withdrawals/auth.
  if (!creator.widgetToken) {
    creator.widgetToken = db.generateWidgetToken();
    await db.setWidgetToken(req.user.username, creator.widgetToken);
  }

  // Breakdown of held (card-rail, 7-day hold) tips not yet withdrawable —
  // shown on the dashboard so the creator understands WHY their full
  // balance isn't all available right now.
  const allTx = await db.listTransactionsForCreator(creator.username);
  const heldTransactions = allTx
    .filter(t => t.type === 'tip' && t.held && !t.holdReleased)
    .map(t => ({
      transactionId: t.transactionId,
      amount:        t.creatorReceives,
      releaseAt:     t.holdReleaseAt,
    }))
    .sort((a, b) => new Date(a.releaseAt) - new Date(b.releaseAt));

  // ── Fiat balance breakdown ─────────────────────────────────────────────────
  // Fiat tips only — crypto is completely separate below.
  const instantBalance  = creator.balance     || '0.00';
  const cardHeldBalance = creator.heldBalance || '0.00';
  const fiatTotal       = new Decimal(instantBalance).plus(cardHeldBalance).toFixed(2);

  // ── Crypto balance breakdown — per coin, never mixed with fiat ─────────────
  // cryptoBalances is a JSONB map: { "btc": "0.00088000", "usdttrc20": "42.5" }
  // cryptoAddresses is a JSONB map: { "btc": "bc1q...", "usdttrc20": "T..." }
  // Both come from the DB via rowToCreator() which reads the new columns
  // added in schema_crypto_migration.sql.
  //
  // We also summarise whether each coin has a withdrawal address so the
  // dashboard can show "Set address to withdraw" for coins without one.
  const rawBalances  = creator.cryptoBalances  || {};
  const rawAddresses = creator.cryptoAddresses || {};

  // Build per-coin entries — only include coins where balance > 0
  const cryptoBalances = {};
  for (const [coin, bal] of Object.entries(rawBalances)) {
    const amount = new Decimal(bal || '0');
    if (amount.gt(0)) {
      cryptoBalances[coin] = {
        balance:       amount.toFixed(8),       // exact 8dp string
        hasAddress:    !!rawAddresses[coin],     // can they withdraw this coin?
        address:       rawAddresses[coin] || null, // their configured wallet address
        withdrawable:  !!rawAddresses[coin],     // only withdrawable if address set
        noAddressNote: rawAddresses[coin]
          ? null
          : `You have ${amount.toFixed(8)} ${coin.toUpperCase()} earnings. ` +
            `Add your ${coin.toUpperCase()} wallet address to withdraw.`,
      };
    }
  }

  // Coins the creator has a registered address for but zero balance yet
  // (useful to show on the "Configure crypto addresses" section)
  const configuredCoins = Object.keys(rawAddresses);

  // Crypto tip history from transactions — filtered to only crypto tips,
  // completely separate from fiat tip history
  const cryptoTips = allTx
    .filter(t => t.type === 'tip' && t.provider === 'nowpayments' && t.status === 'success')
    .map(t => ({
      transactionId:  t.transactionId,
      coin:           t.cryptoCoin,
      received:       t.cryptoAmount,       // what NOWPayments got from fan
      creatorEarned:  t.cryptoCreatorAmount, // 88% credited to creator
      platformFee:    t.cryptoPlatformFee,  // 12% — informational only
      timestamp:      t.timestamp,
    }))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  return res.status(200).json({
    success: true,
    creator: {
      username:     creator.username,
      country:      creator.country,
      currency:     creator.currency,

      // ── FIAT balance — mobile money, card, Pix, e-wallet tips ────────────
      // These numbers have NOTHING to do with crypto. Kept fully separate.
      fiatBalance: {
        total:        fiatTotal,
        instant:      instantBalance,    // mobile money / Pix / e-wallet — withdraw now
        cardHeld:     cardHeldBalance,   // card tips — still in hold period
        withdrawable: instantBalance,
        currency:     creator.currency,
      },

      // ── CRYPTO balances — one entry per coin, never mixed with fiat ───────
      // Each coin is independent. BTC earnings don't appear in ETH column.
      // Platform 12% share is NOT shown here — it's in the admin treasury,
      // not in the creator's view at all.
      cryptoBalances,
      configuredCryptoCoins: configuredCoins,
      hasCryptoEarnings: Object.keys(cryptoBalances).length > 0,

      // Crypto tip history — separate list, separate from fiat tip history
      cryptoTipHistory: cryptoTips,

      heldTransactions,
      payoutPolicy: {
        cardHoldDays:        15,
        localHoldDays:        7,
        cardAutoPayEnabled:   true,
        localAutoPayEnabled:  false,
        cryptoHoldDays:       0,   // crypto settles instantly — no hold, no chargebacks
        cryptoAutoCredit:     true, // credited to crypto_balances on webhook confirmation
        instant:  'Mobile money, Pix, and e-wallet tips settle instantly and can be withdrawn right away.',
        cardHold: 'Card tips are held 15 days before becoming withdrawable (chargeback protection).',
        crypto:   'Crypto tips are credited to your per-coin crypto balance instantly on blockchain confirmation. No hold period — blockchain transactions are irreversible.',
      },
      payoutConfig: {
        method:      creator.payoutMethod || null,
        destination: creator.payoutHandle || null,
        bankCode:    creator.payoutBankCode || null,
      },
      widgetToken:  creator.widgetToken,
      hasPin:       !!creator.payoutPin,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// KYC / IDENTITY VERIFICATION
// See schema_kyc_migration.sql. Payouts (fiat and crypto) are blocked via
// kycBlockReason() above until kyc_status = 'verified'.
// ─────────────────────────────────────────────────────────────────────────────

const KYC_ID_TYPES = new Set(['national_id', 'passport', 'drivers_license', 'voter_id']);

// ROUTE: Submit (or resubmit) identity verification
// POST /api/payouts/kyc/submit
// Body: { fullName, idType, idNumber, country?, idImageBase64?, selfieImageBase64? }
router.post('/kyc/submit', verifyToken, async (req, res) => {
  // idImageBase64: optional, base64-encoded photo of the front of the ID
  // document. Drives two things: the document-authenticity check below
  // (for countries with no Dojah government-ID lookup coverage — see
  // schema_dojah_document_analysis_migration.sql) and, if a selfie is ALSO
  // submitted, the liveness + face-match check further below (see
  // schema_dojah_liveness_migration.sql). Never persisted; sent to Dojah
  // and discarded once the relevant call returns.
  // selfieImageBase64: optional, a selfie photo — only meaningful when
  // submitted TOGETHER WITH idImageBase64, to drive the additional
  // liveness + selfie/ID face-match check below (services/providers/
  // dojah.js runBiometricCheck(), schema_dojah_liveness_migration.sql). A
  // selfie with no ID photo (or vice versa) isn't enough for that check, so
  // it's silently ignored in that case rather than erroring — same
  // best-effort philosophy as idImageBase64 alone.
  const { fullName, idType, idNumber, country, idImageBase64: rawIdImageBase64, selfieImageBase64: rawSelfieImageBase64 } = req.body || {};

  // Dojah's document-analysis and biometric endpoints require a bare
  // base64 payload with no "data:image/...;base64," prefix (see
  // services/providers/dojah.js). Well-behaved clients strip this
  // themselves, but a client that forgets (or a browser's
  // FileReader.readAsDataURL(), which always includes it) would otherwise
  // send a request that silently fails Dojah's contract — stripped here so
  // this route can't be broken by that.
  const stripDataUriPrefix = (v) => typeof v === 'string'
    ? v.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
    : v;
  const idImageBase64     = stripDataUriPrefix(rawIdImageBase64);
  const selfieImageBase64 = stripDataUriPrefix(rawSelfieImageBase64);

  const cleanFullName = sanitizeString(fullName, 200);
  const cleanIdNumber = sanitizeString(idNumber, 100);

  if (!cleanFullName || cleanFullName.length < 3) {
    return res.status(400).json({ success: false, message: 'fullName is required.' });
  }
  if (!idType || !KYC_ID_TYPES.has(String(idType))) {
    return res.status(400).json({
      success: false,
      message: `idType must be one of: ${[...KYC_ID_TYPES].join(', ')}.`,
    });
  }
  if (!cleanIdNumber || cleanIdNumber.length < 4) {
    return res.status(400).json({ success: false, message: 'idNumber is required.' });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  if (creator.kycStatus === 'verified') {
    return res.status(200).json({
      success: true,
      message: 'Already verified — no need to resubmit.',
      kycStatus: 'verified',
    });
  }

  const submittedCountry = country ? sanitizeString(country, 2).toUpperCase() : creator.country;

  let updated = await db.submitKyc(req.user.username, {
    fullName: cleanFullName,
    idType:   String(idType),
    idNumber: cleanIdNumber,
    country:  submittedCountry,
  });

  console.log(`[payouts/kyc] @${updated.username} submitted identity verification (idType=${idType}) — awaiting admin review.`);

  // ── Automated check via Dojah government-ID lookup ─────────────────────
  // See services/providers/dojah.js. Only runs when Dojah documents
  // coverage for this country/idType AND credentials are configured — every
  // other case (unsupported country, provider not configured, provider
  // error) falls through to exactly the manual-review behavior this route
  // had before Dojah was integrated, so nothing here can make KYC
  // *harder* to pass than it already was, only faster when Dojah can
  // give a conclusive answer.
  let autoCheckMessage = null;
  if (dojah.isConfigured() && dojah.isSupported(submittedCountry, String(idType))) {
    try {
      const check = await dojah.lookupId({
        country:            submittedCountry,
        idType:             String(idType),
        idNumber:           cleanIdNumber,
        submittedFullName:  cleanFullName,
      });

      await db.recordDojahCheck(updated.username, {
        outcome:      check.outcome,
        errorMessage: check.errorMessage,
        officialName: check.officialFullName,
        rawResponse:  check.raw,
      });

      if (check.outcome === 'valid' && check.nameMatch) {
        updated = await db.reviewKyc(updated.username, {
          approve:  true,
          reviewer: 'dojah:auto',
          note:     `Auto-verified via Dojah government-ID lookup.`,
        });
        autoCheckMessage = 'Identity verified automatically — payouts are unlocked.';
        console.log(`[payouts/kyc] @${updated.username} auto-verified via Dojah.`);
      } else if (check.outcome === 'valid' && !check.nameMatch) {
        // ID number is real, but the name on file doesn't reasonably match
        // what the creator typed — don't auto-reject (could be a married
        // name, a translit difference, a typo) and don't auto-approve
        // (could be someone else's ID number). Leave pending for a human.
        autoCheckMessage = 'Submitted. The ID number checked out, but the name on file didn\'t clearly match what you entered, so a team member will review it manually.';
        console.log(`[payouts/kyc] @${updated.username} Dojah name mismatch (submitted "${cleanFullName}" vs official "${check.officialFullName}") — left pending for manual review.`);
      } else if (check.outcome === 'not_found' || check.outcome === 'invalid_format') {
        updated = await db.reviewKyc(updated.username, {
          approve:  false,
          reviewer: 'dojah:auto',
          note:     check.outcome === 'not_found'
            ? `Auto-rejected via Dojah government-ID lookup: no record found for this ID number.`
            : `Auto-rejected via Dojah government-ID lookup: the ID number format wasn't recognized.`,
        });
        autoCheckMessage = check.outcome === 'not_found'
          ? 'We couldn\'t find a matching record for that ID number. Please double-check it and resubmit.'
          : 'That ID number doesn\'t match the expected format for the selected ID type and country. Please double-check it and resubmit.';
      } else {
        // 'transient_error' (provider/upstream database temporarily
        // unavailable) or 'unknown' — leave pending, exactly as if no
        // auto-check existed.
        console.warn(`[payouts/kyc] @${updated.username} Dojah check inconclusive (${check.outcome}) — left pending for manual review.`);
      }
    } catch (err) {
      // Never let a Dojah outage/misconfiguration block a KYC submission —
      // same best-effort philosophy as the email/notification calls
      // elsewhere in this codebase. Falls back to manual review.
      console.error(`[payouts/kyc] Dojah auto-check failed for @${updated.username}:`, err.message);
    }
  } else if (dojah.isConfigured() && idImageBase64) {
    // ── Automated check via Dojah document analysis ───────────────────────
    // Only reached when the government-ID lookup above didn't apply (no
    // ENDPOINT_MAP coverage for this country) AND the creator submitted a
    // photo. See services/providers/dojah.js analyzeDocument() — Dojah's
    // Document Analysis endpoint is confirmed (against its published API
    // reference) to return an authenticity/template-match signal only, with
    // no extracted name or DOB to cross-check. So (unlike the lookup path
    // above) this NEVER auto-verifies or auto-rejects on its own — it only
    // records what Dojah returned (pass/fail + document type) and leaves
    // the submission pending for a human, same as if no automated check
    // existed at all. That's a permanent property of this endpoint, not a
    // temporary caveat to resolve later.
    try {
      const check = await dojah.analyzeDocument({
        imageBase64: idImageBase64,
      });

      await db.recordDojahCheck(updated.username, {
        method:       'document',
        outcome:      check.outcome,
        errorMessage: check.errorMessage,
        officialName: check.officialFullName,
        documentName: check.documentName,
        rawResponse:  check.raw,
      });

      autoCheckMessage = check.outcome === 'document_passed_dojah_checks'
        ? 'Submitted \u2014 your document passed automated checks. A team member will still confirm before payouts unlock.'
        : 'Submitted. A team member will review it manually.';
      console.log(`[payouts/kyc] @${updated.username} Dojah document analysis recorded (outcome=${check.outcome}) \u2014 left pending for manual review.`);
    } catch (err) {
      console.error(`[payouts/kyc] Dojah document analysis failed for @${updated.username}:`, err.message);
    }
  }

  // ── Additional check: liveness + selfie/ID face match ───────────────────
  // Independent of which branch above ran (or whether either did) — this
  // only needs a selfie AND an ID photo, so it applies equally to a
  // lookup-covered country (extra confidence on top of the database record)
  // and a document-analysis-only country (the first real biometric signal
  // that path has ever had). See services/providers/dojah.js
  // runBiometricCheck() for why this never auto-verifies/auto-rejects on
  // its own — it only enriches what the human reviewer sees.
  if (dojah.isConfigured() && idImageBase64 && selfieImageBase64) {
    try {
      const { liveness, selfieMatch } = await dojah.runBiometricCheck({
        selfieImageBase64,
        idImageBase64,
        submittedFullName: cleanFullName,
      });

      await db.recordDojahBiometricCheck(updated.username, {
        livenessOutcome:        liveness.outcome,
        livenessProbability:    liveness.livenessProbability,
        faceDetected:           liveness.faceDetected,
        selfieMatchOutcome:     selfieMatch.outcome,
        selfieMatchConfidence:  selfieMatch.matchConfidence,
        selfieNameMatch:        selfieMatch.nameMatch,
      });

      console.log(
        `[payouts/kyc] @${updated.username} Dojah biometric check recorded ` +
        `(liveness=${liveness.outcome}, selfieMatch=${selfieMatch.outcome}) — left pending for manual review.`
      );

      if (!autoCheckMessage) {
        autoCheckMessage = liveness.outcome === 'liveness_passed' && selfieMatch.outcome === 'selfie_matched_id'
          ? 'Submitted \u2014 your selfie and ID photo passed automated liveness and face-match checks. A team member will still confirm before payouts unlock.'
          : 'Submitted. A team member will review it manually.';
      }
    } catch (err) {
      // Same best-effort philosophy as every other Dojah call on this
      // route — never let an outage/misconfiguration block a submission.
      console.error(`[payouts/kyc] Dojah biometric check failed for @${updated.username}:`, err.message);
    }
  }

  return res.status(200).json({
    success: true,
    message: autoCheckMessage || 'Submitted. Payouts unlock once an admin approves this — usually within one business day.',
    kycStatus: updated.kycStatus,
  });
});

// ROUTE: Check current KYC status
// GET /api/payouts/kyc/status
router.get('/kyc/status', verifyToken, async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  return res.status(200).json({
    success: true,
    kycStatus:      creator.kycStatus,
    submittedAt:    creator.kycSubmittedAt,
    reviewedAt:     creator.kycReviewedAt,
    rejectionNote:  creator.kycStatus === 'rejected' ? creator.kycReviewerNote : null,
    // Whether the last decision (if any) was made automatically by Dojah
    // or is still awaiting/came from a human admin — never exposes the raw
    // provider response, just which path handled it.
    verifiedAutomatically: creator.kycReviewer === 'dojah:auto',
  });
});

// ROUTE: Start (or restart) a Dojah eKYC Widget session
// GET /api/payouts/kyc/widget/config
//
// Returns what the frontend needs to launch Dojah's hosted widget
// (services/providers/dojah.js — see the "eKYC WIDGET" section for docs
// links). Deliberately never returns DOJAH_SECRET_KEY — only the app ID
// and PUBLIC key, which is what the widget's client-side script is meant
// to hold (same distinction Stripe draws between its publishable and
// secret keys). Unlike POST /kyc/submit's government-ID lookup, this path
// has no country restriction: the widget OCR-extracts the ID's name/DOB
// itself, so it works the same way regardless of which (if any)
// ENDPOINT_MAP entry exists for the creator's country.
router.get('/kyc/widget/config', verifyToken, async (req, res) => {
  if (!dojah.isConfigured() || !process.env.DOJAH_PUBLIC_KEY || !process.env.DOJAH_WIDGET_ID) {
    return res.status(503).json({
      success: false,
      message: 'Identity verification via the eKYC widget is not configured yet.',
    });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  if (creator.kycStatus === 'verified') {
    return res.status(200).json({
      success: true,
      message: 'Already verified — no need to start a new session.',
      kycStatus: 'verified',
    });
  }

  // Dojah requires reference_id to be more than 10 characters and it must
  // be unique (schema_dojah_widget_kyc_migration.sql's UNIQUE constraint
  // enforces this at the DB level too) — a UUID comfortably satisfies both.
  const referenceId = `DJ-${uuidv4()}`;
  const updated = await db.createWidgetKycReference(creator.username, referenceId);

  console.log(`[payouts/kyc/widget] @${updated.username} started a new eKYC widget session (reference_id=${referenceId}).`);

  return res.status(200).json({
    success: true,
    appId:       process.env.DOJAH_APP_ID,
    publicKey:   process.env.DOJAH_PUBLIC_KEY,
    widgetId:    process.env.DOJAH_WIDGET_ID,
    referenceId,
    // Lets the widget skip re-asking for a name it already knows —
    // optional, the widget still lets the creator correct it.
    userData: {
      first_name: null,
      last_name:  null,
      email:      creator.email || undefined,
    },
  });
});

// ROUTE: Check / reconcile a widget verification's current status
// GET /api/payouts/kyc/widget/status
//
// The widget's onSuccess/onError/onClose callbacks only confirm the
// creator finished the *steps* — Dojah's own docs are explicit that the
// real result only comes from the signed webhook (routes/webhooks.js POST
// /dojah) or this verification-details lookup. The frontend calls this
// right after the widget closes so the creator gets an answer even if the
// webhook is delayed (the concern King raised) — and it applies the exact
// same auto-verify decision the webhook handler does, using the same
// idempotent db.reviewKyc() guard (WHERE kyc_status = 'pending'), so
// whichever of {webhook, this route, an admin's manual decision} resolves
// it first wins and the others become no-ops.
router.get('/kyc/widget/status', verifyToken, async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  if (creator.kycStatus !== 'pending' || !creator.kycWidgetReferenceId) {
    return res.status(200).json({
      success: true,
      kycStatus: creator.kycStatus,
      widgetStatus: creator.kycWidgetStatus,
    });
  }

  try {
    const check = await dojah.getWidgetVerificationDetails({ referenceId: creator.kycWidgetReferenceId });
    await applyWidgetKycResult(creator, check);
  } catch (err) {
    // Best-effort reconciliation — never fail the status check just
    // because the live re-fetch had trouble; the creator still sees
    // whatever's already on file (e.g. from a webhook that DID arrive).
    console.error(`[payouts/kyc/widget/status] Live re-fetch failed for @${creator.username}:`, err.message);
  }

  const refreshed = await db.getCreator(req.user.username);
  return res.status(200).json({
    success: true,
    kycStatus: refreshed.kycStatus,
    widgetStatus: refreshed.kycWidgetStatus,
  });
});

// Shared decision logic between GET /kyc/widget/status above and
// POST /api/webhooks/dojah — both receive the same normalized shape from
// dojah.parseWidgetNotification()/getWidgetVerificationDetails() and must
// apply the identical rule, or a creator could see a different outcome
// depending on which path happened to resolve first.
//
// Auto-verifies ONLY on Dojah's own "Completed" status (its own bar for
// "passed all checks") AND the document + selfie/liveness checks both
// individually passed AND the OCR-extracted name reasonably matches what
// the creator typed. Anything short of that — Failed, Abandoned, Pending,
// Ongoing, or a Completed-but-mismatched-name — is deliberately left
// exactly where submitKyc()/createWidgetKycReference() already put it
// (kyc_status: 'pending'), so it stays visible in the existing
// GET /api/admin/kyc/pending queue for a human to resolve. That queue is
// the fallback for a Dojah delay the widget-status route above can't
// shortcut past — an admin can approve/reject it themselves at any time,
// same reviewKyc() guard as everything else here.
async function applyWidgetKycResult(creator, check) {
  if (!check || !check.referenceId || check.outcome) return; // not_configured / transient or classified HTTP error — nothing new to record, and don't clobber whatever's already on file

  const nameMatch = dojah.namesLooselyMatch(creator.kycFullName, check.officialFullName);

  await db.recordWidgetKycResult(creator.username, {
    verificationStatus: check.verificationStatus,
    officialFullName:   check.officialFullName,
    officialDob:         check.officialDob,
    documentType:         check.documentType,
    documentCountry:      check.documentCountry,
    nameMatch,
    idCheckPassed:        check.idCheckPassed,
    selfieCheckPassed:    check.selfieCheckPassed,
    raw:                  check.raw,
  });

  const shouldAutoVerify =
    check.verificationStatus === 'Completed' &&
    check.idCheckPassed === true &&
    check.selfieCheckPassed === true &&
    nameMatch === true;

  if (!shouldAutoVerify) {
    console.log(
      `[kyc/widget] @${creator.username} widget result recorded ` +
      `(status=${check.verificationStatus}, idCheck=${check.idCheckPassed}, selfieCheck=${check.selfieCheckPassed}, nameMatch=${nameMatch}) — ` +
      `left pending for manual review.`
    );
    return;
  }

  const updated = await db.reviewKyc(creator.username, {
    approve:  true,
    reviewer: 'dojah:widget-auto',
    note:     'Auto-verified via Dojah eKYC widget (document authenticity + liveness + selfie match + name match).',
  });

  if (!updated) {
    // Someone else (an admin, or the other of {webhook, status route})
    // already resolved this — the WHERE kyc_status = 'pending' guard in
    // db.reviewKyc() made this a no-op. Nothing more to do.
    console.log(`[kyc/widget] @${creator.username} was already resolved by the time the eKYC widget auto-verify ran — no-op.`);
    return;
  }

  console.log(`[kyc/widget] @${updated.username} auto-verified via Dojah eKYC widget.`);

  try {
    await sendKycDecisionEmail({
      creatorEmail:    updated.email,
      creatorUsername: updated.username,
      approved:        true,
      reviewerNote:    null,
    });
  } catch (err) {
    console.error(`[kyc/widget] Failed to send decision email to @${updated.username}:`, err.message);
  }

  notifications.notify(updated.username, {
    type: 'kyc.decision',
    title: 'KYC verification approved',
    body: 'Your identity verification was approved — payouts are now unlocked.',
    data: { approved: true },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Save payout destination (method, handle, bank/telco code)
// POST /api/payouts/configure
//
// First-time setup (creator has no payout_handle yet) saves immediately —
// there's no existing destination to protect. CHANGING an already-configured
// destination instead creates a pending change and emails a 6-digit code;
// the change only takes effect once that code is confirmed via
// POST /api/payouts/configure/verify. See schema_payout_otp_migration.sql.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/configure', verifyToken, validatePayoutDestination, async (req, res) => {
  const { method, destination, bankCode } = req.body;

  const creator = await db.getCreator(req.user.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  // ── First-time setup — no gate ────────────────────────────────────────────
  if (!creator.payoutHandle) {
    const updated = await db.setPayoutConfig(req.user.username, {
      payoutMethod:   method,
      payoutHandle:   destination,
      payoutBankCode: bankCode,
    });

    console.log(`[payouts] @${updated.username} set initial payout config: ${method} → ${updated.payoutHandle}`);

    return res.status(200).json({
      success: true,
      message: 'Payout destination saved.',
      payoutConfig: {
        method:      updated.payoutMethod,
        destination: updated.payoutHandle,
        bankCode:    updated.payoutBankCode,
      },
    });
  }

  // ── Changing an existing destination — requires OTP confirmation ─────────
  if (!creator.email) {
    return res.status(400).json({
      success: false,
      message: 'Changing your payout destination requires a verified email on file. Contact support.',
    });
  }

  const code       = generateOtpCode();
  const codeHash   = await bcrypt.hash(code, 10);
  const expiresAt  = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

  await db.createPayoutOtp(
    creator.id,
    { pendingMethod: method, pendingDestination: destination, pendingBankCode: bankCode },
    codeHash,
    expiresAt
  );

  try {
    await sendPayoutOtpEmail(creator.email, creator.username, code, OTP_EXPIRY_MINUTES);
  } catch (err) {
    console.error(`[payouts] Failed to send payout OTP email to @${creator.username}:`, err.message);
    return res.status(502).json({
      success: false,
      message: 'Could not send confirmation code — please try again shortly.',
    });
  }

  console.log(`[payouts] @${creator.username} requested payout destination change — OTP sent, awaiting confirmation.`);

  return res.status(200).json({
    success: true,
    requiresOtp: true,
    message: `A confirmation code was sent to ${creator.email}. Enter it to confirm this change.`,
    expiresInMinutes: OTP_EXPIRY_MINUTES,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Confirm a pending payout destination change
// POST /api/payouts/configure/verify
// Body: { code }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/configure/verify', verifyToken, async (req, res) => {
  const { code } = req.body;
  const sanitizedCode = sanitizeString(code, 6);

  if (!sanitizedCode || !/^\d{6}$/.test(sanitizedCode)) {
    return res.status(400).json({ success: false, message: 'code must be a 6-digit number.' });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const otp = await db.getActivePayoutOtp(creator.id);
  if (!otp) {
    return res.status(400).json({
      success: false,
      message: 'No pending payout destination change. Request one via /api/payouts/configure first.',
    });
  }

  if (new Date(otp.expiresAt).getTime() <= Date.now()) {
    await db.consumePayoutOtp(otp.id);
    return res.status(400).json({ success: false, message: 'Code expired. Please request a new one.' });
  }

  if (otp.attempts >= OTP_MAX_ATTEMPTS) {
    await db.consumePayoutOtp(otp.id);
    return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
  }

  const codeOk = await bcrypt.compare(sanitizedCode, otp.codeHash);
  if (!codeOk) {
    await db.incrementPayoutOtpAttempts(otp.id);
    return res.status(401).json({ success: false, message: 'Incorrect code.' });
  }

  await db.consumePayoutOtp(otp.id);

  const updated = await db.setPayoutConfig(req.user.username, {
    payoutMethod:   otp.pendingMethod,
    payoutHandle:   otp.pendingDestination,
    payoutBankCode: otp.pendingBankCode,
  });

  console.log(`[payouts] @${updated.username} confirmed payout config change: ${updated.payoutMethod} → ${updated.payoutHandle}`);

  return res.status(200).json({
    success: true,
    message: 'Payout destination updated.',
    payoutConfig: {
      method:      updated.payoutMethod,
      destination: updated.payoutHandle,
      bankCode:    updated.payoutBankCode,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Regenerate widget token
// POST /api/payouts/widget-token/rotate
// ─────────────────────────────────────────────────────────────────────────────
router.post('/widget-token/rotate', verifyToken, async (req, res) => {
  const creator = await db.getCreator(req.user.username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  creator.widgetToken = db.generateWidgetToken();
  await db.setWidgetToken(req.user.username, creator.widgetToken);

  console.log(`[payouts] @${creator.username} rotated widget token`);

  return res.status(200).json({
    success:     true,
    widgetToken: creator.widgetToken,
    message:     'Widget token rotated. Update your OBS browser source URL with the new token.',
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Public widget feed (for OBS/Streamlabs browser source)
// GET /api/payouts/widget/:token
// ─────────────────────────────────────────────────────────────────────────────
router.get('/widget/:token', async (req, res) => {
  const creator = await db.findCreatorByWidgetToken(req.params.token);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Invalid widget token.' });
  }

  const allTx = await db.listTransactionsForCreator(creator.username);
  const recentTips = allTx
    .filter(t => t.type === 'tip' && t.status === 'success')
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .slice(0, 10)
    .map(t => ({
      transactionId: t.transactionId,
      tipAmount:     t.tipAmount,
      currency:      creator.currency,
      timestamp:     t.timestamp,
    }));

  return res.status(200).json({
    success:  true,
    username: creator.username,
    currency: creator.currency,
    recentTips,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 1: Withdrawal fee quote
// POST /api/payouts/quote
// Body: { username, amount? }
//
// AUTH REQUIRED — this returns the creator's balance and payout handle
// (often a phone number or bank account identifier), so despite moving no
// money it is NOT safe to expose without auth. No PIN needed (read-only,
// moves nothing) but the JWT must belong to the requested username, same
// check as every other route in this file that touches balance.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/quote', verifyToken, validateUsername, async (req, res) => {
  const { username, amount } = req.body;

  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  // Pull in any holds that matured since the last sweep, so the quote
  // reflects the creator's true withdrawable balance right now.
  await releaseMaturedHoldsFor(username);

  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const requestedAmount = (amount != null) ? amount : creator.balance;

  if (!isValidAmount(requestedAmount)) {
    return res.status(400).json({ success: false, message: 'Invalid withdrawal amount.' });
  }

  if (new Decimal(requestedAmount).gt(new Decimal(creator.balance))) {
    return res.status(400).json({
      success: false,
      message: `Insufficient balance. Available: ${creator.balance} ${creator.currency}.`,
    });
  }

  const providerName = resolvePayoutProvider(creator.country);

  let quote;
  try {
    quote = quoteOutbound(requestedAmount, providerName, creator.currency);
    // Preview only — mirrors what POST /withdraw will actually apply, so a
    // creator on their first withdrawal sees the fee before committing to it.
    quote = applyIdVerificationFee(quote, creator.idVerificationFeeCharged);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  return res.status(200).json({
    success:           true,
    currency:          creator.currency,
    providerName,
    payoutHandle:      creator.payoutHandle,
    withdrawAmount:    quote.withdrawAmount,
    providerFee:       quote.providerFee,
    idVerificationFee: quote.idVerificationFee,
    creatorReceives:   quote.creatorReceives,
    feeDescription:    quote.feeDescription,
    availableBalance:  creator.balance,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 2: Execute withdrawal — debits ledger + sends real money
// POST /api/payouts/withdraw
// Body: { username, pin, amount? }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/withdraw', verifyToken, validateUsername, async (req, res) => {
  const { username, pin, amount } = req.body;

  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  // Idempotency-Key is REQUIRED, same as POST /api/checkout/process-tip.
  // Without this, a double-tap on "Withdraw" or a client-side retry after a
  // timeout has no way to be recognized as "the same request" — each one
  // mints its own internal wd_<uuid>, debits the ledger, and calls the real
  // payout provider, so two taps can mean two real payouts. The client
  // (dashboard.html) must generate one stable UUID per withdrawal attempt
  // and resend the same value on any retry of that attempt.
  const idempotencyKey = req.header('Idempotency-Key') || null;
  if (!idempotencyKey) {
    return res.status(400).json({
      success: false,
      message: 'Missing required Idempotency-Key header.',
    });
  }

  // Pull in any holds that matured since the last sweep — a creator should
  // never be blocked from withdrawing money that has already cleared its
  // 7-day hold just because the 15-minute sweep hasn't ticked yet.
  await releaseMaturedHoldsFor(username);

  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const existing = await db.getTransactionByIdempotencyKey(idempotencyKey);
  if (existing) {
    return res.status(200).json({
      success:       true,
      transactionId: existing.transactionId,
      status:        existing.status,
      message:       'Duplicate request — returning existing withdrawal.',
    });
  }

  if (!(await verifyPin(creator, pin))) {
    return res.status(401).json({ success: false, message: 'Invalid or missing payout PIN.' });
  }

  const requestedAmount = (amount != null) ? amount : creator.balance;

  if (!isValidAmount(requestedAmount)) {
    return res.status(400).json({ success: false, message: 'Invalid withdrawal amount.' });
  }

  const requested = new Decimal(requestedAmount);
  if (requested.gt(new Decimal(creator.balance))) {
    return res.status(400).json({
      success: false,
      message: `Insufficient balance. Available: ${creator.balance} ${creator.currency}.`,
    });
  }

  if (!creator.payoutHandle) {
    return res.status(400).json({
      success: false,
      message: 'No payout method configured. Set one via POST /api/payouts/configure before withdrawing.',
    });
  }

  const kycBlock = kycBlockReason(creator);
  if (kycBlock) return res.status(kycBlock.status).json(kycBlock.body);

  const providerName = resolvePayoutProvider(creator.country);

  let quote;
  let idVerificationFeeApplied = false;
  try {
    quote = quoteOutbound(requestedAmount, providerName, creator.currency);
    // Only ever true on a creator's first fiat withdrawal — see
    // services/feeEngine.js applyIdVerificationFee() and
    // services/db.js adjustCreatorBalance()'s idVerificationFeeCharged param.
    if (!creator.idVerificationFeeCharged) {
      quote = applyIdVerificationFee(quote, false);
      idVerificationFeeApplied = true;
    }
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const txId = `wd_${uuidv4()}`;

  // 48-hour processing SLA — shown to the creator, and used by /api/admin
  // to flag any withdrawal at risk of breaching it.
  const requestedAt = new Date();
  const slaDeadline = new Date(requestedAt.getTime() + 48 * 60 * 60 * 1000).toISOString();

  // ── Step 0: Insert the pending transaction FIRST, carrying the
  // idempotency key — this INSERT (not the balance debit below) is the
  // real dedup gate. `idempotency_key` is UNIQUE at the DB level, so if two
  // requests carrying the same key both pass the getTransactionByIdempotencyKey
  // pre-check above (a race — neither had committed yet), only one of these
  // INSERTs can ever succeed. The loser gets addTransaction's tagged
  // isIdempotencyConflict error and returns the winner's transaction
  // instead of proceeding — critically, BEFORE ever touching the balance
  // or calling a real payout provider. This mirrors the same pattern
  // routes/checkout.js already uses for tips.
  let pendingTx;
  try {
    pendingTx = await db.addTransaction({
      transactionId:   txId,
      type:            'withdrawal',
      idempotencyKey,
      creator:         username,
      currency:        creator.currency,   // stored on tx for webhook logs/receipts
      withdrawAmount:  quote.withdrawAmount,
      providerFee:     quote.providerFee,
      creatorReceives: quote.creatorReceives,
      feeDescription:  quote.feeDescription,
      idVerificationFee: idVerificationFeeApplied ? quote.idVerificationFee : null,
      providerName,
      status:          'pending',
    });
  } catch (err) {
    if (err.isIdempotencyConflict) {
      const winner = await db.getTransactionByIdempotencyKey(idempotencyKey);
      if (winner) {
        return res.status(200).json({
          success:       true,
          transactionId: winner.transactionId,
          status:        winner.status,
          message:       'Duplicate request — returning existing withdrawal.',
        });
      }
    }
    throw err;
  }

  // ── Step 1: Debit ledger BEFORE calling provider ──────────────────────────
  // adjustCreatorBalance() locks the creator's row for this operation —
  // if a webhook is mid-credit on the same creator right now, this waits
  // for that to finish first rather than racing it. Throws (and we 400)
  // if the resulting balance would go negative. Only the request that won
  // the transaction-row insert above ever reaches this point.
  let debited;
  try {
    debited = await db.adjustCreatorBalance(username, {
      balance: `-${requested.toFixed(2)}`,
      ...(idVerificationFeeApplied ? { idVerificationFeeCharged: true } : {}),
    });
  } catch (err) {
    await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
    return res.status(400).json({ success: false, message: 'Insufficient balance — please try again.' });
  }

  // ── Step 2: Send real money via provider ──────────────────────────────────
  // IMPORTANT: disburseFunds() (the external, money-moving call) and the
  // subsequent db.updateTransaction() (a local ledger write) are treated as
  // two SEPARATE failure domains. They used to share one try/catch, which
  // meant: if disburseFunds() succeeded (money genuinely sent) but the
  // following DB write threw (transient Postgres error, network blip —
  // nothing exotic), control fell into the catch block below, which
  // reversed the ledger debit and told the creator "your balance has been
  // restored" — while the real payout had already gone out. Net effect: a
  // direct platform loss, triggerable by ordinary DB latency, no attacker
  // or retry needed. Only a failure of disburseFunds() itself may now
  // trigger the balance-reversal path.
  let result;
  try {
    result = await disburseFunds({
      payoutId:     txId,
      country:      creator.country,
      currency:     creator.currency,
      amount:       quote.creatorReceives, // send NET amount (after fee) to creator
      payoutHandle: creator.payoutHandle,
      payoutMethod: creator.payoutMethod,   // 'MOBILE_MONEY' | 'BANK_TRANSFER'
      bankCode:     creator.payoutBankCode, // e.g. 'GCASH', 'BCA' — required for Xendit
    });
  } catch (err) {
    // PermanentPayoutError (bad config, malformed destination) will never
    // succeed on a retry — same immediate-reversal behavior as before.
    // Anything else is treated as transient: queue it for automatic retry
    // with backoff instead of forcing the creator to resubmit, and leave
    // the balance debited (the money is still logically "in flight").
    if (err instanceof PermanentPayoutError) {
      console.error(`[payout] ${txId} disbursement permanently failed — reversing balance:`, err.message);
      let restored;
      try {
        restored = await db.adjustCreatorBalance(username, {
          balance: `+${requested.toFixed(2)}`,
          // Un-flag so the fee is retried on this creator's next actual
          // withdrawal, since this one never went through.
          ...(idVerificationFeeApplied ? { idVerificationFeeCharged: false } : {}),
        });
      } catch (reversalErr) {
        console.error(`[payout] CRITICAL — failed to reverse balance for ${txId} after disbursement failure:`, reversalErr.message);
      }
      await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});

      return res.status(502).json({
        success:       false,
        transactionId: txId,
        message:       `Payout failed: ${err.message}. Your balance has been restored.`,
        newBalance:    restored ? restored.balance : undefined,
      });
    }

    console.warn(`[payout] ${txId} disbursement failed transiently — queued for automatic retry:`, err.message);
    try {
      await enqueueFiatRetry(txId, {
        username,
        requested:    requested.toFixed(2),
        country:      creator.country,
        currency:     creator.currency,
        amount:       quote.creatorReceives,
        payoutHandle: creator.payoutHandle,
        payoutMethod: creator.payoutMethod,
        bankCode:     creator.payoutBankCode,
        idVerificationFeeApplied,
      }, err);
    } catch (queueErr) {
      // If we can't even enqueue the retry, fall back to the old
      // immediate-reversal behavior rather than silently losing track of
      // a failed, unretried payout.
      console.error(`[payout] CRITICAL — failed to enqueue retry for ${txId}, reversing balance instead:`, queueErr.message);
      await db.adjustCreatorBalance(username, {
        balance: `+${requested.toFixed(2)}`,
        ...(idVerificationFeeApplied ? { idVerificationFeeCharged: false } : {}),
      }).catch(() => {});
      await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
      return res.status(502).json({
        success:       false,
        transactionId: txId,
        message:       `Payout failed: ${err.message}. Your balance has been restored.`,
      });
    }

    return res.status(202).json({
      success:       true,
      transactionId: txId,
      status:        'retrying',
      message:       `Your withdrawal hit a temporary issue and will be retried automatically over the next few hours. No action needed.`,
    });
  }

  // The money is sent. From here on, nothing may reverse the balance —
  // any failure below is a ledger bookkeeping problem, not a payout
  // failure, and needs reconciliation rather than a refund.
  try {
    await db.updateTransaction(txId, {
      status:      result.status,
      providerRef: result.reference,
    });

    console.log(`[payout] ${txId} → ${result.status} (ref: ${result.reference}) — @${username} receives ${quote.creatorReceives} ${creator.currency}`);

    return res.status(200).json({
      success:         true,
      transactionId:   txId,
      status:          result.status,
      withdrawAmount:  quote.withdrawAmount,
      providerFee:     quote.providerFee,
      idVerificationFee: idVerificationFeeApplied ? quote.idVerificationFee : undefined,
      creatorReceives: quote.creatorReceives,
      providerName,
      currency:        creator.currency,
      newBalance:      debited.balance,
      payoutHandle:    creator.payoutHandle,
      slaDeadline,
      message: result.status === 'success'
        ? `${quote.creatorReceives} ${creator.currency} sent to ${creator.payoutHandle}.${idVerificationFeeApplied ? ` (includes a one-time ${quote.idVerificationFee} ${creator.currency} identity verification fee.)` : ''}`
        : `Withdrawal queued. ${quote.creatorReceives} ${creator.currency} will arrive at ${creator.payoutHandle} within 48 hours (${quote.providerFee} ${creator.currency} provider fee deducted${idVerificationFeeApplied ? `, plus a one-time ${quote.idVerificationFee} ${creator.currency} identity verification fee` : ''}).`,
    });
  } catch (ledgerErr) {
    // Money already sent successfully — this is a reconciliation issue,
    // NEVER a trigger for reversing the balance. Flag loudly for manual
    // follow-up (a background job / admin alert should pick this up and
    // retry the ledger write against result.reference), and still tell the
    // creator their payout went through, since it did.
    console.error(
      `[payout] CRITICAL — ${txId} disbursed successfully (provider ref: ${result.reference}, ` +
      `status: ${result.status}) but the ledger write failed — needs manual reconciliation:`,
      ledgerErr.message
    );

    return res.status(200).json({
      success:         true,
      transactionId:   txId,
      status:          result.status,
      withdrawAmount:  quote.withdrawAmount,
      providerFee:     quote.providerFee,
      creatorReceives: quote.creatorReceives,
      providerName,
      currency:        creator.currency,
      newBalance:      debited.balance,
      payoutHandle:    creator.payoutHandle,
      slaDeadline,
      message: `${quote.creatorReceives} ${creator.currency} sent to ${creator.payoutHandle}. ` +
        `(Your records may take a moment to update — the payout itself has gone through.)`,
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 3: Cancel a pending withdrawal
// POST /api/payouts/cancel/:txId
// Body: { username, pin }
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// SCHEDULED / RECURRING PAYOUTS — see schema_scheduled_payouts_migration.sql
// and services/scheduledPayouts.js for the background execution logic.
//
// POST /api/payouts/schedule — create or replace the creator's auto-payout
// config. Requires the withdrawal PIN once, at setup time (same as a manual
// withdrawal) — the schedule itself does NOT re-ask for a PIN on every
// automatic run, since there's no human present to type one then.
// Body: { pin, mode: 'cadence'|'threshold', cadence?, minAmount? }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/schedule', verifyToken, async (req, res) => {
  const { pin, mode, cadence, minAmount } = req.body;

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  if (!(await verifyPin(creator, pin))) {
    return res.status(401).json({ success: false, message: 'Invalid or missing payout PIN.' });
  }
  if (!creator.payoutHandle) {
    return res.status(400).json({
      success: false,
      message: 'No payout method configured. Set one via POST /api/payouts/configure before scheduling.',
    });
  }
  if (!['cadence', 'threshold'].includes(mode)) {
    return res.status(400).json({ success: false, message: "mode must be 'cadence' or 'threshold'." });
  }
  if (mode === 'cadence' && !['weekly', 'biweekly', 'monthly'].includes(cadence)) {
    return res.status(400).json({ success: false, message: "cadence must be 'weekly', 'biweekly', or 'monthly'." });
  }
  if (mode === 'threshold' && !isValidAmount(minAmount)) {
    return res.status(400).json({ success: false, message: 'Invalid minAmount.' });
  }

  const scheduleId = `sched_${uuidv4()}`;
  const nextRunAt = mode === 'cadence' ? addCadence(new Date(), cadence) : null;

  const schedule = await db.createPayoutSchedule(req.user.username, {
    scheduleId, mode, cadence: mode === 'cadence' ? cadence : null,
    minAmount: mode === 'threshold' ? String(minAmount) : null, nextRunAt,
  });

  console.log(`[payouts] @${req.user.username} set up auto-payout: ${mode}${mode === 'cadence' ? ` (${cadence})` : ` (min ${minAmount} ${creator.currency})`}`);
  return res.status(201).json({ success: true, schedule });
});

// GET /api/payouts/schedule — view the creator's own auto-payout config.
router.get('/schedule', verifyToken, async (req, res) => {
  const schedule = await db.getPayoutScheduleForCreator(req.user.username);
  return res.status(200).json({ success: true, schedule });
});

// POST /api/payouts/schedule/pause — temporarily stop automatic runs
// without losing the configuration.
router.post('/schedule/pause', verifyToken, async (req, res) => {
  const schedule = await db.pausePayoutSchedule(req.user.username, 'Paused by creator.');
  if (!schedule) return res.status(404).json({ success: false, message: 'No schedule to pause.' });
  return res.status(200).json({ success: true, schedule });
});

// POST /api/payouts/schedule/resume — re-enable a paused schedule.
router.post('/schedule/resume', verifyToken, async (req, res) => {
  const schedule = await db.resumePayoutSchedule(req.user.username);
  if (!schedule) return res.status(404).json({ success: false, message: 'No schedule to resume.' });
  return res.status(200).json({ success: true, schedule });
});

// DELETE /api/payouts/schedule — remove auto-payout entirely.
router.delete('/schedule', verifyToken, async (req, res) => {
  const schedule = await db.deletePayoutSchedule(req.user.username);
  if (!schedule) return res.status(404).json({ success: false, message: 'No schedule to delete.' });
  return res.status(200).json({ success: true, message: 'Auto-payout schedule removed.' });
});

router.post('/cancel/:txId', verifyToken, async (req, res) => {
  const { txId } = req.params;
  const { username, pin } = req.body;

  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  const creator = await db.getCreator(username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  if (!(await verifyPin(creator, pin))) {
    return res.status(401).json({ success: false, message: 'Invalid or missing payout PIN.' });
  }

  const tx = await db.getTransaction(txId);
  if (!tx) return res.status(404).json({ success: false, message: 'Transaction not found.' });
  if (tx.creator !== username) return res.status(403).json({ success: false, message: 'Not your transaction.' });
  if (tx.type !== 'withdrawal') {
    return res.status(400).json({ success: false, message: 'Only withdrawal transactions can be cancelled.' });
  }
  if (tx.status !== 'pending') {
    return res.status(400).json({ success: false, message: `Cannot cancel a ${tx.status} withdrawal.` });
  }

  const refunded = await db.adjustCreatorBalance(username, { balance: `+${tx.withdrawAmount}` });
  await db.updateTransaction(txId, { status: 'cancelled' });

  return res.status(200).json({
    success:        true,
    transactionId:  txId,
    refundedAmount: tx.withdrawAmount,
    newBalance:     refunded.balance,
    message:        `Withdrawal cancelled. ${tx.withdrawAmount} ${tx.currency} returned to your balance.`,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 4: Withdrawal history
// GET /api/payouts/history/:username
//
// JWT-only — no PIN required. The JWT already proves identity.
// Requiring a PIN here was redundant and added friction on a read-only route.
// PIN is only enforced on actions that MOVE money (withdraw, cancel, set-pin).
// ─────────────────────────────────────────────────────────────────────────────
router.get('/history/:username', verifyToken, validateUsername, async (req, res) => {
  const { username } = req.params;

  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  const creator = await db.getCreator(username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  const allTx = await db.listTransactionsForCreator(username);
  const withdrawals = allTx.filter(t => t.type === 'withdrawal');

  return res.status(200).json({
    success:     true,
    balance:     creator.balance,
    currency:    creator.currency,
    withdrawals,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Earnings & payout history — the creator-facing counterpart to the
// admin's /api/admin/transactions, /api/admin/payout-retries, and
// /api/admin/disputes. Answers, in one call, the three questions creators
// currently have to ask support: "here's my tip/payout history," "here's
// my current balance breakdown," and "here's why a payout is on hold."
//
// GET /api/payouts/earnings/:username
// ?type=tip|withdrawal   — filter to one transaction type (default: both)
// ?limit=N&offset=N      — pagination, defaults limit=50 offset=0
// ─────────────────────────────────────────────────────────────────────────────
router.get('/earnings/:username', verifyToken, validateUsername, async (req, res) => {
  const { username } = req.params;

  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  // Same reasoning as GET /api/payouts/config — never show a balance that's
  // stale just because the 15-minute hold-release sweep hasn't ticked yet.
  await releaseMaturedHoldsFor(username);

  const creator = await db.getCreator(username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  const { type, limit, offset } = req.query;
  if (type && type !== 'tip' && type !== 'withdrawal') {
    return res.status(400).json({ success: false, message: "type must be 'tip' or 'withdrawal'." });
  }
  const pageLimit  = Math.min(parseInt(limit, 10)  || 50, 200);
  const pageOffset = Math.max(parseInt(offset, 10) || 0, 0);

  const allTx = await db.listTransactionsForCreator(username);
  const fiatTx = allTx.filter(t => !t.cryptoCoin); // crypto has its own history at /api/payouts/config

  // ── Balance breakdown — mirrors GET /api/payouts/config's fiatBalance,
  // repeated here so this endpoint is a self-contained "why is my money
  // where it is" answer without a second round-trip. ─────────────────────
  const instantBalance  = creator.balance     || '0.00';
  const cardHeldBalance = creator.heldBalance || '0.00';
  const lifetimeEarned = fiatTx
    .filter(t => t.type === 'tip' && t.status === 'success')
    .reduce((sum, t) => sum.plus(new Decimal(t.creatorReceives || '0')), new Decimal(0));
  const lifetimeWithdrawn = fiatTx
    .filter(t => t.type === 'withdrawal' && t.status === 'success')
    .reduce((sum, t) => sum.plus(new Decimal(t.withdrawAmount || '0')), new Decimal(0));

  const heldBreakdown = fiatTx
    .filter(t => t.type === 'tip' && t.held && !t.holdReleased)
    .map(t => ({
      transactionId: t.transactionId,
      amount:        t.creatorReceives,
      holdType:      t.holdType, // 'CARD' (15 days) or 'LOCAL' (7 days)
      releaseAt:     t.holdReleaseAt,
      reason: t.holdType === 'CARD'
        ? 'Card tip — 15-day chargeback protection hold.'
        : 'Mobile money / Pix / e-wallet tip — 7-day hold.',
    }))
    .sort((a, b) => new Date(a.releaseAt) - new Date(b.releaseAt));

  // ── Withdrawal history, annotated with WHY a non-final one is where it is.
  // A withdrawal can be sitting in 'pending' for one of three different
  // reasons today (provider genuinely processing it, an automatic retry is
  // queued after a transient failure, or it's disputed/clawed-back) and a
  // bare status string doesn't distinguish them — this does the same
  // active-retry lookup the admin queue uses (db.getActivePayoutRetryForTransaction)
  // so a creator sees "retrying, next attempt in X" instead of just "pending".
  const withdrawals = fiatTx.filter(t => t.type === 'withdrawal');
  const withdrawalsWithReasons = await Promise.all(withdrawals.map(async (w) => {
    let holdReason = null;
    if (w.status === 'pending' || w.status === 'retrying') {
      const retry = await db.getActivePayoutRetryForTransaction(w.transactionId);
      if (retry) {
        holdReason = `A previous attempt failed transiently (${retry.lastError || 'provider error'}) — ` +
          `automatically retrying. Next attempt around ${retry.nextAttemptAt}.`;
      } else {
        holdReason = 'Awaiting confirmation from the payout provider.';
      }
    } else if (w.status === 'disputed') {
      holdReason = 'This payout is under dispute review.';
    } else if (w.status === 'failed') {
      holdReason = 'This payout failed permanently and the amount was returned to your balance.';
    }
    return { ...w, holdReason };
  }));

  // ── Tip history (fiat only — crypto tips are at GET /api/payouts/config)
  const tips = fiatTx.filter(t => t.type === 'tip');

  // Merge + paginate as one combined feed unless the caller asked to
  // filter by type, matching how a creator actually thinks about "my
  // history" (one timeline), while still letting support/power users
  // narrow to just tips or just withdrawals.
  let combined = type === 'tip' ? tips
    : type === 'withdrawal' ? withdrawalsWithReasons
    : [...tips, ...withdrawalsWithReasons];
  combined.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  const total = combined.length;
  const page  = combined.slice(pageOffset, pageOffset + pageLimit);

  // ── Any open disputes against this creator, so "why is my balance lower
  // than I expect" is answerable from this one endpoint too.
  const openDisputes = (await db.listDisputesForCreator(username))
    .filter(d => ['open', 'needs_response', 'under_review'].includes(d.status));

  return res.status(200).json({
    success: true,
    balance: {
      instant:         instantBalance,
      cardHeld:        cardHeldBalance,
      total:           new Decimal(instantBalance).plus(cardHeldBalance).toFixed(2),
      currency:        creator.currency,
      lifetimeEarned:  lifetimeEarned.toFixed(2),
      lifetimeWithdrawn: lifetimeWithdrawn.toFixed(2),
    },
    heldBreakdown,        // why isn't all of it withdrawable yet
    openDisputes,         // why did my balance drop
    kycStatus: creator.kycStatus,
    history: {
      total,
      limit:  pageLimit,
      offset: pageOffset,
      items:  page,
    },
  });
});


// ─────────────────────────────────────────────────────────────────────────────
// ROUTE: Downloadable payout statement — a period-bounded accounting
// summary (gross tips, fees, net earnings, withdrawals) for a creator's
// own bookkeeping/tax records. See services/payoutStatement.js for scope
// notes (fiat only; refunds/disputes tracked separately).
//
// GET /api/payouts/statement/:username
// ?month=YYYY-MM                  — a specific calendar month (UTC)
// ?from=YYYY-MM-DD&to=YYYY-MM-DD  — an explicit inclusive range (max 366 days)
// ?format=json|csv                — default json; csv returns a downloadable file
//
// With no period given, defaults to the most recently completed calendar
// month — never a partial in-progress month unless explicitly requested.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/statement/:username', verifyToken, validateUsername, async (req, res) => {
  const { username } = req.params;

  if (req.user.username !== username) {
    return res.status(403).json({ success: false, message: 'Token does not match this account.' });
  }

  const creator = await db.getCreator(username);
  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const { month, from, to, format } = req.query;
  const period = resolvePeriod({ month, from, to });
  if (period.error) {
    return res.status(400).json({ success: false, message: period.error });
  }

  const requestedFormat = String(format || 'json').toLowerCase();
  if (!['json', 'csv', 'pdf'].includes(requestedFormat)) {
    return res.status(400).json({ success: false, message: "format must be 'json', 'csv', or 'pdf'." });
  }

  const allTx = await db.listTransactionsForCreator(username);
  const statement = generateStatement(allTx, {
    username: creator.username,
    currency: creator.currency,
    start: period.start,
    end: period.end,
    label: period.label,
  });

  const filenameLabel = statement.period.label.replace(/[^a-zA-Z0-9_-]+/g, '_');

  if (requestedFormat === 'csv') {
    const csv = statementToCsv(statement);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bayacash-statement-${username}-${filenameLabel}.csv"`);
    return res.status(200).send(csv);
  }

  if (requestedFormat === 'pdf') {
    const pdfBuffer = await statementToPdf(statement);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="bayacash-statement-${username}-${filenameLabel}.pdf"`);
    return res.status(200).send(pdfBuffer);
  }

  return res.status(200).json({ success: true, statement });
});

// ═════════════════════════════════════════════════════════════════════════════
// CRYPTO ROUTES
// ═════════════════════════════════════════════════════════════════════════════
//
// All crypto routes operate on creators.crypto_balances and
// creators.crypto_addresses — completely separate from the fiat
// balance columns (creators.balance, creators.held_balance).
// The platform's 12% treasury (platform_crypto_treasury) is managed
// exclusively by admin routes in routes/admin.js.

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payouts/crypto-address
// Set or update a withdrawal wallet address for a specific coin.
//
// Body: { coin, address }
//   coin    — NOWPayments coin slug e.g. 'btc', 'eth', 'usdttrc20'
//   address — the creator's external wallet address for that coin
//
// A creator who has no address can still receive crypto tips. Tips
// accumulate in crypto_balances. This route just unlocks withdrawal.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/crypto-address', verifyToken, async (req, res) => {
  const { coin, address } = req.body;

  if (!coin || typeof coin !== 'string' || !coin.trim()) {
    return res.status(400).json({ success: false, message: 'coin is required (e.g. "btc", "usdttrc20").' });
  }
  if (!address || typeof address !== 'string' || !address.trim()) {
    return res.status(400).json({ success: false, message: 'address is required.' });
  }

  const normalizedCoin    = coin.trim().toLowerCase();
  const normalizedAddress = address.trim();

  // Basic address sanity — must be at least 20 chars (shortest real addresses
  // are ~26 chars for old Bitcoin). Reject obviously wrong inputs.
  if (normalizedAddress.length < 20) {
    return res.status(400).json({
      success: false,
      message: `"${normalizedAddress}" does not look like a valid ${normalizedCoin.toUpperCase()} address.`,
    });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  await db.setCreatorCryptoAddress(creator.username, normalizedCoin, normalizedAddress);

  console.log(`[payouts/crypto] @${creator.username} set ${normalizedCoin.toUpperCase()} address: ${normalizedAddress}`);

  return res.status(200).json({
    success: true,
    message: `${normalizedCoin.toUpperCase()} withdrawal address saved.`,
    coin:    normalizedCoin,
    address: normalizedAddress,
    note:    'You can now withdraw your ' + normalizedCoin.toUpperCase() + ' earnings to this address.',
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/payouts/crypto-address/:coin
// Remove a withdrawal address for a specific coin.
// ─────────────────────────────────────────────────────────────────────────────
router.delete('/crypto-address/:coin', verifyToken, async (req, res) => {
  const coin = (req.params.coin || '').toLowerCase();
  if (!coin) return res.status(400).json({ success: false, message: 'coin is required.' });

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  await db.removeCreatorCryptoAddress(creator.username, coin);

  return res.status(200).json({
    success: true,
    message: `${coin.toUpperCase()} withdrawal address removed. Tips will still accumulate but you cannot withdraw until you add a new address.`,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payouts/crypto-quote
// Get a fee quote for a crypto withdrawal before committing.
// No PIN required — read-only.
//
// Body: { coin, amount? }
//   coin   — coin slug
//   amount — crypto amount to withdraw (defaults to full balance)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/crypto-quote', verifyToken, async (req, res) => {
  const { coin, amount } = req.body;

  if (!coin) return res.status(400).json({ success: false, message: 'coin is required.' });

  const normalizedCoin = coin.trim().toLowerCase();

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  const currentBalance = new Decimal(creator.cryptoBalances[normalizedCoin] || '0');
  if (currentBalance.lte(0)) {
    return res.status(400).json({
      success: false,
      message: `No ${normalizedCoin.toUpperCase()} balance to withdraw.`,
    });
  }

  const requestedAmount = amount != null
    ? new Decimal(amount)
    : currentBalance;

  if (requestedAmount.lte(0)) {
    return res.status(400).json({ success: false, message: 'Amount must be greater than zero.' });
  }
  if (requestedAmount.gt(currentBalance)) {
    return res.status(400).json({
      success: false,
      message: `Insufficient ${normalizedCoin.toUpperCase()} balance. ` +
               `Available: ${currentBalance.toFixed(8)}, requested: ${requestedAmount.toFixed(8)}.`,
    });
  }

  // NOWPayments payout fee: 1% deducted from sent amount
  let quote;
  try {
    quote = quoteOutbound(requestedAmount.toFixed(8), 'nowpayments', normalizedCoin.toUpperCase(), 8);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const walletAddress = creator.cryptoAddresses[normalizedCoin] || null;

  // ── Consolidation nudge ─────────────────────────────────────────────────
  // If the creator also holds balance in OTHER coins, tell the frontend so
  // it can show a "Convert everything to <coin> first?" popup before they
  // withdraw. Purely informational here — no live rates fetched on this
  // path (that's what crypto-convert-quote is for) so this stays fast.
  const otherCoinsWithBalance = Object.keys(creator.cryptoBalances || {}).filter(
    (c) => c !== normalizedCoin && new Decimal(creator.cryptoBalances[c] || '0').gt(0)
  );

  return res.status(200).json({
    success:           true,
    coin:              normalizedCoin,
    availableBalance:  currentBalance.toFixed(8),
    withdrawAmount:    quote.withdrawAmount,
    providerFee:       quote.providerFee,   // NOWPayments 1% payout fee
    creatorReceives:   quote.creatorReceives, // what arrives at their wallet
    feeDescription:    quote.feeDescription,
    walletAddress,
    hasAddress:        !!walletAddress,
    canWithdraw:       !!walletAddress,
    noAddressNote:     walletAddress ? null :
      `Add your ${normalizedCoin.toUpperCase()} wallet address first via POST /api/payouts/crypto-address`,
    // Frontend: if this is non-empty, show a popup offering to convert these
    // into `coin` via GET/POST /api/payouts/crypto-convert(-quote) before
    // withdrawing — the creator pays NOWPayments' 0.5% fee for that, not you.
    otherCoinsWithBalance,
    canConsolidate:    otherCoinsWithBalance.length > 0,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payouts/crypto-withdraw
// Execute a crypto withdrawal — debits creator balance + sends via NOWPayments.
//
// Body: { coin, amount?, pin }
//   coin   — coin slug
//   amount — crypto amount (defaults to full balance)
//   pin    — payout PIN (same 4-6 digit PIN used for fiat withdrawals)
//
// ISOLATION GUARANTEE:
//   Only creators.crypto_balances[coin] is debited.
//   creators.balance (fiat) is untouched.
//   platform_crypto_treasury is untouched.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/crypto-withdraw', verifyToken, async (req, res) => {
  const { coin, amount, pin } = req.body;

  if (!coin) return res.status(400).json({ success: false, message: 'coin is required.' });

  const normalizedCoin = coin.trim().toLowerCase();

  // Idempotency-Key is REQUIRED — same reasoning and pattern as the fiat
  // /withdraw route: without a stable key, a double-tap or client retry
  // has no way to be recognized as "the same request," and each duplicate
  // would debit the crypto balance and call NOWPayments' payout API again.
  const idempotencyKey = req.header('Idempotency-Key') || null;
  if (!idempotencyKey) {
    return res.status(400).json({
      success: false,
      message: 'Missing required Idempotency-Key header.',
    });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  const existingTx = await db.getTransactionByIdempotencyKey(idempotencyKey);
  if (existingTx) {
    return res.status(200).json({
      success:       true,
      transactionId: existingTx.transactionId,
      status:        existingTx.status,
      message:       'Duplicate request — returning existing withdrawal.',
    });
  }

  // PIN verification — same PIN as fiat withdrawals
  if (!(await verifyPin(creator, pin))) {
    return res.status(401).json({ success: false, message: 'Invalid or missing payout PIN.' });
  }

  // Same identity-verification gate as fiat withdrawals — one KYC status
  // covers both rails, since it's the creator being verified, not the coin.
  const kycBlock = kycBlockReason(creator);
  if (kycBlock) return res.status(kycBlock.status).json(kycBlock.body);

  // Wallet address check — must be set before withdrawal
  const walletAddress = creator.cryptoAddresses[normalizedCoin] || null;
  if (!walletAddress) {
    return res.status(400).json({
      success: false,
      message: `No ${normalizedCoin.toUpperCase()} wallet address configured. ` +
               `Add one via POST /api/payouts/crypto-address before withdrawing.`,
      coin:    normalizedCoin,
    });
  }

  const currentBalance = new Decimal(creator.cryptoBalances[normalizedCoin] || '0');
  if (currentBalance.lte(0)) {
    return res.status(400).json({
      success: false,
      message: `No ${normalizedCoin.toUpperCase()} balance to withdraw.`,
    });
  }

  const requestedAmount = amount != null
    ? new Decimal(amount)
    : currentBalance;

  if (requestedAmount.lte(0)) {
    return res.status(400).json({ success: false, message: 'Amount must be greater than zero.' });
  }
  if (requestedAmount.gt(currentBalance)) {
    return res.status(400).json({
      success: false,
      message: `Insufficient ${normalizedCoin.toUpperCase()} balance. ` +
               `Available: ${currentBalance.toFixed(8)}, requested: ${requestedAmount.toFixed(8)}.`,
    });
  }

  let quote;
  try {
    quote = quoteOutbound(requestedAmount.toFixed(8), 'nowpayments', normalizedCoin.toUpperCase(), 8);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const txId = `wd_${uuidv4()}`;

  // ── Step 0: Insert the pending transaction FIRST, carrying the
  // idempotency key — same reasoning as the fiat /withdraw route: the
  // idempotency_key UNIQUE constraint on this INSERT is the actual dedup
  // gate, not the crypto debit below. If two duplicate requests both pass
  // the pre-check above (a race), only one INSERT can win; the loser
  // returns the winner's transaction and never touches the crypto balance
  // or calls NOWPayments.
  try {
    await db.addTransaction({
      transactionId:   txId,
      type:            'withdrawal',
      idempotencyKey,
      creator:         creator.username,
      currency:        normalizedCoin.toUpperCase(), // coin slug as currency for this record
      withdrawAmount:  quote.withdrawAmount,
      providerFee:     quote.providerFee,
      creatorReceives: quote.creatorReceives,
      feeDescription:  quote.feeDescription,
      providerName:    'nowpayments',
      status:          'pending',
      // Store coin in crypto_coin column so this withdrawal is identifiable as crypto
      cryptoCoin:      normalizedCoin,
    });
  } catch (err) {
    if (err.isIdempotencyConflict) {
      const winner = await db.getTransactionByIdempotencyKey(idempotencyKey);
      if (winner) {
        return res.status(200).json({
          success:       true,
          transactionId: winner.transactionId,
          status:        winner.status,
          message:       'Duplicate request — returning existing withdrawal.',
        });
      }
    }
    throw err;
  }

  // ── Step 1: Debit creator crypto balance BEFORE calling NOWPayments ────────
  // debitCreatorCrypto() uses SELECT...FOR UPDATE to prevent concurrent
  // withdrawals from the same balance racing each other. Only the request
  // that won the transaction-row insert above ever reaches this point.
  let newBalance;
  try {
    newBalance = await db.debitCreatorCrypto(creator.username, normalizedCoin, requestedAmount.toFixed(8));
  } catch (err) {
    await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
    return res.status(400).json({ success: false, message: err.message });
  }

  // ── Step 2: Send crypto via NOWPayments payout API ─────────────────────────
  // Same split as the fiat /withdraw route: disburse (external, money-moving)
  // and the ledger write are separate failure domains. Only a failure of
  // nowpayments.disburse() itself may trigger the crypto-balance refund —
  // a DB write failing AFTER a successful send must never be treated as a
  // failed disbursement (that would refund a balance for crypto that's
  // already left the platform).
  let result;
  try {
    result = await nowpayments.disburse(
      txId,
      quote.creatorReceives, // send NET amount after NOWPayments fee
      normalizedCoin,
      walletAddress
    );
  } catch (err) {
    // Same permanent/transient split as the fiat withdraw route above.
    if (err instanceof PermanentPayoutError) {
      console.error(`[crypto-withdraw] ${txId} permanently failed — restoring balance:`, err.message);
      try {
        await db.refundCreatorCrypto(creator.username, normalizedCoin, requestedAmount.toFixed(8));
      } catch (refundErr) {
        console.error(`[crypto-withdraw] CRITICAL — balance refund failed for ${txId}:`, refundErr.message);
      }
      await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});

      return res.status(502).json({
        success:       false,
        transactionId: txId,
        message:       `Crypto withdrawal failed: ${err.message}. Your ${normalizedCoin.toUpperCase()} balance has been restored.`,
      });
    }

    console.warn(`[crypto-withdraw] ${txId} failed transiently — queued for automatic retry:`, err.message);
    try {
      await enqueueCryptoRetry(txId, {
        username:     creator.username,
        requested:    requestedAmount.toFixed(8),
        coin:         normalizedCoin,
        amount:       quote.creatorReceives,
        walletAddress,
      }, err);
    } catch (queueErr) {
      console.error(`[crypto-withdraw] CRITICAL — failed to enqueue retry for ${txId}, refunding instead:`, queueErr.message);
      await db.refundCreatorCrypto(creator.username, normalizedCoin, requestedAmount.toFixed(8)).catch(() => {});
      await db.updateTransaction(txId, { status: 'failed' }).catch(() => {});
      return res.status(502).json({
        success:       false,
        transactionId: txId,
        message:       `Crypto withdrawal failed: ${err.message}. Your ${normalizedCoin.toUpperCase()} balance has been restored.`,
      });
    }

    return res.status(202).json({
      success:       true,
      transactionId: txId,
      status:        'retrying',
      coin:          normalizedCoin,
      message:       `Your withdrawal hit a temporary issue and will be retried automatically over the next few hours. No action needed.`,
    });
  }

  // The crypto is sent. Nothing below may trigger a refund — any failure
  // here is a ledger bookkeeping problem needing reconciliation, not a
  // failed disbursement.
  try {
    await db.updateTransaction(txId, {
      status:      result.status,
      providerRef: result.reference,
    });

    console.log(
      `[crypto-withdraw] ${txId} → ${result.status} ` +
      `@${creator.username} ${quote.creatorReceives} ${normalizedCoin.toUpperCase()} ` +
      `→ ${walletAddress}`
    );

    return res.status(200).json({
      success:         true,
      transactionId:   txId,
      status:          result.status,
      coin:            normalizedCoin,
      withdrawAmount:  quote.withdrawAmount,
      providerFee:     quote.providerFee,
      creatorReceives: quote.creatorReceives,
      walletAddress,
      newCryptoBalance: newBalance,
      message: result.status === 'success'
        ? `${quote.creatorReceives} ${normalizedCoin.toUpperCase()} sent to ${walletAddress}.`
        : `Withdrawal of ${quote.creatorReceives} ${normalizedCoin.toUpperCase()} queued to ${walletAddress}. Usually arrives within minutes.`,
    });
  } catch (ledgerErr) {
    console.error(
      `[crypto-withdraw] CRITICAL — ${txId} disbursed successfully (provider ref: ${result.reference}, ` +
      `status: ${result.status}) but the ledger write failed — needs manual reconciliation:`,
      ledgerErr.message
    );

    return res.status(200).json({
      success:         true,
      transactionId:   txId,
      status:          result.status,
      coin:            normalizedCoin,
      withdrawAmount:  quote.withdrawAmount,
      providerFee:     quote.providerFee,
      creatorReceives: quote.creatorReceives,
      walletAddress,
      newCryptoBalance: newBalance,
      message: `${quote.creatorReceives} ${normalizedCoin.toUpperCase()} sent to ${walletAddress}. ` +
        `(Your records may take a moment to update — the payout itself has gone through.)`,
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payouts/crypto-convert-quote?toCoin=btc
// Nudges a creator toward consolidating before withdrawal: if they hold
// balance in more than one coin, this returns a live quote for converting
// every OTHER coin's balance into toCoin, coin by coin. The frontend uses
// this to show a "Convert everything to BTC?" popup when they go to
// withdraw and have scattered balances.
//
// Query: toCoin (required) — the coin the creator wants to consolidate into.
//
// This is read-only — it fetches live NOWPayments rates but moves no money.
// NOWPayments' 0.5% conversion fee is shown up front and is ALWAYS paid by
// the creator (deducted from what they'd receive in toCoin), never the
// platform. If NOWPAYMENTS_API_KEY isn't configured, this fails clearly
// instead of guessing a rate.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/crypto-convert-quote', verifyToken, async (req, res) => {
  const { toCoin } = req.query;
  if (!toCoin) return res.status(400).json({ success: false, message: 'toCoin is required.' });

  const normalizedToCoin = toCoin.trim().toLowerCase();

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  const balances = creator.cryptoBalances || {};
  const otherCoins = Object.keys(balances).filter(
    (c) => c !== normalizedToCoin && new Decimal(balances[c] || '0').gt(0)
  );

  if (otherCoins.length === 0) {
    return res.status(200).json({
      success: true,
      toCoin:  normalizedToCoin,
      quotes:  [],
      message: `No other coin balances to convert into ${normalizedToCoin.toUpperCase()}.`,
    });
  }

  const quotes = [];
  const errors = [];
  for (const fromCoin of otherCoins) {
    try {
      const quote = await nowpayments.getConversionEstimate(fromCoin, normalizedToCoin, balances[fromCoin]);
      quotes.push(quote);
    } catch (err) {
      errors.push({ fromCoin, message: err.message });
    }
  }

  return res.status(200).json({
    success: true,
    toCoin:  normalizedToCoin,
    quotes,   // [{ fromCoin, toCoin, fromAmount, grossEstimate, fee, netAmount }, ...]
    errors,   // any coin whose live rate couldn't be fetched — shown, not silently dropped
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payouts/crypto-convert
// Executes a coin-to-coin conversion of the creator's own balance.
//
// Body: { fromCoin, toCoin, amount?, pin }
//   fromCoin — coin to convert FROM (required)
//   toCoin   — coin to convert TO   (required)
//   amount   — amount of fromCoin to convert (defaults to full balance)
//   pin      — payout PIN (same PIN used for withdrawals — this moves the
//              creator's own money, so it gets the same protection)
//
// The creator pays NOWPayments' 0.5% conversion fee — it comes out of the
// amount they receive in toCoin. platform_crypto_treasury is never touched.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/crypto-convert', verifyToken, async (req, res) => {
  const { fromCoin, toCoin, amount, pin } = req.body;

  if (!fromCoin) return res.status(400).json({ success: false, message: 'fromCoin is required.' });
  if (!toCoin)   return res.status(400).json({ success: false, message: 'toCoin is required.' });

  const normalizedFrom = fromCoin.trim().toLowerCase();
  const normalizedTo   = toCoin.trim().toLowerCase();

  if (normalizedFrom === normalizedTo) {
    return res.status(400).json({ success: false, message: 'fromCoin and toCoin must be different.' });
  }

  const creator = await db.getCreator(req.user.username);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  // Same PIN gate as withdrawals — this moves real balance, just internally.
  if (!(await verifyPin(creator, pin))) {
    return res.status(401).json({ success: false, message: 'Invalid or missing payout PIN.' });
  }

  const currentBalance = new Decimal(creator.cryptoBalances[normalizedFrom] || '0');
  if (currentBalance.lte(0)) {
    return res.status(400).json({
      success: false,
      message: `No ${normalizedFrom.toUpperCase()} balance to convert.`,
    });
  }

  const requestedAmount = amount != null ? new Decimal(amount) : currentBalance;

  if (requestedAmount.lte(0)) {
    return res.status(400).json({ success: false, message: 'Amount must be greater than zero.' });
  }
  if (requestedAmount.gt(currentBalance)) {
    return res.status(400).json({
      success: false,
      message: `Insufficient ${normalizedFrom.toUpperCase()} balance. ` +
               `Available: ${currentBalance.toFixed(8)}, requested: ${requestedAmount.toFixed(8)}.`,
    });
  }

  // Live quote, fetched fresh right before executing — never reuse a stale
  // quote from crypto-convert-quote, since rates move between requests.
  let quote;
  try {
    quote = await nowpayments.getConversionEstimate(normalizedFrom, normalizedTo, requestedAmount.toFixed(8));
  } catch (err) {
    return res.status(502).json({ success: false, message: `Could not get a live conversion rate: ${err.message}` });
  }

  // ── Step 0: Reserve (debit) the from_coin balance BEFORE touching NOWPayments ──
  // Same principle as /withdraw and /crypto-withdraw: debit the ledger under
  // a row lock first, only then call the external, money-moving API. This
  // used to be reversed — the balance check above (currentBalance.gt/lte)
  // was a plain unlocked read, and the actual debit only happened later,
  // inside finalizeConversion(), once NOWPayments confirmed the trade. That
  // let two concurrent conversion requests for the same coin both pass the
  // initial check, both execute REAL trades at NOWPayments, and then only
  // one could ever win the finalize-time debit — permanently stranding the
  // other's already-executed trade with no automatic recovery. Reserving the
  // funds here means a second concurrent request now fails this debit and
  // never reaches NOWPayments at all.
  try {
    await db.debitCreatorCrypto(creator.username, normalizedFrom, quote.fromAmount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  // ── Step 1: Execute the REAL conversion at NOWPayments ─────────────────────
  // This actually moves BayaCash's Custody holdings from fromCoin to toCoin.
  // The from_coin balance above is already reserved — if this call fails,
  // no trade happened at NOWPayments, so it's safe (and necessary) to
  // refund the reservation immediately.
  let execResult;
  try {
    execResult = await nowpayments.executeConversion(normalizedFrom, normalizedTo, quote.fromAmount);
  } catch (err) {
    try {
      await db.refundCreatorCrypto(creator.username, normalizedFrom, quote.fromAmount);
    } catch (refundErr) {
      console.error(`[crypto-convert] CRITICAL — reservation refund failed for @${creator.username} after executeConversion error:`, refundErr.message);
    }
    return res.status(502).json({ success: false, message: `Conversion could not be started: ${err.message}` });
  }

  const conversionId = `conv_${uuidv4()}`;
  await db.createPendingConversion({
    conversionId,
    username:      creator.username,
    providerId:    execResult.providerId,
    fromCoin:      normalizedFrom,
    toCoin:        normalizedTo,
    fromAmount:    quote.fromAmount,
    grossEstimate: quote.grossEstimate,
    feeAmount:     quote.fee,
  });

  // ── Step 2: Try to resolve it immediately ──────────────────────────────────
  // NOWPayments conversions are usually near-instant, so we poll a handful
  // of times inline for a snappy response — but we NEVER touch the ledger
  // until NOWPayments itself confirms FINISHED. If it doesn't resolve within
  // this window, we leave it pending and the creator (or a background job)
  // can check GET /api/payouts/crypto-convert/:conversionId/status later —
  // finalizeConversion() guarantees the credit is only ever applied once.
  let finalStatus = execResult.status;
  let toAmount = execResult.toAmount;

  if (finalStatus !== 'success' && execResult.providerId) {
    for (let attempt = 0; attempt < 5 && finalStatus === 'pending'; attempt++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const polled = await nowpayments.getConversionStatus(execResult.providerId);
        finalStatus = polled.status;
        toAmount = polled.toAmount ?? toAmount;
      } catch (pollErr) {
        console.warn(`[crypto-convert] Status poll failed for ${conversionId}:`, pollErr.message);
        break; // leave it pending — the status endpoint can pick this up later
      }
    }
  }

  if (finalStatus === 'failed') {
    // The from_coin amount was reserved (debited) before the trade was
    // submitted (Step 0 above) — refund it now that NOWPayments has
    // rejected the conversion, rather than leaving it stranded.
    // failConversionAndRefund() sets status='failed' itself (and guards
    // against a double refund via that same status check), so it must be
    // called instead of, not after, a separate updateConversionStatus call.
    let refundResult;
    try {
      refundResult = await db.failConversionAndRefund(conversionId);
    } catch (refundErr) {
      console.error(`[crypto-convert] CRITICAL — refund failed for rejected conversion ${conversionId}:`, refundErr.message);
    }
    return res.status(502).json({
      success: false,
      conversionId,
      message: 'NOWPayments rejected the conversion. Your balance has been restored.',
      newFromBalance: refundResult?.fromBalance,
    });
  }

  if (finalStatus === 'success' && toAmount) {
    try {
      const result = await db.finalizeConversion(conversionId, toAmount);
      console.log(
        `[crypto-convert] @${creator.username} ${quote.fromAmount} ${normalizedFrom.toUpperCase()} ` +
        `→ ${toAmount} ${normalizedTo.toUpperCase()} (conversion: ${conversionId})`
      );
      return res.status(200).json({
        success:         true,
        conversionId,
        status:          'success',
        fromCoin:        normalizedFrom,
        toCoin:          normalizedTo,
        convertedAmount: quote.fromAmount,
        grossEstimate:   quote.grossEstimate,
        fee:             quote.fee,
        netAmount:       toAmount,
        newFromBalance:  result.fromBalance,
        newToBalance:    result.toBalance,
        message: `Converted ${quote.fromAmount} ${normalizedFrom.toUpperCase()} → ` +
                 `${toAmount} ${normalizedTo.toUpperCase()}.`,
      });
    } catch (err) {
      // NOWPayments finished the trade but our own ledger update failed —
      // do NOT tell the creator this failed (their coins really did move at
      // NOWPayments). Leave the row pending so the status endpoint retries
      // finalizeConversion() rather than silently losing the credit.
      console.error(`[crypto-convert] CRITICAL — ledger finalize failed after NOWPayments confirmed ${conversionId}:`, err.message);
      return res.status(202).json({
        success:      true,
        conversionId,
        status:       'processing',
        message:      'Your conversion was confirmed by NOWPayments and is finishing up on our side — check status shortly.',
      });
    }
  }

  // Still pending after the inline polling window — NOWPayments hasn't
  // finished yet, but nothing has been lost: no ledger entry exists until
  // finalizeConversion() runs, which only happens once status is confirmed.
  return res.status(202).json({
    success:      true,
    conversionId,
    status:       'processing',
    fromCoin:     normalizedFrom,
    toCoin:       normalizedTo,
    message: `Conversion submitted and is still processing at NOWPayments. ` +
             `Check GET /api/payouts/crypto-convert/${conversionId}/status in a moment.`,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payouts/crypto-convert/:conversionId/status
// Polls NOWPayments for a conversion that didn't resolve immediately, and
// finalizes the ledger credit the moment it's confirmed. Safe to call
// repeatedly — finalizeConversion() only ever applies the credit once.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/crypto-convert/:conversionId/status', verifyToken, async (req, res) => {
  const { conversionId } = req.params;

  const conv = await db.getConversion(conversionId);
  if (!conv) return res.status(404).json({ success: false, message: 'Conversion not found.' });
  if (conv.creator_username !== req.user.username) {
    return res.status(403).json({ success: false, message: 'Not your conversion.' });
  }

  if (conv.status === 'success' || conv.status === 'failed') {
    return res.status(200).json({
      success: true,
      conversionId,
      status:  conv.status,
      fromCoin: conv.from_coin,
      toCoin:   conv.to_coin,
      fromAmount: conv.from_amount,
      toAmount:   conv.to_amount,
    });
  }

  if (!conv.provider_id) {
    return res.status(200).json({ success: true, conversionId, status: 'processing' });
  }

  try {
    const polled = await nowpayments.getConversionStatus(conv.provider_id);

    if (polled.status === 'failed') {
      // Refund the from_coin amount reserved at request time — see the
      // matching comment in POST /crypto-convert's inline failure branch.
      try {
        await db.failConversionAndRefund(conversionId);
      } catch (refundErr) {
        console.error(`[crypto-convert/status] CRITICAL — refund failed for rejected conversion ${conversionId}:`, refundErr.message);
      }
      return res.status(200).json({ success: true, conversionId, status: 'failed' });
    }

    if (polled.status === 'success' && polled.toAmount) {
      const result = await db.finalizeConversion(conversionId, polled.toAmount);
      return res.status(200).json({
        success:  true,
        conversionId,
        status:   'success',
        toAmount: polled.toAmount,
        newFromBalance: result.fromBalance,
        newToBalance:   result.toBalance,
      });
    }

    return res.status(200).json({ success: true, conversionId, status: 'processing' });
  } catch (err) {
    console.error(`[crypto-convert/status] Poll failed for ${conversionId}:`, err.message);
    return res.status(502).json({ success: false, message: 'Could not check conversion status right now — try again shortly.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payouts/crypto-conversions
// The creator-facing history list for coin-to-coin conversions — the
// counterpart to GET /history/:username for withdrawals and
// GET /api/v1/transactions for tips. Every other money-movement type in
// this app has a list view; this one was built at the db layer
// (db.listConversionsForCreator(), backed by idx_crypto_conversions_creator)
// but never exposed via a route — a creator could quote a conversion,
// execute one, and poll ONE conversion by ID, but had no way to see the
// full history. This just wires the existing query up.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/crypto-conversions', verifyToken, async (req, res) => {
  const rows = await db.listConversionsForCreator(req.user.username);

  const conversions = rows.map(row => ({
    conversionId:   row.conversion_id,
    fromCoin:       row.from_coin,
    toCoin:         row.to_coin,
    fromAmount:     row.from_amount,
    grossEstimate:  row.gross_estimate,
    feeAmount:      row.fee_amount,
    toAmount:       row.to_amount,
    status:         row.status,
    createdAt:      row.created_at,
    updatedAt:      row.updated_at,
  }));

  return res.status(200).json({ success: true, count: conversions.length, conversions });
});

module.exports = router;

// Exported purely for unit testing (tests/kycGate.test.js) — same convention
// as routes/webhooks.js exporting creditCreatorIfNeeded. Pure function, no
// DB access, so it's cheap to test in isolation from the route it gates.
module.exports.kycBlockReason = kycBlockReason;
module.exports.resolvePayoutProvider = resolvePayoutProvider;
// Shared with routes/webhooks.js POST /dojah — both entry points into the
// widget's auto-verify decision must use the exact same rule (see
// applyWidgetKycResult's own comment above for why).
module.exports.applyWidgetKycResult = applyWidgetKycResult;
