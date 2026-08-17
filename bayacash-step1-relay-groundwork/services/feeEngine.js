// services/feeEngine.js
//
// Single source of truth for all fee calculations.
//
// INBOUND (fan tips):
//   Fan pays: tipAmount + networkFee
//   Platform receives: tipAmount  (provider deducts networkFee from the total)
//   Platform keeps:    tipAmount × 12%
//   Creator gets:      tipAmount × 88%
//
//   networkFee is calculated so that after the provider deducts its percentage,
//   exactly `tipAmount` lands in our account:
//     totalCharge = (tipAmount + flat) / (1 − rate)   [then apply cap if any]
//     networkFee  = totalCharge − tipAmount
//
// OUTBOUND (creator withdraws):
//   Creator requests: withdrawAmount
//   Provider fee:     calculated from outbound schedule
//   Creator receives: withdrawAmount − providerFee
//   Platform keeps:   its 12% already taken at tip time — untouched here.

const Decimal = require('decimal.js');
const path = require('path');

// Load fee config from JSON — editable without code changes.
// Re-read on each require() call so a process restart picks up changes.
let _cfg;
function cfg() {
  if (!_cfg) {
    _cfg = require(path.join(__dirname, 'feeConfig.json'));
  }
  return _cfg;
}

// Reload config (call after editing feeConfig.json at runtime if needed)
function reloadConfig() {
  delete require.cache[require.resolve(path.join(__dirname, 'feeConfig.json'))];
  _cfg = null;
}

const PLATFORM_RATE = new Decimal('0.12'); // 12% platform cut

// ── Helpers ──────────────────────────────────────────────────────────────────

function getFlat(schedule, currency) {
  // Some providers only charge the flat fee for specific currencies (e.g. NGN 100).
  // For other currencies the flat fee is 0.
  if (!schedule.flat || schedule.flat === 0) return new Decimal('0');
  if (schedule.flatCurrencies && !schedule.flatCurrencies.includes(currency.toUpperCase())) {
    return new Decimal(schedule.flatOtherCurrencies ?? 0);
  }
  return new Decimal(schedule.flat);
}

function getCap(schedule, currency) {
  if (!schedule.cap) return null;
  if (schedule.capCurrencies && !schedule.capCurrencies.includes(currency.toUpperCase())) {
    return null; // cap only applies to listed currencies
  }
  return new Decimal(schedule.cap);
}

// ── Inbound: what the fan pays ───────────────────────────────────────────────

/**
 * Calculate the exact provider network fee the fan must pay on top of the tip.
 *
 * The gross-up formula ensures that after the provider deducts its fee,
 * exactly `tipAmount` lands in BayaCash's account for the 88/12 split.
 *
 * Formula: totalCharge = (tipAmount + flat) / (1 - rate)
 *          networkFee  = totalCharge - tipAmount
 *
 * @param {string|number} tipAmount   - The amount the fan intends to tip
 * @param {string}        providerName - e.g. 'paystack', 'pawapay'
 * @param {string}        currency     - ISO currency code e.g. 'NGN', 'UGX'
 * @returns {{
 *   tipAmount:      string,  // what lands in BayaCash after provider deduction
 *   networkFee:     string,  // extra the fan pays to cover provider cost
 *   totalCharge:    string,  // tipAmount + networkFee = what fan is charged
 *   platformFee:    string,  // 12% of tipAmount
 *   creatorReceives:string,  // 88% of tipAmount
 *   providerName:   string,
 *   feeDescription: string,
 *   rateUsed:       number,
 *   flatUsed:       string
 * }}
 */
function quoteInbound(tipAmount, providerName, currency) {
  const schedule = cfg().inbound[providerName];
  if (!schedule) throw new Error(`Unknown inbound provider: ${providerName}`);

  const tip      = new Decimal(tipAmount);
  const rate     = new Decimal(schedule.rate);
  const flat     = getFlat(schedule, currency);
  const cap      = getCap(schedule, currency);

  // Gross-up: totalCharge is what the fan pays so that after the provider
  // takes (rate × totalCharge + flat), exactly `tip` remains.
  let totalCharge = tip.plus(flat).dividedBy(new Decimal('1').minus(rate));

  // If a cap exists, check whether the uncapped fee exceeds it.
  // If it does, the provider takes less than their percentage — the fan pays less.
  const uncappedFee = totalCharge.minus(tip);
  if (cap && uncappedFee.gt(cap)) {
    // Fee is capped: fan pays tip + cap
    totalCharge = tip.plus(cap);
  }

  const networkFee     = totalCharge.minus(tip);
  const platformFee    = tip.times(PLATFORM_RATE);
  const creatorReceives = tip.minus(platformFee);

  return {
    tipAmount:       tip.toFixed(2),
    networkFee:      networkFee.toFixed(2),
    totalCharge:     totalCharge.toFixed(2),
    platformFee:     platformFee.toFixed(2),
    creatorReceives: creatorReceives.toFixed(2),
    providerName,
    feeDescription:  schedule.description,
    rateUsed:        schedule.rate,
    flatUsed:        flat.toFixed(2),
  };
}

// ── Co-stream split tips ──────────────────────────────────────────────────

/**
 * Splits an inbound tip quote between two co-streaming creators.
 *
 * The fan is still charged exactly once — totalCharge/networkFee are
 * unchanged from quoteInbound. What's split is the underlying `tipAmount`
 * itself, by `splitPercent` (creator A's share, 0-100 exclusive); each
 * creator's own 12% platform fee and 88% payout are then computed from
 * THEIR share, not from the combined tip. This keeps every row internally
 * consistent the same way an ordinary single-creator tip already is
 * (tipAmountX = platformFeeX + creatorXReceives, exactly) — routes/checkout.js
 * writes tipAmountA/platformFeeA/creatorAReceives straight onto creator A's
 * transaction row and the B fields onto creator B's row, and neither row
 * needs any split-specific handling anywhere else in the ledger.
 *
 * Rounding: splitting a NUMERIC(18,2) tip by a raw percentage can leave a
 * remainder unrepresentable at 2dp (e.g. $10.01 split 50/50 is $5.005 +
 * $5.005). The remainder always goes to creator A, so
 * `tipAmountA + tipAmountB` is ALWAYS exactly equal to the original
 * `tipAmount` — the two rows can never sum to more or less than what the
 * fan's tip actually generated. Each half's own platform fee is then
 * rounded independently, so the combined platformFeeA + platformFeeB can
 * differ from quoteInbound's single platformFee by at most one cent — an
 * acceptable, well-contained rounding tolerance on the platform's own cut,
 * never on money owed to a creator or already charged to a fan.
 *
 * @param {string|number} tipAmount
 * @param {string} providerName
 * @param {string} currency
 * @param {string|number} splitPercent - creator A's share, exclusive (0,100)
 * @returns {object} everything quoteInbound returns, plus:
 *   splitPercent, tipAmountA, tipAmountB, platformFeeA, platformFeeB,
 *   creatorAReceives, creatorBReceives (all strings)
 */
function splitInboundQuote(tipAmount, providerName, currency, splitPercent) {
  const quote = quoteInbound(tipAmount, providerName, currency);
  const pct   = new Decimal(splitPercent);

  if (!pct.isFinite() || pct.lte(0) || pct.gte(100)) {
    throw new Error('splitPercent must be a number between 0 and 100 (exclusive).');
  }

  const tip  = new Decimal(quote.tipAmount);
  const tipA = tip.times(pct).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  // Remainder-to-A — see the rounding note above.
  const tipB = tip.minus(tipA);

  const platformFeeA = tipA.times(PLATFORM_RATE).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const platformFeeB = tipB.times(PLATFORM_RATE).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  const creatorAReceives = tipA.minus(platformFeeA);
  const creatorBReceives = tipB.minus(platformFeeB);

  return {
    ...quote,
    splitPercent:     pct.toFixed(2),
    tipAmountA:       tipA.toFixed(2),
    tipAmountB:       tipB.toFixed(2),
    platformFeeA:     platformFeeA.toFixed(2),
    platformFeeB:     platformFeeB.toFixed(2),
    creatorAReceives: creatorAReceives.toFixed(2),
    creatorBReceives: creatorBReceives.toFixed(2),
  };
}

// ── Outbound: what the creator pays to withdraw ──────────────────────────────

/**
 * Calculate the exact provider fee on a creator withdrawal.
 *
 * Creator pays the provider fee out of their withdrawal amount.
 * BayaCash's 12% platform cut is untouched (already taken at tip time).
 *
 * @param {string|number} withdrawAmount - what creator wants to cash out
 * @param {string}        providerName   - payout provider key
 * @param {string}        currency
 * @returns {{
 *   withdrawAmount:  string,
 *   providerFee:     string,
 *   creatorReceives: string,
 *   providerName:    string,
 *   feeDescription:  string,
 *   rateUsed:        number,
 *   flatUsed:        string
 * }}
 */
function quoteOutbound(withdrawAmount, providerName, currency, decimals = 2) {
  const schedule = cfg().outbound[providerName];
  if (!schedule) throw new Error(`Unknown outbound provider: ${providerName}`);

  const amount = new Decimal(withdrawAmount);
  const rate   = new Decimal(schedule.rate);
  const flat   = getFlat(schedule, currency);
  const cap    = getCap(schedule, currency);

  let fee = amount.times(rate).plus(flat);
  if (cap && fee.gt(cap)) fee = cap;

  const creatorReceives = amount.minus(fee);

  // decimals defaults to 2 (fiat). Crypto callers (routes/payouts.js
  // crypto-quote/crypto-withdraw) pass 8 — without this, an 8dp amount
  // like 0.00050000 BTC gets rounded to "0.00" and the withdrawal silently
  // sends nothing while still debiting the creator's real balance.
  return {
    withdrawAmount:  amount.toFixed(decimals),
    providerFee:     fee.toFixed(decimals),
    creatorReceives: creatorReceives.toFixed(decimals),
    providerName,
    feeDescription:  schedule.description,
    rateUsed:        schedule.rate,
    flatUsed:        flat.toFixed(decimals),
  };
}

// ── One-time ID verification fee (charged on a creator's first withdrawal) ──

/**
 * Applies the one-time KYC/ID-verification fee to an outbound quote, if the
 * creator hasn't already been charged it. Scoped to fiat withdrawals only
 * (routes/payouts.js /withdraw) — crypto withdrawals are left untouched
 * because there's no crypto FX rate source in this codebase (services/fx.js
 * only converts between fiat currencies), so converting the flat fee
 * amount into a coin accurately isn't possible without a new dependency.
 *
 * Like services/referrals.js's REFERRAL_REWARD_AMOUNT, the configured
 * amount is applied as a flat nominal figure directly in the creator's own
 * currency units — it is NOT run through fx.js. This mirrors an existing,
 * deliberate simplification already in this codebase rather than
 * introducing a new one.
 *
 * The fee comes out of what the creator actually receives (same place the
 * provider fee already comes out of) — it does NOT change how much is
 * debited from their balance. This is the same "platform keeps the spread
 * between debited balance and disbursed amount" pattern quoteOutbound's
 * providerFee already uses, just for a platform-level charge instead of a
 * provider one.
 *
 * @param {object} quote - the object returned by quoteOutbound()
 * @param {boolean} alreadyCharged - creator.idVerificationFeeCharged
 * @param {number} decimals - same decimals passed to quoteOutbound (2 for fiat)
 * @returns {object} quote with `idVerificationFee` added and
 *   `creatorReceives`/`feeDescription` updated; `idVerificationFee` is
 *   '0.00' (quote otherwise unchanged) if alreadyCharged is true.
 * @throws if the withdrawal is too small to cover the fee after the
 *   provider fee — caller should surface this as a 400, same as any other
 *   quoteOutbound() error.
 */
function applyIdVerificationFee(quote, alreadyCharged, decimals = 2) {
  if (alreadyCharged) {
    return { ...quote, idVerificationFee: (0).toFixed(decimals) };
  }

  const idFee = new Decimal(cfg().idVerificationFee.amount);
  const netReceives = new Decimal(quote.creatorReceives).minus(idFee);

  if (netReceives.isNegative()) {
    throw new Error(
      `This withdrawal is too small to cover the one-time identity verification fee ` +
      `(${idFee.toFixed(decimals)}). Please withdraw a larger amount — the fee is only charged once, on your first withdrawal.`
    );
  }

  return {
    ...quote,
    idVerificationFee: idFee.toFixed(decimals),
    creatorReceives:   netReceives.toFixed(decimals),
    feeDescription:    `${quote.feeDescription} + one-time ${idFee.toFixed(decimals)} identity verification fee`,
  };
}

// ── Post-transaction reconciliation ──────────────────────────────────────────

/**
 * After a webhook confirms the real fee, reconcile against the quoted fee.
 * Returns a variance object for logging/alerting.
 * Does NOT adjust balances — call db.updateTransaction() with the result.
 *
 * @param {string} quotedFee   - fee from quoteInbound/quoteOutbound
 * @param {string|number} actualFee - real fee reported by provider in webhook
 * @returns {{ quotedFee: string, actualFee: string, variance: string, overcharged: boolean }}
 */
function reconcileFee(quotedFee, actualFee) {
  const quoted = new Decimal(quotedFee);
  const actual = new Decimal(actualFee);
  const variance = actual.minus(quoted);
  return {
    quotedFee:   quoted.toFixed(2),
    actualFee:   actual.toFixed(2),
    variance:    variance.toFixed(2),
    overcharged: variance.gt(0), // provider took more than quoted
  };
}

/**
 * Utility: safe decimal addition for balance updates.
 */
function add(a, b) {
  return new Decimal(a).plus(b).toFixed(2);
}

/**
 * Utility: safe decimal subtraction.
 */
function subtract(a, b) {
  return new Decimal(a).minus(b).toFixed(2);
}

// Upper bound on any single fan-facing amount. This is a sanity cap, not a
// business limit — it exists so an absurd or malformed input (e.g. a typo'd
// extra digit, or "999999999999999999") fails validation cleanly with a 400
// instead of passing through the gross-up math and only failing deep inside
// a provider SDK call or as a Postgres NUMERIC(18,2) overflow 500. Override
// via env if a legitimate use case ever needs a higher ceiling.
const MAX_AMOUNT = new Decimal(process.env.MAX_TIP_AMOUNT || '1000000');

function isValidAmount(amount) {
  if (typeof amount !== 'string' && typeof amount !== 'number') return false;
  try {
    const d = new Decimal(amount);
    return d.gt(0) && d.isFinite() && d.lte(MAX_AMOUNT);
  } catch { return false; }
}

module.exports = {
  quoteInbound,
  splitInboundQuote,
  quoteOutbound,
  applyIdVerificationFee,
  reconcileFee,
  add,
  subtract,
  isValidAmount,
  reloadConfig,
  PLATFORM_RATE,
  MAX_AMOUNT,
};
