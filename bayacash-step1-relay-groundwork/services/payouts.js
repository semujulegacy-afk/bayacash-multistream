// services/payouts.js
//
// Real money disbursement — sends actual funds to creator's registered handle.
//
// SUPPORTED RAILS:
//   PawaPay     → 20 African countries (mobile money — MTN, Airtel, M-Pesa, Vodacom,
//                  Tigo, Orange, EcoCash, Togocel, MVola, Unitel, TNM, Expresso, Free,
//                  Halotel, TMCEL, Moov, Unitel, and more)
//   Paystack    → NG, ZA + bank/mobile fallback for non-PawaPay West Africa
//   MercadoPago → BR, MX, CO, AR, CL, PE  (Pix / local bank transfer)
//   Xendit      → ID, PH, MY, TH, VN, SG  (bank / e-wallet disbursement)
//   Stripe      → everywhere else          (Connect transfers to creator connected accounts)
//
// ALL AMOUNT MATH uses Decimal.js — no parseFloat() float bleed.

// Shared axios instance with a 15s timeout — same client every payment
// provider module uses, so a hung Paystack/MercadoPago/Stripe transfer call
// can't block a withdrawal request indefinitely (see services/httpClient.js).
const axios   = require('./httpClient');
const Decimal = require('decimal.js');
const { disburse: xenditDisburse } = require('./providers/xendit');
const pawapay = require('./providers/pawapay');
const { toStripeAmount } = require('./providers/stripe');
const { PermanentPayoutError } = require('./payoutErrors');

// ── Safe subunit helpers ──────────────────────────────────────────────────────

// Standard 2-decimal currencies → multiply by 100 for subunits.
// Used for Paystack transfers, whose currencies (NGN, GHS, ZAR) are always
// 2-decimal, so a flat ×100 is always correct there.
function toSubunits(amount) {
  return new Decimal(amount).times(100).toDecimalPlaces(0).toNumber();
}

// ── Region sets ───────────────────────────────────────────────────────────────

// All 20 PawaPay-covered African countries
const PAWAPAY_COUNTRIES = new Set([
  'UG', 'KE', 'TZ', 'RW', 'MZ', 'MW', 'ZM', 'ZW', // East Africa
  'GH', 'SN', 'CI', 'TG', 'BJ',                     // West Africa
  'CM', 'CD', 'CG', 'GA', 'AO',                     // Central Africa
  'MG',                                               // Indian Ocean
]);

// Paystack handles Nigeria + South Africa (not covered by PawaPay)
const PAYSTACK_COUNTRIES = new Set(['NG', 'ZA']);

const LATAM = new Set(['BR', 'MX', 'CO', 'AR', 'CL', 'PE']);
const SEA   = new Set(['ID', 'PH', 'MY', 'TH', 'VN', 'SG']);

// ── Main dispatch ─────────────────────────────────────────────────────────────

/**
 * Send real money to a creator.
 *
 * @param {object} params
 * @param {string} params.payoutId      - unique payout transaction ID (wd_xxx)
 * @param {string} params.country       - ISO-2 country code of creator
 * @param {string} params.currency      - ISO currency code
 * @param {string} params.amount        - NET amount to SEND (creatorReceives after fee)
 * @param {string} params.payoutHandle  - phone / bank JSON / pix key / wallet number / acct_xxx
 * @param {string} [params.payoutMethod] - 'MOBILE_MONEY' | 'BANK_TRANSFER' (used by some providers)
 * @param {string} [params.bankCode]    - provider bank/e-wallet code (required for Xendit)
 * @returns {{ status: 'success'|'pending', reference: string }}
 */
async function disburseFunds({ payoutId, country, currency, amount, payoutHandle, payoutMethod, bankCode }) {
  if (PAWAPAY_COUNTRIES.has(country)) return pawapayPayout(payoutId, amount, currency, payoutHandle, country);
  if (PAYSTACK_COUNTRIES.has(country)) return paystackPayout(payoutId, amount, currency, payoutHandle);
  if (LATAM.has(country))              return mercadopagoPayout(payoutId, amount, currency, payoutHandle);
  if (SEA.has(country))                return xenditPayout(payoutId, amount, currency, payoutHandle, bankCode);
  return stripePayout(payoutId, amount, currency, payoutHandle);
}

// ── Xendit — Southeast Asia ───────────────────────────────────────────────────
//
// payoutHandle: JSON string — one of these two formats:
//
//   Bank account:
//   '{"bankCode":"BCA","accountNumber":"1234567890","accountName":"Jane Doe"}'
//
//   E-wallet (GCash, OVO, DANA, GoPay, etc.):
//   '{"bankCode":"GCASH","accountNumber":"09171234567","accountName":"Jane Doe"}'
//
// bankCode examples by country:
//   Indonesia (IDR): BCA, BNI, BRI, MANDIRI, OVO, DANA, GOPAY, SHOPEEPAY
//   Philippines (PHP): GCASH, PAYMAYA, BDO, BPI, METROBANK
//   Malaysia (MYR): MAYBANK, CIMB, PUBLIC_BANK, DUITNOW
//   Thailand (THB): BANGKOK_BANK, KBANK, PROMPTPAY, SCB
//   Vietnam (VND): VIETCOMBANK, TECHCOMBANK, MOMO, BIDV
//   Singapore (SGD): DBS, OCBC, UOB, PAYNOW

async function xenditPayout(payoutId, amount, currency, payoutHandle, bankCodeFallback) {
  let parsed;
  try {
    parsed = JSON.parse(payoutHandle);
  } catch {
    if (!bankCodeFallback) {
      // Malformed handle — retrying this exact request will fail identically
      // every time until the creator fixes their payout configuration.
      throw new PermanentPayoutError(
        'Xendit payout requires a JSON payoutHandle: ' +
        '{"bankCode":"GCASH","accountNumber":"09171234567","accountName":"Jane Doe"}. ' +
        'Creator must update their payout configuration.'
      );
    }
    parsed = {
      bankCode:      bankCodeFallback,
      accountNumber: payoutHandle.replace(/^\+/, ''),
      accountName:   'Creator',
    };
  }

  const { bankCode, accountNumber, accountName } = parsed;
  if (!bankCode || !accountNumber) {
    throw new PermanentPayoutError('Xendit payout requires bankCode and accountNumber in payoutHandle.');
  }

  return xenditDisburse({
    disbursementId: payoutId,
    amount,
    currency,
    bankCode,
    accountNumber,
    accountName: accountName || 'Creator',
  });
}

// ── PawaPay — 20 African countries mobile money payouts ───────────────────────
//
// payoutHandle: phone number in international format without "+", e.g. "256771234567"
//
// PawaPay auto-detects the operator (correspondent) from the MSISDN via
// detectCorrespondent(). No need for creators to select their network.
//
// Supported countries:
//   East Africa:    UG (MTN/Airtel), KE (M-Pesa), TZ (Vodacom/Airtel/Tigo/Halotel),
//                   RW (MTN/Airtel), MZ (M-Pesa/TMCEL), MW (TNM/Airtel),
//                   ZM (MTN/Airtel), ZW (EcoCash)
//   West Africa:    GH (MTN/Vodafone/AirtelTigo), SN (Orange/Expresso/Free),
//                   CI (MTN/Orange), TG (Togocel/Moov), BJ (MTN/Moov)
//   Central Africa: CM (MTN/Orange), CD (M-Pesa/Airtel/Orange),
//                   CG (Airtel/MTN), GA (Airtel), AO (Unitel)
//   Indian Ocean:   MG (MVola/Airtel/Orange)

async function pawapayPayout(payoutId, amount, currency, phoneNumber, country) {
  return pawapay.disburse(payoutId, amount, currency, phoneNumber, country);
}

// ── Paystack — Nigeria + South Africa ────────────────────────────────────────
//
// payoutHandle formats:
//   Phone string:  "+2348012345678"  → mobile money
//   JSON string:   '{"type":"nuban","name":"Jane","account_number":"0123456789","bank_code":"058"}'
//                                     → bank (NUBAN) transfer

async function paystackPayout(payoutId, amount, currency, payoutHandle) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;
  if (!secretKey) {
    // Missing key is a platform config error, not a network hiccup — will
    // never resolve itself on a retry timer, only by ops setting the key.
    throw new PermanentPayoutError('PAYSTACK_SECRET_KEY is not configured. Cannot disburse funds — this would otherwise silently debit the creator without sending real money.');
  }

  const headers = { Authorization: `Bearer ${secretKey}` };

  let recipientPayload;
  if (payoutHandle.trim().startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(payoutHandle);
    } catch {
      throw new PermanentPayoutError(
        'Paystack bank payout requires a valid JSON payoutHandle: ' +
        '{"type":"nuban","name":"Jane","account_number":"0123456789","bank_code":"058"}. ' +
        'Creator must update their payout configuration.'
      );
    }
    recipientPayload = {
      type:           parsed.type || 'nuban',
      name:           parsed.name,
      account_number: parsed.account_number,
      bank_code:      parsed.bank_code,
      currency:       currency.toUpperCase(),
    };
  } else {
    recipientPayload = {
      type:           'mobile_money',
      name:           'Creator',
      account_number: payoutHandle.replace(/^\+/, ''),
      bank_code:      currencyToMobileMoneyBank(currency),
      currency:       currency.toUpperCase(),
    };
  }

  // Step 1 — create transfer recipient
  const recipientRes = await axios.post(
    'https://api.paystack.co/transferrecipient',
    recipientPayload,
    { headers }
  );
  const recipientCode = recipientRes.data?.data?.recipient_code;
  if (!recipientCode) throw new Error('Paystack: failed to create transfer recipient');

  // Step 2 — initiate transfer
  const transferRes = await axios.post('https://api.paystack.co/transfer', {
    source:    'balance',
    amount:    toSubunits(amount),
    recipient: recipientCode,
    reference: payoutId,
    reason:    'BayaCash earnings withdrawal',
  }, { headers });

  const status = transferRes.data?.data?.status;
  return {
    status:    status === 'success' ? 'success' : 'pending',
    reference: transferRes.data?.data?.transfer_code || payoutId,
  };
}

function currencyToMobileMoneyBank(currency) {
  const map = { NGN: 'MTN', GHS: 'MTN', ZAR: 'FNB' };
  return map[currency] || 'MTN';
}

// ── Mercado Pago — Latin America ──────────────────────────────────────────────
//
// payoutHandle = Pix key (email, phone, CPF, or random EVP key)

async function mercadopagoPayout(payoutId, amount, currency, pixKeyOrHandle) {
  const token = process.env.MERCADOPAGO_ACCESS_TOKEN;
  if (!token) {
    throw new PermanentPayoutError('MERCADOPAGO_ACCESS_TOKEN is not configured. Cannot disburse funds — this would otherwise silently debit the creator without sending real money.');
  }

  function detectPixKeyType(key) {
    if (/^\+?[0-9]{10,15}$/.test(key))           return 'phone';
    if (/^[0-9]{11}$/.test(key))                  return 'cpf';
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key))  return 'email';
    return 'evp';
  }

  const res = await axios.post(
    'https://api.mercadopago.com/v1/account/bank_transfers',
    {
      external_reference: payoutId,
      amount:             new Decimal(amount).toDecimalPlaces(2).toNumber(),
      currency_id:        currency.toUpperCase(),
      receiver: {
        pix_key:      pixKeyOrHandle,
        pix_key_type: detectPixKeyType(pixKeyOrHandle),
      },
      description: 'BayaCash creator payout',
    },
    {
      headers: {
        Authorization:       `Bearer ${token}`,
        'X-Idempotency-Key': payoutId,
        'Content-Type':      'application/json',
      },
    }
  );

  const status = res.data?.status;
  return {
    status:    ['approved', 'settled', 'processed'].includes(status) ? 'success' : 'pending',
    reference: String(res.data?.id || payoutId),
  };
}

// ── Stripe — global fallback via Connect transfers ────────────────────────────
//
// payoutHandle must be a Stripe Connect account ID: "acct_1ABC2DEF3GHI"
// Creators must complete Stripe Connect onboarding before receiving payouts.

async function stripePayout(payoutId, amount, currency, stripeHandle) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new PermanentPayoutError('STRIPE_SECRET_KEY is not configured. Cannot disburse funds — this would otherwise silently debit the creator without sending real money.');
  }

  if (!stripeHandle || !stripeHandle.startsWith('acct_')) {
    throw new PermanentPayoutError(
      `Stripe payout requires a connected account ID (acct_xxx). ` +
      `payoutHandle "${stripeHandle}" is not a valid Stripe Connect account. ` +
      `Creator must complete Stripe Connect onboarding first: https://stripe.com/docs/connect/express-accounts`
    );
  }

  const stripe = require('stripe')(secretKey);

  // Zero-decimal currencies (UGX, KES, TZS, etc.) must be passed to Stripe
  // as-is, not multiplied by 100 — reuses the same ZERO_DECIMAL_CURRENCIES-
  // aware conversion services/providers/stripe.js already uses for inbound
  // charges, so the two directions can never drift out of sync again.
  // idempotencyKey (request-option, not metadata) is what makes retries of
  // this exact payoutId safe — without it, Stripe treats a retried
  // transfers.create() call as a brand-new transfer. This closes the
  // double-payout gap where a retry after a partial failure (e.g. the
  // transfer succeeded but the following DB write threw) would otherwise
  // send the same payout twice.
  const transfer = await stripe.transfers.create({
    amount:         toStripeAmount(amount, currency),
    currency:       currency.toLowerCase(),
    destination:    stripeHandle,
    transfer_group: payoutId,
    metadata:       { payoutId, source: 'bayacash' },
  }, {
    idempotencyKey: payoutId,
  });

  return {
    status:    transfer.id ? 'pending' : 'failed',
    reference: transfer.id,
  };
}

module.exports = { disburseFunds, PermanentPayoutError };
