// services/analytics.js
//
// Platform-wide financial and operational metrics.
// All field names match the transaction schema written by routes/checkout.js:
//   tx.totalCharged     — what the fan paid (tip + network fee)
//   tx.tipAmount        — tip amount after provider deduction
//   tx.networkFee       — provider fee paid by fan
//   tx.platformFee      — BayaCash 12%
//   tx.creatorReceives  — creator 88%
//   tx.provider         — provider name (pawapay, paystack, xendit, etc.)
//   tx.paymentMethod    — MOBILE_MONEY, CARD, PIX, LOCAL_WALLET, WALLET, LOCAL_TRANSFER
//   tx.currency         — ISO currency code

const db      = require('./db');
const Decimal = require('decimal.js');

// Payment method → region mapping (matches our providerRouter methods exactly)
const METHOD_TO_REGION = {
  MOBILE_MONEY:    'AFRICA',
  LOCAL_TRANSFER:  'AFRICA',
  PIX:             'LATIN_AMERICA',
  LOCAL_WALLET:    'SOUTHEAST_ASIA',
  QRIS:            'SOUTHEAST_ASIA',
  WALLET:          'AFRICA', // Mobile wallet payments (legacy/unused)
  CARD:            'GLOBAL_CARD',
  CRYPTO:          'CRYPTO',
};

// Provider → region fallback (used when paymentMethod alone is ambiguous)
const PROVIDER_TO_REGION = {
  pawapay:     'AFRICA',
  paystack:    'AFRICA',
  mercadopago: 'LATIN_AMERICA',
  xendit:      'SOUTHEAST_ASIA',
  stripe:      'GLOBAL_CARD',
  nowpayments: 'CRYPTO',
};

/**
 * Compiles real-time financial and operational diagnostics.
 * Reads directly from the transaction ledger — no external calls.
 *
 * @returns {object} metrics snapshot
 */
async function generatePlatformMetrics() {
  const transactions = await db.getAllTransactions();

  // ── Accumulators ────────────────────────────────────────────────────────────
  let totalVolume       = new Decimal(0); // sum of totalCharged (what fans paid)
  let totalPlatformFees = new Decimal(0); // sum of platformFee (BayaCash 12%)
  let totalNetworkFees  = new Decimal(0); // sum of networkFee (provider costs)
  let totalCreatorYield = new Decimal(0); // sum of creatorReceives

  let successCount  = 0;
  let failedCount   = 0;
  let pendingCount  = 0;
  let withdrawCount = 0;
  let totalWithdrawn = new Decimal(0);

  const regions = {
    AFRICA:               { volume: new Decimal(0), count: 0 },
    LATIN_AMERICA:        { volume: new Decimal(0), count: 0 },
    SOUTHEAST_ASIA:       { volume: new Decimal(0), count: 0 },
    GLOBAL_CARD:          { volume: new Decimal(0), count: 0 },
    CRYPTO:               { volume: new Decimal(0), count: 0, coins: {} },
  };

  const providerStats = {}; // { providerName: { volume, count, fees } }

  // ── Process transactions ───────────────────────────────────────────────────
  for (const tx of transactions) {

    // Withdrawal transactions — track separately
    if (tx.type === 'withdrawal') {
      if (tx.status === 'success' || tx.status === 'pending') {
        withdrawCount++;
        totalWithdrawn = totalWithdrawn.plus(new Decimal(tx.withdrawAmount || 0));
      }
      continue;
    }

    // Tip transactions
    if (tx.status === 'success') {
      successCount++;

      const charged   = new Decimal(tx.totalCharged    || tx.tipAmount || 0);
      const platFee   = new Decimal(tx.platformFee      || 0);
      const netFee    = new Decimal(tx.networkFee       || 0);
      const creator   = new Decimal(tx.creatorReceives  || 0);

      totalVolume       = totalVolume.plus(charged);
      totalPlatformFees = totalPlatformFees.plus(platFee);
      totalNetworkFees  = totalNetworkFees.plus(netFee);
      totalCreatorYield = totalCreatorYield.plus(creator);

      // Region bucketing — prefer provider, fall back to method
      const region =
        PROVIDER_TO_REGION[tx.provider] ||
        METHOD_TO_REGION[tx.paymentMethod] ||
        'GLOBAL_CARD';

      if (regions[region]) {
        regions[region].volume = regions[region].volume.plus(charged);
        regions[region].count++;
        // Crypto: also track per-coin volume using crypto_amount (actual received)
        if (region === 'CRYPTO' && tx.cryptoCoin && tx.cryptoAmount) {
          const coinSlug = tx.cryptoCoin;
          if (!regions.CRYPTO.coins[coinSlug]) {
            regions.CRYPTO.coins[coinSlug] = {
              received:       new Decimal(0), // total actually_paid across all tips
              platformFees:   new Decimal(0), // total 12% platform share
              creatorEarned:  new Decimal(0), // total 88% creator share
              tipCount:       0,
            };
          }
          regions.CRYPTO.coins[coinSlug].received      = regions.CRYPTO.coins[coinSlug].received.plus(new Decimal(tx.cryptoAmount || 0));
          regions.CRYPTO.coins[coinSlug].platformFees  = regions.CRYPTO.coins[coinSlug].platformFees.plus(new Decimal(tx.cryptoPlatformFee || 0));
          regions.CRYPTO.coins[coinSlug].creatorEarned = regions.CRYPTO.coins[coinSlug].creatorEarned.plus(new Decimal(tx.cryptoCreatorAmount || 0));
          regions.CRYPTO.coins[coinSlug].tipCount++;
        }
      }

      // Per-provider stats
      if (tx.provider) {
        if (!providerStats[tx.provider]) {
          providerStats[tx.provider] = {
            volume: new Decimal(0),
            count:  0,
            fees:   new Decimal(0),
          };
        }
        providerStats[tx.provider].volume = providerStats[tx.provider].volume.plus(charged);
        providerStats[tx.provider].count++;
        providerStats[tx.provider].fees   = providerStats[tx.provider].fees.plus(netFee);
      }

    } else if (tx.status === 'failed') {
      failedCount++;
    } else {
      pendingCount++;
    }
  }

  const totalTipAttempts = successCount + failedCount + pendingCount;
  const conversionRate = totalTipAttempts > 0
    ? new Decimal(successCount).div(totalTipAttempts).times(100).toDecimalPlaces(2).toNumber()
    : 0;

  // ── Format output ──────────────────────────────────────────────────────────
  const formattedRegions = {};
  for (const [name, data] of Object.entries(regions)) {
    const entry = {
      processedVolume:  data.volume.toFixed(2),
      transactionCount: data.count,
    };
    // Crypto region: add per-coin breakdown — amounts in crypto units not fiat
    if (name === 'CRYPTO' && data.coins) {
      entry.coinBreakdown = {};
      for (const [coin, coinData] of Object.entries(data.coins)) {
        entry.coinBreakdown[coin] = {
          totalReceived:   coinData.received.toFixed(8),
          platformFees:    coinData.platformFees.toFixed(8),   // BayaCash 12%
          creatorEarned:   coinData.creatorEarned.toFixed(8),  // creator 88%
          tipCount:        coinData.tipCount,
          note: 'Amounts in crypto units, not fiat. Platform fees are in platform_crypto_treasury.',
        };
      }
    }
    formattedRegions[name] = entry;
  }

  const formattedProviders = {};
  for (const [name, data] of Object.entries(providerStats)) {
    formattedProviders[name] = {
      volume: data.volume.toFixed(2),
      count:  data.count,
      networkFeesCollected: data.fees.toFixed(2),
    };
  }

  return {
    summary: {
      totalFanSpend:       totalVolume.toFixed(2),       // gross fan payments
      platformRevenue:     totalPlatformFees.toFixed(2), // BayaCash 12% total
      networkFeesPassed:   totalNetworkFees.toFixed(2),  // provider costs passed to fans
      totalCreatorPayouts: totalCreatorYield.toFixed(2), // 88% paid to creators
      totalWithdrawn:      totalWithdrawn.toFixed(2),    // creator withdrawals processed
      withdrawalCount:     withdrawCount,
    },
    funnel: {
      totalTipAttempts,
      successfulPayments:  successCount,
      failedPayments:      failedCount,
      pendingPayments:     pendingCount,
      conversionRate:      `${conversionRate}%`,
    },
    regionalBreakdown: formattedRegions,
    providerBreakdown: formattedProviders,
    compiledAt: new Date().toISOString(),
  };
}

module.exports = { generatePlatformMetrics };
