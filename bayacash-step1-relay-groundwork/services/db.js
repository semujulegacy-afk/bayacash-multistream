// services/db.js
//
// PostgreSQL persistence layer. Every function here is ASYNC — every
// caller throughout the app must use `await db.xxx(...)`.
//
// This replaces the old file-backed JSON store. The function names and
// shapes returned (creator objects, transaction objects) are kept as
// close as possible to the old interface so the rest of the app's logic
// didn't need to be rewritten — only "add await" at each call site.
//
// CONCURRENCY SAFETY:
// Functions that read-then-write a creator's balance (saveCreatorBalance,
// the withdraw/credit paths) use `SELECT ... FOR UPDATE` inside a real
// database transaction. This makes Postgres itself block a second request
// from reading the same creator row until the first one finishes — the
// database guarantees two simultaneous withdrawals can't both succeed
// against the same balance, instead of relying on an in-app flag.

const { Pool } = require('pg');
const crypto = require('crypto');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Most managed Postgres (Railway, Render, etc.) requires SSL but uses
  // a self-signed cert chain — rejectUnauthorized:false is the standard
  // accepted setting for this, not a security downgrade in this context.
  ssl: process.env.DATABASE_URL?.includes('localhost')
    ? false
    : { rejectUnauthorized: false },

  // ── Explicit pool sizing ────────────────────────────────────────────────
  // Left unset, `pg` defaults to max:10 with no idle/connection timeouts.
  // That's an invisible ceiling that works fine at low volume and then
  // becomes a silent bottleneck exactly when traffic grows enough to
  // matter — requests start queuing for a client instead of erroring, so
  // it shows up as vague latency, not a clear failure. Made explicit here
  // so it's a deliberate, documented choice instead of whatever `pg`
  // happens to default to.
  //
  // PAYOUT_DB_POOL_MAX lets ops raise this per-deployment (e.g. if BayaCash
  // ever runs multiple server instances) without a code change — but the
  // real ceiling is the Postgres provider's own max_connections, divided
  // across every instance you run. Two instances at max:20 each need the
  // database to allow 40+ concurrent connections; check the provider's
  // plan limit before raising this.
  max: Number(process.env.DB_POOL_MAX) || 20,
  idleTimeoutMillis: 30_000,       // release an idle client back after 30s
  connectionTimeoutMillis: 10_000, // fail fast if the pool is exhausted, rather than hang the request indefinitely

  // A runaway or accidentally-unbounded query (a missing WHERE, an admin
  // report scanning the full transactions table as the platform's history
  // grows) shouldn't be able to hold a connection — and therefore a slot
  // in the pool above — forever. This is a backstop, not a substitute for
  // indexing the right columns; it just guarantees one bad query can't
  // eventually starve every other request of a database connection.
  //
  // Set here (a `pg`-native Client/Pool config key) rather than via a
  // `pool.on('connect', client => client.query('SET statement_timeout...'))`
  // handler: pg-pool does NOT wait for that handler's query to finish
  // before handing the new client to whichever caller is next in line, so
  // that fire-and-forget query races the first real query on the same
  // connection — which is exactly what produced the "Calling client.query()
  // when the client is already executing a query" deprecation warning seen
  // at boot (a warning that becomes a hard error in pg@9). Passing
  // statement_timeout in the Pool config instead has pg apply it as part
  // of the connection's startup parameters, before the client is ever
  // handed back to a caller — no race, no warning.
  statement_timeout: 15_000,
});

pool.on('error', (err) => {
  console.error('[db] Unexpected error on idle Postgres client:', err.message);
});

// ── Row <-> App object mapping ────────────────────────────────────────────────
//
// Postgres columns are snake_case; the rest of the app expects camelCase
// fields matching the old JSON shape. These two functions are the only
// place that translation happens.

function rowToCreator(row) {
  if (!row) return null;
  return {
    id:               row.id,
    username:         row.username,
    email:             row.email,
    passwordHash:      row.password_hash,
    region:            row.region,
    country:           row.country,
    currency:          row.currency,
    balance:           row.balance !== null ? row.balance.toString() : '0.00',
    heldBalance:       row.held_balance !== null ? row.held_balance.toString() : '0.00',
    payoutMethod:      row.payout_method,
    payoutHandle:      row.payout_handle,
    payoutBankCode:    row.payout_bank_code,
    payoutPin:         row.payout_pin_hash, // kept as `payoutPin` for compatibility — it's the bcrypt hash
    supportedMethods:  row.supported_methods || [],
    widgetToken:       row.widget_token,
    createdAt:         row.created_at,
    updatedAt:         row.updated_at,

    // Public profile (added by schema_creator_profile_migration.sql) —
    // all optional, all default to null until a creator sets them via
    // PATCH /api/auth/me/profile.
    displayName:       row.display_name || null,
    bio:               row.bio || null,
    avatarUrl:         row.avatar_url || null,
    // Public search opt-out (schema_creator_discoverable_migration.sql) —
    // defaults true at the DB level, so this is only ever explicitly
    // false for a creator who's turned discovery off.
    discoverable:      row.discoverable !== false,
    // Crypto balances and withdrawal addresses (added by schema_crypto_migration.sql)
    cryptoBalances:    row.crypto_balances  || {},
    cryptoAddresses:   row.crypto_addresses || {},

    // KYC / identity verification (added by schema_kyc_migration.sql)
    kycStatus:         row.kyc_status || 'unverified',
    kycFullName:       row.kyc_full_name || null,
    kycIdType:         row.kyc_id_type || null,
    kycIdNumber:       row.kyc_id_number || null,
    kycCountry:        row.kyc_country || null,
    kycSubmittedAt:    row.kyc_submitted_at || null,
    kycReviewedAt:     row.kyc_reviewed_at || null,
    kycReviewer:       row.kyc_reviewer || null,
    kycReviewerNote:   row.kyc_reviewer_note || null,

    // Dojah automated KYC check (schema_smile_id_kyc_migration.sql, columns
    // renamed by schema_dojah_kyc_migration.sql). See
    // services/providers/dojah.js. kycCheckMethod is 'manual' unless an
    // automated government-ID lookup actually ran for this submission.
    kycCheckMethod:       row.kyc_check_method || 'manual',
    kycDojahOutcome:      row.kyc_dojah_outcome || null,
    kycDojahErrorMessage: row.kyc_dojah_error_message || null,
    kycDojahOfficialName: row.kyc_dojah_official_name || null,
    kycDojahDocumentName: row.kyc_dojah_document_name || null,
    kycDojahRawResponse:  row.kyc_dojah_raw_response || null,
    kycDojahCheckedAt:    row.kyc_dojah_checked_at || null,

    // Liveness + selfie/ID face match — additive biometric layer on top of
    // whichever primary check ran above (schema_dojah_liveness_migration.sql).
    // Only populated when a creator submitted BOTH an ID photo and a selfie.
    kycDojahLivenessOutcome:      row.kyc_dojah_liveness_outcome || null,
    kycDojahLivenessProbability:  row.kyc_dojah_liveness_probability !== null && row.kyc_dojah_liveness_probability !== undefined ? Number(row.kyc_dojah_liveness_probability) : null,
    kycDojahFaceDetected:         row.kyc_dojah_face_detected === true,
    kycDojahSelfieMatchOutcome:   row.kyc_dojah_selfie_match_outcome || null,
    kycDojahSelfieMatchConfidence: row.kyc_dojah_selfie_match_confidence !== null && row.kyc_dojah_selfie_match_confidence !== undefined ? Number(row.kyc_dojah_selfie_match_confidence) : null,
    kycDojahSelfieNameMatch:      row.kyc_dojah_selfie_name_match === null || row.kyc_dojah_selfie_name_match === undefined ? null : row.kyc_dojah_selfie_name_match === true,
    kycDojahBiometricCheckedAt:   row.kyc_dojah_biometric_checked_at || null,

    // eKYC Widget — hosted flow, works for any country (no ENDPOINT_MAP
    // dependency). See schema_dojah_widget_kyc_migration.sql,
    // services/providers/dojah.js getWidgetVerificationDetails(), and
    // routes/webhooks.js POST /dojah.
    kycWidgetReferenceId:      row.kyc_widget_reference_id || null,
    kycWidgetStatus:           row.kyc_widget_status || null,
    kycWidgetExtractedName:    row.kyc_widget_extracted_name || null,
    kycWidgetExtractedDob:     row.kyc_widget_extracted_dob || null,
    kycWidgetDocumentType:     row.kyc_widget_document_type || null,
    kycWidgetDocumentCountry:  row.kyc_widget_document_country || null,
    kycWidgetNameMatch:        row.kyc_widget_name_match === null || row.kyc_widget_name_match === undefined ? null : row.kyc_widget_name_match === true,
    kycWidgetIdCheckPassed:    row.kyc_widget_id_check_passed === null || row.kyc_widget_id_check_passed === undefined ? null : row.kyc_widget_id_check_passed === true,
    kycWidgetSelfieCheckPassed: row.kyc_widget_selfie_check_passed === null || row.kyc_widget_selfie_check_passed === undefined ? null : row.kyc_widget_selfie_check_passed === true,
    kycWidgetRawNotification:  row.kyc_widget_raw_notification || null,
    kycWidgetCreatedAt:        row.kyc_widget_created_at || null,
    kycWidgetUpdatedAt:        row.kyc_widget_updated_at || null,

    // One-time ID verification fee tracking (schema_id_verification_fee_migration.sql)
    // — true once the fee has been applied to a fiat withdrawal. See
    // services/feeEngine.js applyIdVerificationFee().
    idVerificationFeeCharged: row.id_verification_fee_charged || false,

    // Set only by anonymizeCreatorAccount() (schema_account_deletion_migration.sql).
    // Every lookup function below already filters this out at the SQL
    // level, so in practice callers should never see a non-null value here
    // — it's exposed on the row shape mainly so that fact is visible/
    // testable, not because routes are expected to branch on it.
    deletedAt:         row.deleted_at || null,

    // Email ownership proof (schema_creator_email_verification_migration.sql).
    // false only for accounts created after that migration that haven't
    // completed POST /api/auth/verify-email yet — every pre-existing
    // creator was backfilled to true. See that migration for why.
    emailVerified:     row.email_verified === true,
  };
}

function rowToTransaction(row) {
  if (!row) return null;
  const numOrNull = (v) => (v !== null && v !== undefined ? v.toString() : null);
  return {
    transactionId:    row.transaction_id,
    creator:          row.creator_username || row.creator_id, // joined username when available
    type:             row.type,
    status:           row.status,
    idempotencyKey:   row.idempotency_key,

    tipAmount:        numOrNull(row.tip_amount),
    networkFee:       numOrNull(row.network_fee),
    totalCharged:     numOrNull(row.total_charged),
    platformFee:      numOrNull(row.platform_fee),
    creatorReceives:  numOrNull(row.creator_receives),
    payerEmail:       row.payer_email,
    payerName:        row.payer_name,
    currency:         row.currency,
    paymentMethod:    row.payment_method,
    provider:         row.provider,
    providerRef:      row.provider_ref,
    credited:         row.credited,
    held:             row.held,
    holdType:         row.hold_type,
    holdReleaseAt:    row.hold_release_at,
    holdReleased:     row.hold_released,
    holdReleasedAt:   row.hold_released_at,
    holdReleaseSkipped: row.hold_release_skipped,

    withdrawAmount:   numOrNull(row.withdraw_amount),
    providerFee:      numOrNull(row.provider_fee),
    providerName:     row.provider_name,
    feeDescription:   row.fee_description,
    idVerificationFee: numOrNull(row.id_verification_fee),

    timestamp:        row.created_at,
    updatedAt:         row.updated_at,

    // Which fan account (if any) this tip is linked to — NULL for guest
    // tips, which remain the overwhelming majority. Set either at checkout
    // time (fan was logged in) or retroactively by linkFanGuestActivity()
    // when a matching email signs up/logs in later. See
    // schema_fan_accounts_migration.sql.
    fanId:            row.fan_id || null,

    // Gift fields — NULL unless the fan selected a gift from the catalog
    // (services/giftCatalog.js) rather than sending a free-form custom tip.
    giftId:           row.gift_id   || null,
    giftName:         row.gift_name || null,

    // Digital product fields — NULL unless this "tip" is actually a
    // one-off digital product purchase (services/digitalProducts.js).
    // See schema_digital_products_migration.sql.
    productId:        row.product_id   || null,
    productName:      row.product_name || null,
    productType:      row.product_type || null,

    // Shipping address captured at checkout for a PHYSICAL product
    // purchase — NULL for every other transaction. Carried here (not
    // straight onto digital_product_purchases) because the purchase row
    // doesn't exist yet at checkout time — it's only created once the
    // webhook confirms payment (see routes/webhooks.js
    // creditCreatorIfNeeded → services/digitalProducts.js
    // fulfillPurchase). See schema_digital_product_physical_migration.sql.
    shippingAddress:  row.shipping_address || null,

    // What the fan actually paid, in their own currency — NULL means they
    // were charged in the creator's currency (see schema_fan_currency_migration.sql).
    fanCurrency:      row.fan_currency || null,
    fanTotalCharged:  numOrNull(row.fan_total_charged),

    // Crypto tip fields (NULL for fiat transactions)
    cryptoCoin:           row.crypto_coin            || null,
    cryptoAmount:         row.crypto_amount          || null,
    cryptoPlatformFee:    row.crypto_platform_fee    || null,
    cryptoCreatorAmount:  row.crypto_creator_amount  || null,
    cryptoPayAddress:     row.crypto_pay_address     || null,
    cryptoNowpaymentsId:  row.crypto_nowpayments_id  || null,

    // Co-stream split-tip fields — NULL for every ordinary (non-split) tip.
    // See schema_costream_split_tip_migration.sql for the two-row model.
    splitGroupId:         row.split_group_id         || null,
    splitRole:            row.split_role             || null, // 'A' or 'B'
    splitPercent:         numOrNull(row.split_percent),
    splitPartnerUsername: row.split_partner_username || null,
  };
}

// Maps the camelCase update keys the app uses (e.g. `{ credited: true }`)
// to the actual snake_case columns, for the generic updateTransaction().
const TX_UPDATABLE_COLUMNS = {
  status:           'status',
  providerRef:      'provider_ref',
  credited:         'credited',
  held:             'held',
  holdType:         'hold_type',
  holdReleaseAt:    'hold_release_at',
  holdReleased:     'hold_released',
  holdReleasedAt:   'hold_released_at',
  holdReleaseSkipped: 'hold_release_skipped',
  error:            null, // not persisted — transient, logged only
  cancelledAt:      null, // not persisted as a column; status='cancelled' + updated_at covers this
  // Crypto-specific columns (written once by webhook handler — never updated after)
  cryptoCoin:             'crypto_coin',
  cryptoAmount:           'crypto_amount',
  cryptoPlatformFee:      'crypto_platform_fee',
  cryptoCreatorAmount:    'crypto_creator_amount',
  cryptoPayAddress:       'crypto_pay_address',
  cryptoNowpaymentsId:    'crypto_nowpayments_id',
};

// ── Creators ───────────────────────────────────────────────────────────────────

// NOTE ON deleted_at IS NULL BELOW (schema_account_deletion_migration.sql):
// This is the single chokepoint a deleted account's identity stops
// resolving through. Every authenticated route re-fetches the creator via
// one of these three functions rather than trusting a JWT payload alone
// (see middleware/auth.js), so once an account is anonymized, an
// old-but-still-valid token immediately starts getting "not found" from
// every route that touches the database — same as if the account had
// never existed. Public lookups (checkout, the /tip page, discover,
// leaderboard) go through getCreator/searchCreators/getLeaderboard, which
// carry the same filter.
async function getCreator(username) {
  const { rows } = await pool.query(
    'SELECT * FROM creators WHERE username = $1 AND deleted_at IS NULL',
    [username]
  );
  return rowToCreator(rows[0]);
}

async function findCreatorByEmail(email) {
  if (!email) return null;
  const { rows } = await pool.query(
    'SELECT * FROM creators WHERE email = $1 AND deleted_at IS NULL',
    [email.toLowerCase()]
  );
  return rowToCreator(rows[0]);
}

async function findCreatorByWidgetToken(token) {
  if (!token) return null;
  const { rows } = await pool.query(
    'SELECT * FROM creators WHERE widget_token = $1 AND deleted_at IS NULL',
    [token]
  );
  return rowToCreator(rows[0]);
}

/**
 * Inserts a brand-new creator (used by signup). Returns the created row.
 * Distinct from saveCreator() (an upsert used for updates) so signup gets
 * a clean INSERT that fails loudly on a duplicate username/email instead
 * of silently overwriting an existing account.
 */
async function createCreator(creator) {
  const { rows } = await pool.query(
    `INSERT INTO creators
       (username, email, password_hash, region, country, currency,
        balance, held_balance, payout_method, payout_handle,
        payout_bank_code, payout_pin_hash, supported_methods)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING *`,
    [
      creator.username,
      creator.email || null,
      creator.passwordHash || null,
      creator.region || null,
      creator.country || null,
      creator.currency || null,
      creator.balance || '0.00',
      creator.heldBalance || '0.00',
      creator.payoutMethod || null,
      creator.payoutHandle || null,
      creator.payoutBankCode || null,
      creator.payoutPin || null,
      creator.supportedMethods || null,
    ]
  );
  return rowToCreator(rows[0]);
}

/**
 * Upserts a full creator object — used everywhere the old code did
 * `creator.balance = X; db.saveCreator(creator)`.
 *
 * IMPORTANT — concurrency note: this function trusts the in-memory
 * `creator` object's balance/heldBalance as the source of truth and
 * writes it directly. That's safe ONLY because every caller that does a
 * read-modify-write on balance already re-fetches the creator
 * immediately before modifying it within the same request (see
 * routes/payouts.js, routes/webhooks.js) — there's no long gap between
 * read and write. For the highest-risk paths (withdrawal debit, hold
 * release, dispute clawback) we additionally lock the row with
 * adjustCreatorBalance() below, which is the safer primitive going
 * forward for any NEW balance-changing code.
 */
async function saveCreator(creator) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       email = $2,
       password_hash = $3,
       region = $4,
       country = $5,
       currency = $6,
       balance = $7,
       held_balance = $8,
       payout_method = $9,
       payout_handle = $10,
       payout_bank_code = $11,
       payout_pin_hash = $12,
       supported_methods = $13,
       updated_at = now()
     WHERE username = $1
     RETURNING *`,
    [
      creator.username,
      creator.email || null,
      creator.passwordHash || null,
      creator.region || null,
      creator.country || null,
      creator.currency || null,
      creator.balance,
      creator.heldBalance || '0.00',
      creator.payoutMethod || null,
      creator.payoutHandle || null,
      creator.payoutBankCode || null,
      creator.payoutPin || null,
      creator.supportedMethods || null,
    ]
  );
  return rowToCreator(rows[0]);
}

/**
 * Narrow, targeted updates for non-balance creator fields.
 *
 * These exist because the previous pattern — getCreator() to read the full
 * row, mutate one field in JS, then saveCreator() to write the WHOLE row
 * back (including whatever balance/heldBalance happened to be in that
 * in-memory snapshot) — could silently clobber a concurrent, correctly
 * locked adjustCreatorBalance() credit that landed in the window between
 * the read and the write. A tip webhook crediting a creator's held balance
 * right as they load their dashboard (which lazily sets their widget
 * token) is a completely ordinary sequence of events, not an edge case.
 *
 * Each of these touches ONLY the column(s) named — never balance or
 * held_balance — so there's nothing left to go stale.
 */
async function setPayoutPin(username, payoutPinHash) {
  const { rows } = await pool.query(
    `UPDATE creators SET payout_pin_hash = $2, updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, payoutPinHash]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

/**
 * Sets a new password hash directly — used by the password-reset flow
 * (POST /api/auth/reset-password) once a code has been verified. Same
 * narrow-update reasoning as setPayoutPin above: touches password_hash
 * only, never balance/held_balance.
 */
async function setCreatorPassword(username, passwordHash) {
  const { rows } = await pool.query(
    `UPDATE creators SET password_hash = $2, updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, passwordHash]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

/**
 * Sets a new email address directly — used by the logged-in self-serve
 * "change email" flow (PATCH /api/auth/me/email), which gates the call on
 * the creator's current password rather than an emailed code, since
 * there's already an authenticated session. Same narrow-update shape as
 * setCreatorPassword above: touches email only. Relies on the caller
 * having already checked findCreatorByEmail() for uniqueness, but still
 * lets the DB's UNIQUE constraint (creators_email_key) be the final word —
 * a concurrent change to the same email between the pre-check and this
 * UPDATE surfaces as a 23505 error, same convention as createCreator().
 */
async function setCreatorEmail(username, newEmail) {
  const { rows } = await pool.query(
    `UPDATE creators SET email = $2, updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, newEmail]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

/**
 * Updates a creator's public profile fields — used by the logged-in
 * self-serve PATCH /api/auth/me/profile. Unlike setCreatorPassword/
 * setCreatorEmail (security-sensitive, one field each), this is a single
 * narrow update covering all three public-profile columns together,
 * since a creator editing their profile typically changes more than one
 * at once and there's no security reason to require separate requests
 * per field the way there is for password/email.
 *
 * Each param accepts `undefined` (field left alone) vs `null` (field
 * explicitly cleared) — callers (routes/auth.js) are responsible for that
 * distinction; this function just writes whatever it's given for a field
 * that isn't undefined. COALESCE keeps an omitted field unchanged rather
 * than overwriting it with null.
 */
async function setCreatorProfile(username, { displayName, bio, avatarUrl, discoverable } = {}) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       display_name = CASE WHEN $2::boolean THEN $3 ELSE display_name END,
       bio          = CASE WHEN $4::boolean THEN $5 ELSE bio          END,
       avatar_url   = CASE WHEN $6::boolean THEN $7 ELSE avatar_url   END,
       discoverable = CASE WHEN $8::boolean THEN $9::boolean ELSE discoverable END,
       updated_at = now()
     WHERE username = $1
     RETURNING *`,
    [
      username,
      displayName !== undefined, displayName !== undefined ? displayName : null,
      bio !== undefined, bio !== undefined ? bio : null,
      avatarUrl !== undefined, avatarUrl !== undefined ? avatarUrl : null,
      discoverable !== undefined, discoverable !== undefined ? discoverable : null,
    ]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

// ── Public creator discovery ────────────────────────────────────────────────
// Backs GET /api/discover/creators (routes/discover.js) — unauthenticated
// text search over username/display_name/bio, restricted to
// discoverable=true creators only. Deliberately simple: ordered by
// created_at DESC (newest-joined-first) rather than any popularity/
// trending score — ranking by tip volume would mean aggregating
// transactions for every row in the result set on every search request,
// real added complexity for a first version of a discovery feature. Easy
// to layer in later against the existing idx_transactions_creator_type
// index if newest-first turns out to not be good enough.
const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT     = 50;

async function searchCreators({ q, country, limit, offset } = {}) {
  const safeLimit  = Math.min(Math.max(parseInt(limit, 10) || SEARCH_DEFAULT_LIMIT, 1), SEARCH_MAX_LIMIT);
  const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

  // deleted_at IS NULL: an anonymized account is also set discoverable =
  // false by anonymizeCreatorAccount(), so this condition is belt-and-
  // braces rather than load-bearing on its own — but it's cheap and makes
  // the intent explicit rather than relying on a side effect of deletion.
  const conditions = ['discoverable = true', 'deleted_at IS NULL'];
  const params = [];

  if (q && String(q).trim()) {
    // Matches against username, display_name, and bio — a fan searching
    // "amara" should find @amara_ug even with no display_name set, and a
    // fan searching a topic mentioned in someone's bio should find them
    // too. ILIKE with wrapping %...% (no full-text index) — fine at the
    // creator-count this app operates at; worth revisiting with
    // pg_trgm/tsvector if search ever gets slow.
    const pattern = `%${String(q).trim()}%`;
    params.push(pattern);
    conditions.push(`(username ILIKE $${params.length} OR display_name ILIKE $${params.length} OR bio ILIKE $${params.length})`);
  }

  if (country && String(country).trim()) {
    params.push(String(country).toUpperCase().trim());
    conditions.push(`country = $${params.length}`);
  }

  params.push(safeLimit);
  const limitParam = params.length;
  params.push(safeOffset);
  const offsetParam = params.length;

  const { rows } = await pool.query(
    `SELECT username, display_name, bio, avatar_url, country, currency, created_at
     FROM creators
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at DESC
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    params
  );

  return rows.map(row => ({
    username:    row.username,
    displayName: row.display_name || null,
    bio:         row.bio || null,
    avatarUrl:   row.avatar_url || null,
    country:     row.country,
    currency:    row.currency,
  }));
}

// ── Creator password reset (self-serve, email-a-code) ───────────────────────
// See schema_creator_fan_password_reset_migration.sql. Same shape as the
// admin password reset / payout-destination OTP — a hashed 6-digit code,
// single active code per creator, capped attempts and lifetime.

function rowToCreatorPasswordReset(row) {
  if (!row) return null;
  return {
    id:        row.id,
    creatorId: row.creator_id,
    codeHash:  row.code_hash,
    attempts:  row.attempts,
    consumed:  row.consumed,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

async function createCreatorPasswordReset(creatorId, codeHash, expiresAt) {
  await pool.query(
    `UPDATE creator_password_resets SET consumed = true
     WHERE creator_id = $1 AND consumed = false`,
    [creatorId]
  );
  const { rows } = await pool.query(
    `INSERT INTO creator_password_resets (creator_id, code_hash, expires_at)
     VALUES ($1, $2, $3) RETURNING *`,
    [creatorId, codeHash, expiresAt]
  );
  return rowToCreatorPasswordReset(rows[0]);
}

async function getActiveCreatorPasswordReset(creatorId) {
  const { rows } = await pool.query(
    `SELECT * FROM creator_password_resets
     WHERE creator_id = $1 AND consumed = false
     ORDER BY created_at DESC LIMIT 1`,
    [creatorId]
  );
  return rowToCreatorPasswordReset(rows[0]);
}

async function incrementCreatorPasswordResetAttempts(id) {
  const { rows } = await pool.query(
    `UPDATE creator_password_resets SET attempts = attempts + 1
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToCreatorPasswordReset(rows[0]);
}

async function consumeCreatorPasswordReset(id) {
  const { rows } = await pool.query(
    `UPDATE creator_password_resets SET consumed = true
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToCreatorPasswordReset(rows[0]);
}

// ── Creator email verification (self-serve, email-a-code) ──────────────────
// See schema_creator_email_verification_migration.sql. Same shape as
// fan_email_verifications / creator_password_resets — a hashed 6-digit
// code, single active code per creator, capped attempts and lifetime,
// nothing ever deleted (only ever marked consumed).

function rowToCreatorEmailVerification(row) {
  if (!row) return null;
  return {
    id:        row.id,
    creatorId: row.creator_id,
    codeHash:  row.code_hash,
    attempts:  row.attempts,
    consumed:  row.consumed,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/**
 * Creates a new pending verification row. Any previously unconsumed code
 * for this creator is invalidated first — same reasoning as
 * createCreatorPasswordReset/createFanEmailVerification.
 */
async function createCreatorEmailVerification(creatorId, codeHash, expiresAt) {
  await pool.query(
    `UPDATE creator_email_verifications SET consumed = true
     WHERE creator_id = $1 AND consumed = false`,
    [creatorId]
  );
  const { rows } = await pool.query(
    `INSERT INTO creator_email_verifications (creator_id, code_hash, expires_at)
     VALUES ($1, $2, $3) RETURNING *`,
    [creatorId, codeHash, expiresAt]
  );
  return rowToCreatorEmailVerification(rows[0]);
}

async function getActiveCreatorEmailVerification(creatorId) {
  const { rows } = await pool.query(
    `SELECT * FROM creator_email_verifications
     WHERE creator_id = $1 AND consumed = false
     ORDER BY created_at DESC LIMIT 1`,
    [creatorId]
  );
  return rowToCreatorEmailVerification(rows[0]);
}

async function incrementCreatorEmailVerificationAttempts(id) {
  const { rows } = await pool.query(
    `UPDATE creator_email_verifications SET attempts = attempts + 1
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToCreatorEmailVerification(rows[0]);
}

async function consumeCreatorEmailVerification(id) {
  const { rows } = await pool.query(
    `UPDATE creator_email_verifications SET consumed = true
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToCreatorEmailVerification(rows[0]);
}

/**
 * Marks a creator's email as verified — called once from POST
 * /api/auth/verify-email after the emailed code checks out. Nothing else
 * (registration, login) ever sets this directly.
 */
async function markCreatorEmailVerified(creatorId) {
  const { rows } = await pool.query(
    `UPDATE creators SET email_verified = true, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [creatorId]
  );
  return rowToCreator(rows[0]);
}

async function setWidgetToken(username, widgetToken) {
  const { rows } = await pool.query(
    `UPDATE creators SET widget_token = $2, updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, widgetToken]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

/**
 * Writes the payout destination as a unit: { payoutMethod, payoutHandle,
 * payoutBankCode }. payoutBankCode is written exactly as passed (including
 * null) rather than COALESCE'd, since switching methods (e.g.
 * BANK_TRANSFER -> MOBILE_MONEY) needs to be able to explicitly clear a
 * previously-set bank code, not just skip overwriting it.
 */
async function setPayoutConfig(username, { payoutMethod, payoutHandle, payoutBankCode }) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       payout_method    = $2,
       payout_handle    = $3,
       payout_bank_code = $4,
       updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, payoutMethod, payoutHandle, payoutBankCode ?? null]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

// ── KYC / identity verification ───────────────────────────────────────────────
//
// See schema_kyc_migration.sql for why this exists. A creator submits once
// (kyc_status: unverified -> pending); an admin approves or rejects it
// (-> verified / rejected). Rejecting clears the submitted fields so the
// creator can correct and resubmit rather than getting stuck in a dead
// 'rejected' state forever — the note explaining WHY is preserved.

async function submitKyc(username, { fullName, idType, idNumber, country }) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_status       = 'pending',
       kyc_full_name    = $2,
       kyc_id_type      = $3,
       kyc_id_number    = $4,
       kyc_country      = $5,
       kyc_submitted_at = now(),
       kyc_reviewed_at  = NULL,
       kyc_reviewer     = NULL,
       kyc_reviewer_note = NULL,
       -- A resubmission invalidates whatever Dojah said about the PREVIOUS
       -- submission — reset to 'manual' until a fresh automated check (if
       -- any) runs against these new details.
       kyc_check_method        = 'manual',
       kyc_dojah_outcome       = NULL,
       kyc_dojah_error_message = NULL,
       kyc_dojah_official_name = NULL,
       kyc_dojah_document_name = NULL,
       kyc_dojah_raw_response  = NULL,
       kyc_dojah_checked_at    = NULL,
       -- A resubmission means new photos (or none) too — the previous
       -- submission's biometric result is no longer about the same photos,
       -- so it's reset here the same way the primary Dojah result is above.
       kyc_dojah_liveness_outcome        = NULL,
       kyc_dojah_liveness_probability    = NULL,
       kyc_dojah_face_detected           = NULL,
       kyc_dojah_selfie_match_outcome    = NULL,
       kyc_dojah_selfie_match_confidence = NULL,
       kyc_dojah_selfie_name_match       = NULL,
       kyc_dojah_biometric_checked_at    = NULL,
       updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, fullName, idType, idNumber, country ?? null]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

async function reviewKyc(username, { approve, reviewer, note }) {
  const newStatus = approve ? 'verified' : 'rejected';
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_status        = $2,
       kyc_reviewed_at   = now(),
       kyc_reviewer      = $3,
       kyc_reviewer_note = $4,
       updated_at = now()
     WHERE username = $1 AND kyc_status = 'pending'
     RETURNING *`,
    [username, newStatus, reviewer || null, note || null]
  );
  if (!rows[0]) return null; // no such creator, or nothing pending to review
  return rowToCreator(rows[0]);
}

// Records the outcome of an automated Dojah check (government-ID lookup OR
// document analysis — see schema_dojah_document_analysis_migration.sql)
// against this creator's most recent KYC submission. Deliberately does NOT
// touch kyc_status itself — routes/payouts.js decides verified/rejected/
// pending based on the classified outcome and calls reviewKyc() (or leaves
// it pending) separately, same as a human reviewer would. This function
// only records what Dojah said, so that decision is always traceable.
//
// @param {'lookup'|'document'} method - which Dojah product ran the check,
//   stored as kyc_check_method = 'dojah_lookup' | 'dojah_document' so
//   support/admin tooling can tell them apart later.
async function recordDojahCheck(username, { method, outcome, errorMessage, officialName, documentName, rawResponse }) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_check_method         = $2,
       kyc_dojah_outcome        = $3,
       kyc_dojah_error_message  = $4,
       kyc_dojah_official_name  = $5,
       kyc_dojah_document_name  = $6,
       kyc_dojah_raw_response   = $7,
       kyc_dojah_checked_at     = now(),
       updated_at = now()
     WHERE username = $1 RETURNING *`,
    [
      username,
      method === 'document' ? 'dojah_document' : 'dojah_lookup',
      outcome || null,
      errorMessage || null,
      officialName || null,
      documentName || null,
      rawResponse ? JSON.stringify(rawResponse) : null,
    ]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

// Records the outcome of Dojah's liveness + selfie/ID face-match check
// (schema_dojah_liveness_migration.sql, services/providers/dojah.js
// runBiometricCheck()) — the additive biometric layer that runs alongside
// whichever primary check recordDojahCheck() already recorded, whenever a
// creator submits both an ID photo and a selfie. Same non-decisional
// contract as recordDojahCheck(): this never touches kyc_status, it only
// records what Dojah said for a reviewer (or a future auto-verify policy)
// to act on.
async function recordDojahBiometricCheck(username, {
  livenessOutcome, livenessProbability, faceDetected,
  selfieMatchOutcome, selfieMatchConfidence, selfieNameMatch,
}) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_dojah_liveness_outcome        = $2,
       kyc_dojah_liveness_probability    = $3,
       kyc_dojah_face_detected           = $4,
       kyc_dojah_selfie_match_outcome    = $5,
       kyc_dojah_selfie_match_confidence = $6,
       kyc_dojah_selfie_name_match       = $7,
       kyc_dojah_biometric_checked_at    = now(),
       updated_at = now()
     WHERE username = $1 RETURNING *`,
    [
      username,
      livenessOutcome || null,
      livenessProbability ?? null,
      faceDetected ?? null,
      selfieMatchOutcome || null,
      selfieMatchConfidence ?? null,
      selfieNameMatch ?? null,
    ]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

// ── eKYC Widget (any country) ───────────────────────────────────────────────
// See schema_dojah_widget_kyc_migration.sql. Distinct from submitKyc()
// above: the widget is a self-contained hosted flow (document capture +
// liveness + selfie/ID match + OCR name extraction, done entirely on
// Dojah's side), not a form submission of typed fullName/idType/idNumber.
// A creator can still have gone through submitKyc() first (e.g. resubmitted
// after a rejection) — kyc_full_name from that submission is what
// kyc_widget_name_match compares the OCR-extracted name against.

// Issues (or re-issues, if the creator abandoned/failed a prior attempt) a
// widget reference_id for this creator. Does NOT touch kyc_status — a
// creator can request a widget session before ever calling
// POST /kyc/submit; kyc_status stays 'unverified' until Dojah reports back.
async function createWidgetKycReference(username, referenceId) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_widget_reference_id = $2,
       kyc_widget_status       = 'Ongoing',
       kyc_check_method        = 'dojah_widget',
       -- A fresh session invalidates whatever the LAST widget session said —
       -- same reasoning as submitKyc()'s reset of the lookup/document
       -- fields on resubmission.
       kyc_widget_extracted_name     = NULL,
       kyc_widget_extracted_dob      = NULL,
       kyc_widget_document_type      = NULL,
       kyc_widget_document_country   = NULL,
       kyc_widget_name_match         = NULL,
       kyc_widget_id_check_passed    = NULL,
       kyc_widget_selfie_check_passed = NULL,
       kyc_widget_raw_notification   = NULL,
       kyc_widget_created_at         = now(),
       kyc_widget_updated_at         = NULL,
       updated_at = now()
     WHERE username = $1 RETURNING *`,
    [username, referenceId]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

// Looks up which creator a widget reference_id belongs to — the join every
// inbound POST /api/webhooks/dojah call needs (see the partial index in
// schema_dojah_widget_kyc_migration.sql).
async function getCreatorByWidgetReferenceId(referenceId) {
  const { rows } = await pool.query(
    `SELECT * FROM creators WHERE kyc_widget_reference_id = $1`,
    [referenceId]
  );
  return rows[0] ? rowToCreator(rows[0]) : null;
}

// Records what Dojah reported for a widget verification — from either the
// signed webhook (routes/webhooks.js POST /dojah) or a live re-fetch
// (services/providers/dojah.js getWidgetVerificationDetails(), used by
// GET /kyc/widget/status and the admin recheck route). Same non-decisional
// contract as recordDojahCheck()/recordDojahBiometricCheck(): never touches
// kyc_status — the caller decides verified/pending/rejected and calls
// reviewKyc() (or leaves it pending) separately.
async function recordWidgetKycResult(username, {
  verificationStatus, officialFullName, officialDob, documentType,
  documentCountry, nameMatch, idCheckPassed, selfieCheckPassed, raw,
}) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_widget_status              = $2,
       kyc_widget_extracted_name      = $3,
       kyc_widget_extracted_dob       = $4,
       kyc_widget_document_type       = $5,
       kyc_widget_document_country    = $6,
       kyc_widget_name_match          = $7,
       kyc_widget_id_check_passed     = $8,
       kyc_widget_selfie_check_passed = $9,
       kyc_widget_raw_notification    = $10,
       kyc_widget_updated_at          = now(),
       updated_at = now()
     WHERE username = $1 RETURNING *`,
    [
      username,
      verificationStatus || null,
      officialFullName || null,
      officialDob || null,
      documentType || null,
      documentCountry || null,
      nameMatch === null || nameMatch === undefined ? null : nameMatch,
      idCheckPassed === null || idCheckPassed === undefined ? null : idCheckPassed,
      selfieCheckPassed === null || selfieCheckPassed === undefined ? null : selfieCheckPassed,
      raw ? JSON.stringify(raw) : null,
    ]
  );
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  return rowToCreator(rows[0]);
}

// Finds widget sessions stuck at kyc_widget_status = 'Ongoing' for longer
// than `olderThanHours` — the "opened the widget and never finished" case
// services/widgetKycExpiryMonitor.js exists to clean up (see that file's
// header for why an expiry is needed at all: nothing else ever moves a
// session out of 'Ongoing' if the creator abandons it and Dojah never
// sends a webhook). Ordered oldest-first so a capped sweep (via `limit`)
// always clears the longest-stuck sessions first. Uses the partial index
// from schema_widget_kyc_expiry_migration.sql.
async function getStaleWidgetKycSessions({ olderThanHours, limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM creators
     WHERE kyc_widget_status = 'Ongoing'
       AND kyc_widget_created_at IS NOT NULL
       AND kyc_widget_created_at < now() - ($1 || ' hours')::interval
     ORDER BY kyc_widget_created_at ASC
     LIMIT $2`,
    [olderThanHours, limit]
  );
  return rows.map(rowToCreator).map(({ passwordHash, payoutPin, ...safe }) => safe);
}

// Marks a widget session as abandoned once it's past the timeout and one
// last live reconciliation attempt (services/widgetKycExpiryMonitor.js)
// still found nothing decisive. Reuses Dojah's own 'Abandoned' vocabulary
// (schema_dojah_widget_kyc_migration.sql's kyc_widget_status column
// comment lists it as one of Dojah's five verification_status values) —
// this is not a new state, just this app applying the same label Dojah
// itself would eventually use, sooner, since Dojah may never tell us.
//
// Guarded on BOTH kyc_widget_status = 'Ongoing' AND a matching
// reference_id, not just username: if the creator started a brand-new
// session (GET /kyc/widget/config re-issues one at any time) in the gap
// between the monitor reading the stale row and writing this update, the
// reference_id will already have moved on and this becomes a safe no-op
// instead of clobbering a session the creator is actively, currently in.
// Same idempotent-guard shape as reviewKyc()'s WHERE kyc_status =
// 'pending'. Never touches kyc_status — same non-decisional contract as
// recordWidgetKycResult().
async function expireWidgetKycSession(username, referenceId) {
  const { rows } = await pool.query(
    `UPDATE creators SET
       kyc_widget_status     = 'Abandoned',
       kyc_widget_updated_at = now(),
       updated_at = now()
     WHERE username = $1
       AND kyc_widget_reference_id = $2
       AND kyc_widget_status = 'Ongoing'
     RETURNING *`,
    [username, referenceId]
  );
  return rows[0] ? rowToCreator(rows[0]) : null;
}

async function listPendingKyc({ limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM creators WHERE kyc_status = 'pending'
     ORDER BY kyc_submitted_at ASC LIMIT $1`,
    [limit]
  );
  return rows.map(rowToCreator).map(({ passwordHash, payoutPin, ...safe }) => safe);
}

// Lightweight aggregate for services/kycQueueMonitor.js — a COUNT(*) +
// MIN(kyc_submitted_at) rather than pulling every pending row (which
// listPendingKyc() caps at `limit` anyway, so it would silently undercount
// once the backlog itself outgrows the cap the admin dashboard uses).
// oldestSubmittedAt is null only when the queue is empty.
async function getKycQueueStats() {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count, MIN(kyc_submitted_at) AS oldest_submitted_at
     FROM creators WHERE kyc_status = 'pending'`
  );
  return {
    count:             rows[0].count,
    oldestSubmittedAt: rows[0].oldest_submitted_at || null,
  };
}

// ── Payout destination OTP (2FA gate for CHANGING an existing destination) ───
//
// See schema_payout_otp_migration.sql for why this exists and why first-time
// setup is intentionally excluded from this flow.

function rowToPayoutOtp(row) {
  if (!row) return null;
  return {
    id:                 row.id,
    creatorId:          row.creator_id,
    pendingMethod:      row.pending_method,
    pendingDestination: row.pending_destination,
    pendingBankCode:    row.pending_bank_code,
    codeHash:           row.code_hash,
    attempts:           row.attempts,
    consumed:           row.consumed,
    expiresAt:          row.expires_at,
    createdAt:          row.created_at,
  };
}

/**
 * Creates a new pending payout-destination-change OTP row. Any previously
 * unconsumed code for this creator is invalidated first — only one pending
 * change can be in flight at a time, so a creator who requests a new code
 * can't be locked out by an older, forgotten one still counting down.
 */
async function createPayoutOtp(creatorId, { pendingMethod, pendingDestination, pendingBankCode }, codeHash, expiresAt) {
  await pool.query(
    `UPDATE payout_otp_codes SET consumed = true
     WHERE creator_id = $1 AND consumed = false`,
    [creatorId]
  );
  const { rows } = await pool.query(
    `INSERT INTO payout_otp_codes
       (creator_id, pending_method, pending_destination, pending_bank_code, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [creatorId, pendingMethod, pendingDestination, pendingBankCode ?? null, codeHash, expiresAt]
  );
  return rowToPayoutOtp(rows[0]);
}

/**
 * Returns the single active (unconsumed) OTP row for a creator, or null.
 * Callers still need to check expiry themselves — this doesn't filter on
 * expires_at because an expired-but-unconsumed row should still surface a
 * clear "code expired" message rather than a generic "no code requested".
 */
async function getActivePayoutOtp(creatorId) {
  const { rows } = await pool.query(
    `SELECT * FROM payout_otp_codes
     WHERE creator_id = $1 AND consumed = false
     ORDER BY created_at DESC LIMIT 1`,
    [creatorId]
  );
  return rowToPayoutOtp(rows[0]);
}

async function incrementPayoutOtpAttempts(otpId) {
  const { rows } = await pool.query(
    `UPDATE payout_otp_codes SET attempts = attempts + 1
     WHERE id = $1 RETURNING *`,
    [otpId]
  );
  return rowToPayoutOtp(rows[0]);
}

async function consumePayoutOtp(otpId) {
  const { rows } = await pool.query(
    `UPDATE payout_otp_codes SET consumed = true
     WHERE id = $1 RETURNING *`,
    [otpId]
  );
  return rowToPayoutOtp(rows[0]);
}

// Bulk version of the same "expired -> consumed" transition
// POST /api/payouts/configure/verify already applies one row at a time
// when a creator happens to hit an expired code — see that route's
// `if (new Date(otp.expiresAt).getTime() <= Date.now())` branch. This is
// for services/payoutOtpExpiryMonitor.js: a creator who requests a code
// and never attempts to confirm it never hits that branch at all, so
// without this sweep the row would sit at consumed = false indefinitely,
// long after it stopped being usable. A single UPDATE...RETURNING is safe
// here (unlike the widget-KYC session cleanup, there's no external
// provider state to reconcile with first — expiry is purely a local
// timestamp comparison) and is itself idempotent: re-running finds
// nothing left to touch. Returns the rows that were just expired, most
// recent first, capped at `limit` per sweep so one run on a large backlog
// can't run unboundedly long.
async function expireStalePayoutOtps({ limit = 500 } = {}) {
  const { rows } = await pool.query(
    `UPDATE payout_otp_codes SET consumed = true
     WHERE id IN (
       SELECT id FROM payout_otp_codes
       WHERE consumed = false AND expires_at <= now()
       ORDER BY expires_at ASC
       LIMIT $1
     )
     RETURNING *`,
    [limit]
  );
  return rows.map(rowToPayoutOtp);
}

/**
 * Lists payout-destination-change OTP activity across ALL creators, most
 * recent first — for admin visibility into the audit trail described in
 * schema_payout_otp_migration.sql. Nothing in this table is ever deleted
 * (see createPayoutOtp/consumePayoutOtp — both only ever UPDATE `consumed`),
 * so this reflects the complete history, not just currently-pending rows.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.pendingOnly] — if true, only unconsumed rows
 * @param {number}  [opts.limit]       — defaults to 200
 */
async function listPayoutOtpActivity({ pendingOnly = false, limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT o.*, c.username AS creator_username, c.email AS creator_email
     FROM payout_otp_codes o
     JOIN creators c ON c.id = o.creator_id
     ${pendingOnly ? 'WHERE o.consumed = false' : ''}
     ORDER BY o.created_at DESC
     LIMIT $1`,
    [limit]
  );
  return rows.map(row => {
    const { codeHash, ...safe } = rowToPayoutOtp(row);
    return {
      ...safe,
      creatorUsername: row.creator_username,
      creatorEmail:    row.creator_email,
    };
  });
}

/**
 * Safely adjusts a creator's balance and/or heldBalance by a delta amount,
 * using SELECT ... FOR UPDATE inside a transaction so concurrent requests
 * against the SAME creator are forced to wait their turn — Postgres
 * physically blocks a second withdrawal from reading the row until the
 * first one commits or rolls back. This is the real fix for the
 * double-spend race condition that file-based storage could only guard
 * against with an in-app flag.
 *
 * @param {string} username
 * @param {object} deltas - e.g. { balance: '-50.00', heldBalance: '+50.00' }
 *                           Pass a string with explicit sign; both keys optional.
 *                           Optional `idVerificationFeeCharged: true|false` sets
 *                           creators.id_verification_fee_charged in this SAME
 *                           locked update — used by routes/payouts.js's fiat
 *                           /withdraw route to flip it true atomically with
 *                           the debit that applied the fee (so a concurrent
 *                           second withdrawal can never also apply it), and
 *                           to flip it back false on a reversal (permanent
 *                           disbursement failure / exhausted retries), so
 *                           the fee is retried on the creator's next actual
 *                           withdrawal.
 * @returns {object} the updated creator row (rowToCreator shape)
 * @throws if the resulting balance or heldBalance would go negative —
 *         caller should catch this and treat it as "insufficient funds"
 */
async function adjustCreatorBalance(username, deltas) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      'SELECT * FROM creators WHERE username = $1 FOR UPDATE',
      [username]
    );
    if (!rows[0]) {
      throw new Error(`Creator @${username} not found.`);
    }

    const current = rows[0];
    const newBalance     = deltas.balance     !== undefined
      ? addDecimalStrings(current.balance, deltas.balance)
      : current.balance;
    const newHeldBalance = deltas.heldBalance !== undefined
      ? addDecimalStrings(current.held_balance, deltas.heldBalance)
      : current.held_balance;
    const newIdVerificationFeeCharged = deltas.idVerificationFeeCharged !== undefined
      ? deltas.idVerificationFeeCharged
      : current.id_verification_fee_charged;

    // Negative-balance guard — Postgres NUMERIC allows negative values by
    // default, so we enforce the business rule here, inside the same
    // locked transaction, before anything else can read a bad value.
    // Uses Decimal rather than Number for consistency with the rest of
    // this file's money-math discipline (Number() risks precision loss on
    // extreme values; Decimal never does).
    //
    // Both balance AND heldBalance are checked — this used to only check
    // balance, which meant a heldBalance-only delta (e.g. a dispute
    // clawback racing a hold release) could drive held_balance negative
    // with no error at all. Every caller that decrements heldBalance
    // (routes/webhooks.js's clawback handlers, services/holdRelease.js)
    // already treats a thrown error here as "skip this one, a later pass
    // will re-evaluate against the then-current balance" — so making this
    // guard actually fire is a safe tightening, not a behavior change that
    // needs new callers to handle it.
    if (!deltas.allowNegative && new Decimal(newBalance).isNegative()) {
      throw new Error(`Insufficient balance for @${username}.`);
    }
    if (!deltas.allowNegative && new Decimal(newHeldBalance).isNegative()) {
      throw new Error(`Insufficient held balance for @${username}.`);
    }

    const updateRes = await client.query(
      `UPDATE creators SET balance = $2, held_balance = $3, id_verification_fee_charged = $4, updated_at = now()
       WHERE username = $1 RETURNING *`,
      [username, newBalance, newHeldBalance, newIdVerificationFeeCharged]
    );

    await client.query('COMMIT');
    return rowToCreator(updateRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Decimal-safe string addition for the locked balance path above.
// Uses Decimal.js — consistent with the rest of the codebase and avoids
// the float bleed that Math.round(parseFloat * 100) accumulates on repeated
// small additions (e.g. +0.001 UGX on every tip in a long-running session).
const Decimal = require('decimal.js');
function addDecimalStrings(a, b) {
  return new Decimal(String(a)).plus(new Decimal(String(b))).toFixed(2);
}

async function getAllCreators() {
  const { rows } = await pool.query('SELECT * FROM creators ORDER BY created_at DESC');
  // Strip password_hash and payout_pin_hash before returning to admin —
  // never expose hashed credentials, even hashed ones, outside auth flows.
  return rows.map(rowToCreator).map(({ passwordHash, payoutPin, ...safe }) => safe);
}

// ── Transactions ──────────────────────────────────────────────────────────────

/**
 * Inserts a new transaction row. Looks up the creator's UUID from their
 * username first since the schema stores creator_id, not creator_username
 * — callers everywhere else still just pass `creator: 'some_username'`.
 */
async function addTransaction(tx) {
  const creatorRow = await pool.query(
    'SELECT id FROM creators WHERE username = $1',
    [tx.creator]
  );
  if (!creatorRow.rows[0]) {
    throw new Error(`Cannot create transaction — creator @${tx.creator} not found.`);
  }
  const creatorId = creatorRow.rows[0].id;

  try {
    const { rows } = await pool.query(
      `INSERT INTO transactions
         (transaction_id, creator_id, type, status, idempotency_key,
          currency,
          tip_amount, network_fee, total_charged, platform_fee, creator_receives,
          payer_email, payer_name, payment_method, provider, provider_ref, credited,
          held, hold_release_at, hold_released,
          withdraw_amount, provider_fee, provider_name, fee_description,
          id_verification_fee,
          gift_id, gift_name,
          product_id, product_name, product_type, shipping_address,
          fan_currency, fan_total_charged,
          split_group_id, split_role, split_percent, split_partner_username,
          fan_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38)
       RETURNING *, $39::text AS creator_username`,
      [
        tx.transactionId,
        creatorId,
        tx.type,
        tx.status || 'pending',
        tx.idempotencyKey || null,

        tx.currency || null,           // stored on tx so webhooks/logs don't need a JOIN

        tx.tipAmount || null,
        tx.networkFee || null,
        tx.totalCharged || null,
        tx.platformFee || null,
        tx.creatorReceives || null,
        tx.payerEmail || null,
        tx.payerName || null,
        tx.paymentMethod || null,
        tx.provider || null,
        tx.providerRef || null,
        tx.credited || false,

        tx.held || false,
        tx.holdReleaseAt || null,
        tx.holdReleased || false,

        tx.withdrawAmount || null,
        tx.providerFee || null,
        tx.providerName || tx.provider || null,
        tx.feeDescription || null,

        // NULL on every transaction except a creator's flagged first fiat
        // withdrawal — see services/feeEngine.js applyIdVerificationFee().
        tx.idVerificationFee || null,

        // NULL for every non-gift tip and for every withdrawal — enforced at
        // the DB level too, see chk_gift_only_on_tip in
        // schema_gift_catalog_migration.sql
        tx.giftId || null,
        tx.giftName || null,

        // NULL unless this is a digital product purchase — see
        // services/digitalProducts.js resolvePurchaseAmount() and
        // schema_digital_products_migration.sql (chk_product_only_on_tip
        // mirrors chk_gift_only_on_tip at the DB level).
        tx.productId || null,
        tx.productName || null,
        tx.productType || null,

        // Only ever set when productType === 'PHYSICAL' — captured at
        // checkout by routes/checkout.js and validated by
        // middleware/validate.js sanitizeShippingAddress() before it ever
        // reaches here. See schema_digital_product_physical_migration.sql
        // (chk_shipping_only_on_physical_product enforces this at the DB
        // level too).
        tx.shippingAddress ? JSON.stringify(tx.shippingAddress) : null,

        // What the fan actually paid, in their own currency — NULL when they
        // were charged in the creator's currency (see resolveFanCharge() in
        // routes/checkout.js and schema_fan_currency_migration.sql).
        tx.fanCurrency || null,
        tx.fanTotalCharged || null,

        // Co-stream split-tip fields — NULL for every ordinary tip. See
        // schema_costream_split_tip_migration.sql and services/feeEngine.js
        // splitInboundQuote() for how these get populated by
        // routes/checkout.js's /co/:slug/process-tip.
        tx.splitGroupId || null,
        tx.splitRole || null,
        tx.splitPercent || null,
        tx.splitPartnerUsername || null,

        // Set when the fan was logged in at checkout time
        // (routes/checkout.js reads the fan JWT if present — see
        // middleware/fanAuth.js's optionalFanAuth). NULL for guest tips,
        // which stay linkable later via linkFanGuestActivity() below.
        tx.fanId || null,

        tx.creator,
      ]
    );
    return rowToTransaction(rows[0]);
  } catch (err) {
    // Unique violation on idempotency_key (schema.sql: `idempotency_key TEXT
    // UNIQUE`) means a concurrent request carrying the exact same
    // Idempotency-Key header won the insert race between routes/checkout.js's
    // pre-check (getTransactionByIdempotencyKey) and this INSERT — both
    // requests passed the pre-check because neither had committed yet. This
    // is not a money-safety issue (the constraint guarantees only one row for
    // this key can ever exist, so no double charge is possible either way) —
    // without this catch, though, the loser of the race got a raw 500
    // instead of the same "duplicate request" response the pre-check path
    // already returns. Tag the error so the caller can look up and return
    // the winning row instead of surfacing the DB error.
    if (err.code === '23505' && err.constraint === 'transactions_idempotency_key_key') {
      const conflict = new Error(`Duplicate idempotency key: ${tx.idempotencyKey}`);
      conflict.isIdempotencyConflict = true;
      conflict.idempotencyKey = tx.idempotencyKey;
      throw conflict;
    }
    throw err;
  }
}

/**
 * Generic partial update — mirrors the old `db.updateTransaction(id, {...})`
 * call shape used throughout routes/webhooks.js and routes/payouts.js.
 * Only known, mapped columns are written; unrecognized keys are ignored
 * (matches old behavior where extra JS object keys were harmless).
 */
async function updateTransaction(transactionId, updates) {
  const setClauses = [];
  const values = [transactionId];
  let paramIndex = 2;

  for (const [key, value] of Object.entries(updates)) {
    const column = TX_UPDATABLE_COLUMNS[key];
    if (column === undefined) {
      console.warn(`[db] updateTransaction: unknown field "${key}" ignored.`);
      continue;
    }
    if (column === null) continue; // intentionally non-persisted field (e.g. `error`)
    setClauses.push(`${column} = $${paramIndex}`);
    values.push(value);
    paramIndex++;
  }

  if (setClauses.length === 0) {
    // Nothing to update — just return the current row untouched.
    return getTransaction(transactionId);
  }

  setClauses.push('updated_at = now()');

  const { rows } = await pool.query(
    `UPDATE transactions SET ${setClauses.join(', ')}
     WHERE transaction_id = $1
     RETURNING *, (SELECT username FROM creators WHERE id = transactions.creator_id) AS creator_username`,
    values
  );
  return rowToTransaction(rows[0]);
}

async function getTransaction(transactionId) {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.transaction_id = $1`,
    [transactionId]
  );
  return rowToTransaction(rows[0]);
}

/**
 * Atomically claims a transaction for crediting — the fix for the
 * double-credit race present in every webhook handler (Stripe, Paystack,
 * PawaPay, MercadoPago, Xendit, NOWPayments).
 *
 * The old pattern was: getTransaction() (plain SELECT), check
 * `!tx.credited` in JS, then a separate updateTransaction(id, { credited:
 * true }). That's a classic read-check-then-write TOCTOU race, not an
 * atomic compare-and-swap — two concurrent deliveries of the same webhook
 * event (explicitly expected, documented behavior for these providers) can
 * both read credited=false, both pass the JS check, and both proceed to
 * credit the balance.
 *
 * This does the claim as a single conditional UPDATE: `WHERE credited =
 * false` is checked and flipped atomically by Postgres itself, so only one
 * of two concurrent callers can ever get a row back. Callers MUST treat a
 * null/undefined return as "already credited, do nothing further" — this
 * mirrors the `ledger_applied` guard pattern already used correctly by
 * finalizeConversion() elsewhere in this file.
 *
 * @returns {object|null} the updated transaction row if this call won the
 *   race and should proceed to credit the balance; null if some other
 *   call already claimed it (or the transaction doesn't exist).
 */
async function claimTransactionForCredit(transactionId) {
  const { rows } = await pool.query(
    `UPDATE transactions
     SET credited = true, updated_at = now()
     WHERE transaction_id = $1 AND credited = false
     RETURNING *, (SELECT username FROM creators WHERE id = transactions.creator_id) AS creator_username`,
    [transactionId]
  );
  if (!rows[0]) return null;
  return rowToTransaction(rows[0]);
}

/**
 * Atomically claims a transaction for dispute clawback — same fix as
 * claimTransactionForCredit(), applied to routes/webhooks.js's
 * charge.dispute.created handler.
 *
 * Stripe uses at-least-once webhook delivery and can redeliver a dispute
 * event (timeout, manual redelivery from the dashboard). The old pattern
 * read the transaction, clawed back the balance, then separately set
 * status: 'disputed' — a read-check-then-write race where two near-
 * simultaneous deliveries could both read a non-disputed status and both
 * execute the clawback, debiting the creator twice for one dispute.
 *
 * This does the claim as a single conditional UPDATE: `WHERE status !=
 * 'disputed'` is checked and flipped atomically by Postgres, so only one of
 * two concurrent callers can ever get a row back. Callers MUST treat a
 * null/undefined return as "already clawed back, do nothing further."
 *
 * @returns {object|null} the pre-claim transaction row (for computing the
 *   clawback amount) if this call won the race and should proceed; null if
 *   some other call already claimed it (or the transaction doesn't exist).
 */
async function claimTransactionForDispute(transactionId) {
  const { rows } = await pool.query(
    `UPDATE transactions
     SET status = 'disputed', updated_at = now()
     WHERE transaction_id = $1 AND status != 'disputed'
     RETURNING *, (SELECT username FROM creators WHERE id = transactions.creator_id) AS creator_username`,
    [transactionId]
  );
  if (!rows[0]) return null;
  return rowToTransaction(rows[0]);
}

// ── Dispute / chargeback queue ────────────────────────────────────────────────
//
// See schema_dispute_queue_migration.sql. One row per dispute, inserted by
// routes/webhooks.js immediately after claimTransactionForDispute() wins the
// idempotency race and the clawback is applied (or attempted) — so this
// table's existence is a direct side-effect of a real clawback, never
// speculative.

function rowToDispute(row) {
  if (!row) return null;
  return {
    id:                row.id,
    transactionId:     row.transaction_id,
    creator:           row.creator_username || row.creator_id,
    provider:          row.provider,
    providerDisputeId: row.provider_dispute_id,
    reason:            row.reason,
    amountAtRisk:      row.amount_at_risk !== null ? row.amount_at_risk.toString() : null,
    currency:          row.currency,
    clawedBackFrom:    row.clawed_back_from,
    status:            row.status,
    respondBy:         row.respond_by,
    openedAt:          row.opened_at,
    resolvedAt:        row.resolved_at,
    reviewer:          row.reviewer,
    reviewerNote:      row.reviewer_note,
    restored:          row.restored || false,
    restoredAt:        row.restored_at || null,
    restoredBy:        row.restored_by || null,
    updatedAt:         row.updated_at,
  };
}

/**
 * @param {object} params
 * @param {string} params.transactionId
 * @param {string} params.creatorUsername
 * @param {string} params.provider - 'stripe' | 'paystack'
 * @param {string|null} params.providerDisputeId
 * @param {string|null} params.reason
 * @param {string} params.amountAtRisk
 * @param {string} params.currency
 * @param {'held_balance'|'withdrawable_balance'} params.clawedBackFrom
 * @param {Date|null} params.respondBy
 */
async function insertDispute({ transactionId, creatorUsername, provider, providerDisputeId, reason, amountAtRisk, currency, clawedBackFrom, respondBy }) {
  const { rows } = await pool.query(
    `INSERT INTO dispute_queue (
       transaction_id, creator_id, provider, provider_dispute_id, reason,
       amount_at_risk, currency, clawed_back_from, respond_by
     )
     VALUES ($1, (SELECT id FROM creators WHERE username = $2), $3, $4, $5, $6, $7, $8, $9)
     RETURNING *, (SELECT username FROM creators WHERE id = dispute_queue.creator_id) AS creator_username`,
    [transactionId, creatorUsername, provider, providerDisputeId || null, reason || null,
     amountAtRisk, currency || null, clawedBackFrom, respondBy || null]
  );
  return rowToDispute(rows[0]);
}

/**
 * ?status=open|needs_response|under_review|won|lost|all — defaults to
 * everything still active (i.e. omits won/lost), same convention as
 * listFraudAttempts()'s outcome filter.
 */
async function listDisputes({ status, limit = 200 } = {}) {
  const params = [];
  let where = `1=1`;
  if (status && status !== 'all') {
    params.push(status);
    where = `d.status = $${params.length}`;
  } else if (!status) {
    where = `d.status IN ('open', 'needs_response', 'under_review')`;
  }
  params.push(limit);
  const { rows } = await pool.query(
    `SELECT d.*, c.username AS creator_username
     FROM dispute_queue d
     JOIN creators c ON c.id = d.creator_id
     WHERE ${where}
     ORDER BY d.opened_at ASC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(rowToDispute);
}

// Lightweight aggregate for services/disputeQueueMonitor.js — same
// reasoning as getKycQueueStats(): listDisputes() caps at `limit` (200 by
// default), so it would silently undercount a backlog that itself grows
// past that cap. Scoped to the same active-dispute set idx_dispute_queue_open
// already indexes (open, needs_response, under_review).
async function getDisputeQueueStats() {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount_at_risk), 0) AS amount_at_risk
     FROM dispute_queue WHERE status IN ('open', 'needs_response', 'under_review')`
  );
  return {
    count:        rows[0].count,
    amountAtRisk: rows[0].amount_at_risk.toString(),
  };
}

/**
 * Active disputes whose provider evidence-submission deadline
 * (`respond_by` — "if known", per schema_dispute_queue_migration.sql, so
 * rows without one are excluded rather than treated as either safe or at
 * risk) is already past, or will pass within `withinHours`. Missing this
 * deadline typically means an automatic loss with the provider, not just
 * a slow admin response — closer in stakes to a withdrawal SLA breach
 * than to the general "queue is getting long" signal getDisputeQueueStats()
 * covers, so it's kept as its own query rather than folded into the count.
 *
 * hoursRemaining is negative for already-passed deadlines, same convention
 * as getAtRiskWithdrawals() — ordering by it ASC surfaces the worst first.
 *
 * @param {{withinHours: number}} opts
 */
async function getAtRiskDisputes({ withinHours = 48 } = {}) {
  const { rows } = await pool.query(
    `SELECT d.id, d.transaction_id, c.username AS creator_username, d.amount_at_risk, d.currency,
            d.respond_by, EXTRACT(EPOCH FROM (d.respond_by - now())) / 3600 AS hours_remaining
     FROM dispute_queue d
     JOIN creators c ON c.id = d.creator_id
     WHERE d.status IN ('open', 'needs_response', 'under_review')
       AND d.respond_by IS NOT NULL
       AND d.respond_by <= now() + ($1::numeric * interval '1 hour')
     ORDER BY hours_remaining ASC`,
    [withinHours]
  );
  return rows.map(row => ({
    id:             row.id,
    transactionId:  row.transaction_id,
    creator:        row.creator_username,
    amountAtRisk:   row.amount_at_risk !== null ? row.amount_at_risk.toString() : null,
    currency:       row.currency,
    respondBy:      row.respond_by,
    hoursRemaining: Math.round(parseFloat(row.hours_remaining) * 10) / 10,
  }));
}

async function getDispute(id) {
  const { rows } = await pool.query(
    `SELECT d.*, c.username AS creator_username
     FROM dispute_queue d
     JOIN creators c ON c.id = d.creator_id
     WHERE d.id = $1`,
    [id]
  );
  return rowToDispute(rows[0]);
}

async function resolveDispute(id, { status, reviewer, note }) {
  if (!['won', 'lost', 'needs_response', 'under_review'].includes(status)) {
    throw new Error(`Invalid dispute status: ${status}`);
  }
  const resolvedAt = (status === 'won' || status === 'lost') ? new Date() : null;
  const { rows } = await pool.query(
    `UPDATE dispute_queue SET
       status        = $2,
       reviewer      = COALESCE($3, reviewer),
       reviewer_note = COALESCE($4, reviewer_note),
       resolved_at   = COALESCE($5, resolved_at),
       updated_at    = now()
     WHERE id = $1
     RETURNING *, (SELECT username FROM creators WHERE id = dispute_queue.creator_id) AS creator_username`,
    [id, status, reviewer || null, note || null, resolvedAt]
  );
  return rowToDispute(rows[0]);
}

async function listDisputesForCreator(username) {
  const { rows } = await pool.query(
    `SELECT d.*, c.username AS creator_username
     FROM dispute_queue d
     JOIN creators c ON c.id = d.creator_id
     WHERE c.username = $1
     ORDER BY d.opened_at DESC`,
    [username]
  );
  return rows.map(rowToDispute);
}

/**
 * Restores a creator's balance after a dispute they won, and reverts the
 * transaction out of 'disputed' status back to 'success'. This is the
 * "deliberate, reviewed action" that resolveDispute() (status → 'won')
 * deliberately does NOT do automatically — see that function's comment.
 *
 * Two-part atomic claim, same idempotency shape as claimTransactionForDispute():
 *   1. `UPDATE dispute_queue SET restored = true WHERE id = $1 AND status =
 *      'won' AND restored = false` — only one caller can ever win this race,
 *      and it's impossible to restore a dispute that isn't marked 'won' or
 *      that was already restored.
 *   2. If the claim succeeds, credit the creator's WITHDRAWABLE balance
 *      (never heldBalance) for amount_at_risk, and flip the transaction back
 *      to 'success' if it's still 'disputed'.
 *
 * WHY WITHDRAWABLE BALANCE, NEVER HELD BALANCE — even for disputes that
 * were originally clawed back from held_balance: dispute resolution
 * (evidence review) routinely takes weeks, so by the time a dispute
 * resolves as 'won' the original hold window (7-15 days) has almost always
 * already matured. Restoring into held_balance would incorrectly re-lock
 * funds behind a hold that's already effectively expired, with nothing in
 * this codebase left to ever release it. Crediting withdrawable balance
 * directly is the correct behavior regardless of which bucket the clawback
 * originally came from.
 *
 * @param {string} disputeId
 * @param {string} restoredBy - self-reported admin actor, same convention as `reviewer`
 * @returns {{ restored: boolean, dispute?: object, newBalance?: string }}
 *   restored:false means some other call already restored this dispute (or
 *   it isn't in a restorable state) — callers must treat that as a no-op,
 *   not an error.
 */
async function restoreDisputeWin(disputeId, restoredBy) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const claim = await client.query(
      `UPDATE dispute_queue
       SET restored = true, restored_at = now(), restored_by = $2, updated_at = now()
       WHERE id = $1 AND status = 'won' AND restored = false
       RETURNING *, (SELECT username FROM creators WHERE id = dispute_queue.creator_id) AS creator_username`,
      [disputeId, restoredBy || null]
    );

    if (!claim.rows[0]) {
      await client.query('ROLLBACK');
      return { restored: false };
    }

    const dispute = rowToDispute(claim.rows[0]);

    const creatorRow = await client.query(
      'SELECT * FROM creators WHERE id = (SELECT creator_id FROM dispute_queue WHERE id = $1) FOR UPDATE',
      [disputeId]
    );
    if (!creatorRow.rows[0]) {
      throw new Error(`Creator for dispute ${disputeId} not found.`);
    }
    const current = creatorRow.rows[0];
    const newBalance = addDecimalStrings(current.balance, dispute.amountAtRisk);

    const updateRes = await client.query(
      `UPDATE creators SET balance = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [current.id, newBalance]
    );

    await client.query(
      `UPDATE transactions SET status = 'success', updated_at = now()
       WHERE transaction_id = $1 AND status = 'disputed'`,
      [dispute.transactionId]
    );

    await client.query('COMMIT');
    return { restored: true, dispute, newBalance: updateRes.rows[0].balance };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Finds a transaction by its provider reference (e.g. a Stripe PaymentIntent
 * or charge ID). Used by the Stripe dispute-clawback handler in
 * routes/webhooks.js: a charge.dispute.created event's data.object is a
 * Dispute, not a PaymentIntent — it never carries the txId we set in our
 * own metadata at checkout time, only a plain string payment_intent/charge
 * ID. providerRef is what we stored (routes/checkout.js sets
 * providerRef: result.providerRef from stripe.js's initiate(), which is
 * paymentIntent.id) — so looking the transaction up by that ID is the
 * reliable way to resolve a dispute back to a BayaCash transaction.
 *
 * @param {string} providerRef
 * @returns {Promise<object|null>}
 */
async function getTransactionByProviderRef(providerRef) {
  if (!providerRef) return null;
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.provider_ref = $1
     ORDER BY t.created_at DESC
     LIMIT 1`,
    [providerRef]
  );
  return rowToTransaction(rows[0]);
}

// ── Fan-tip refunds ─────────────────────────────────────────────────────────
//
// See schema_refunds_migration.sql for the full design rationale. Called
// exclusively from services/refunds.js — routes/admin.js never touches
// these directly, same separation dispute_queue and payout_retry_queue
// already enforce.

function rowToRefund(row) {
  if (!row) return null;
  return {
    id:                row.id,
    transactionId:     row.transaction_id,
    creator:           row.creator_username || row.creator_id,
    provider:          row.provider,
    providerRefundId:  row.provider_refund_id,
    amount:            row.amount !== null ? row.amount.toString() : null,
    creatorDebit:      row.creator_debit !== null && row.creator_debit !== undefined ? row.creator_debit.toString() : null,
    currency:          row.currency,
    reason:            row.reason,
    initiatedBy:       row.initiated_by,
    debitedFrom:       row.debited_from,
    status:            row.status,
    failureReason:     row.failure_reason,
    createdAt:         row.created_at,
    updatedAt:         row.updated_at,
  };
}

/**
 * Claims a refund attempt for a transaction — INSERTs a 'pending' row.
 * idx_refunds_active_per_tx (a partial unique index on transaction_id WHERE
 * status IN ('pending','succeeded')) is the actual idempotency guard: a
 * second concurrent/duplicate call for the same transaction hits a unique
 * violation, which this catches and reports as "no claim" rather than an
 * error — same pattern as db.claimTransactionForDispute()'s null-return
 * convention, just enforced by a constraint instead of a conditional UPDATE
 * (a refund is a new row, not a state transition on an existing one).
 *
 * @returns {object|null} the new pending refund row, or null if this
 *   transaction already has an active (pending or succeeded) refund.
 */
async function claimRefund({ transactionId, creatorUsername, provider, amount, currency, reason, initiatedBy }) {
  try {
    const { rows } = await pool.query(
      `INSERT INTO refunds (transaction_id, creator_id, provider, amount, currency, reason, initiated_by, status)
       VALUES ($1, (SELECT id FROM creators WHERE username = $2), $3, $4, $5, $6, $7, 'pending')
       RETURNING *, (SELECT username FROM creators WHERE id = refunds.creator_id) AS creator_username`,
      [transactionId, creatorUsername, provider, amount, currency || null, reason || null, initiatedBy || null]
    );
    return rowToRefund(rows[0]);
  } catch (err) {
    if (err.code === '23505') return null; // unique violation — already has an active refund
    throw err;
  }
}

/**
 * Marks a pending refund as 'failed' — the provider call errored or
 * reported non-success. The transaction is deliberately left untouched
 * (still 'success') so a fresh refund attempt can be claimed and retried;
 * only a 'succeeded' completion ever moves the transaction to 'refunded'.
 */
async function failRefund(refundId, failureReason) {
  const { rows } = await pool.query(
    `UPDATE refunds SET status = 'failed', failure_reason = $2, updated_at = now()
     WHERE id = $1 AND status = 'pending'
     RETURNING *, (SELECT username FROM creators WHERE id = refunds.creator_id) AS creator_username`,
    [refundId, (failureReason || '').toString().slice(0, 2000)]
  );
  return rowToRefund(rows[0]);
}

/**
 * Completes a refund the provider has confirmed: debits the creator's
 * ledger for their share (transactions.creator_receives) and flips the
 * transaction to 'refunded'. Same held-vs-withdrawable bucket logic as the
 * dispute clawback handlers in routes/webhooks.js — debits held_balance if
 * the hold hasn't released yet, otherwise withdrawable balance (allowed to
 * go negative, recovered from future tips).
 *
 * Locks the refund row FOR UPDATE and requires status = 'pending' before
 * doing anything — a second call for an already-completed refund (e.g. a
 * retried webhook-like delivery from a caller) is a safe no-op, not a
 * double debit.
 *
 * @returns {{ completed: boolean, refund?: object, newBalance?: string }}
 */
async function completeRefund(refundId, { providerRefundId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const refundLock = await client.query(
      `SELECT * FROM refunds WHERE id = $1 FOR UPDATE`,
      [refundId]
    );
    const refundRow = refundLock.rows[0];
    if (!refundRow || refundRow.status !== 'pending') {
      await client.query('ROLLBACK');
      return { completed: false };
    }

    const txLock = await client.query(
      `SELECT t.*, c.username AS creator_username
       FROM transactions t JOIN creators c ON c.id = t.creator_id
       WHERE t.transaction_id = $1 FOR UPDATE OF t`,
      [refundRow.transaction_id]
    );
    const tx = txLock.rows[0];
    if (!tx) {
      throw new Error(`Transaction ${refundRow.transaction_id} not found while completing refund ${refundId}.`);
    }

    const creatorDebit = tx.creator_receives !== null ? tx.creator_receives.toString() : '0';
    const stillHeld = tx.held && !tx.hold_released;
    const debitedFrom = stillHeld ? 'held_balance' : 'withdrawable_balance';

    const creatorRow = await client.query(
      'SELECT * FROM creators WHERE id = $1 FOR UPDATE',
      [tx.creator_id]
    );
    const current = creatorRow.rows[0];
    if (!current) {
      throw new Error(`Creator for transaction ${tx.transaction_id} not found.`);
    }

    let newBalanceRow;
    if (stillHeld) {
      const newHeld = addDecimalStrings(current.held_balance, `-${creatorDebit}`);
      newBalanceRow = await client.query(
        `UPDATE creators SET held_balance = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [current.id, new Decimal(newHeld).isNegative() ? '0' : newHeld]
      );
    } else {
      // Allowed to go negative — same reasoning as the dispute clawback
      // handlers: recovered from the creator's future tips.
      const newBalance = addDecimalStrings(current.balance, `-${creatorDebit}`);
      newBalanceRow = await client.query(
        `UPDATE creators SET balance = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [current.id, newBalance]
      );
    }

    const updatedRefund = await client.query(
      `UPDATE refunds SET
         status = 'succeeded',
         provider_refund_id = $2,
         creator_debit = $3,
         debited_from = $4,
         updated_at = now()
       WHERE id = $1
       RETURNING *, (SELECT username FROM creators WHERE id = refunds.creator_id) AS creator_username`,
      [refundId, providerRefundId || null, creatorDebit, debitedFrom]
    );

    await client.query(
      `UPDATE transactions SET status = 'refunded', updated_at = now()
       WHERE transaction_id = $1 AND status = 'success'`,
      [tx.transaction_id]
    );

    await client.query('COMMIT');
    return {
      completed: true,
      refund: rowToRefund(updatedRefund.rows[0]),
      newBalance: stillHeld ? newBalanceRow.rows[0].held_balance : newBalanceRow.rows[0].balance,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getRefund(id) {
  const { rows } = await pool.query(
    `SELECT r.*, c.username AS creator_username
     FROM refunds r JOIN creators c ON c.id = r.creator_id
     WHERE r.id = $1`,
    [id]
  );
  return rowToRefund(rows[0]);
}

// Lightweight aggregate for services/refundQueueMonitor.js — same
// reasoning as getKycQueueStats(): listRefunds() caps at `limit` (200 by
// default), so it would silently undercount a backlog that itself grows
// past that cap. Deliberately count-and-age only, no summed amount —
// refunds span every provider currency (USD, KES, NGN, MXN, ...) so a
// single summed total across rows would mix currencies into a
// meaningless number, unlike getDisputeQueueStats()'s amount_at_risk
// which is tracked in a single reporting currency.
async function getRefundQueueStats() {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count, MIN(created_at) AS oldest_created_at
     FROM refunds WHERE status = 'pending'`
  );
  return {
    count:           rows[0].count,
    oldestCreatedAt: rows[0].oldest_created_at || null,
  };
}

/**
 * ?status=pending|succeeded|failed|all — defaults to 'pending' (the admin
 * queue's core view), same convention as listDisputes()/listFraudAttempts().
 */
async function listRefunds({ status, limit = 200 } = {}) {
  const params = [];
  let where = `1=1`;
  if (status && status !== 'all') {
    params.push(status);
    where = `r.status = $${params.length}`;
  } else if (!status) {
    where = `r.status = 'pending'`;
  }
  params.push(limit);
  const { rows } = await pool.query(
    `SELECT r.*, c.username AS creator_username
     FROM refunds r
     JOIN creators c ON c.id = r.creator_id
     WHERE ${where}
     ORDER BY r.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(rowToRefund);
}

/**
 * Returns tip transactions eligible for the reconciliation sweep
 * (services/reconciliation.js): terminal-state ('success' or 'failed'),
 * has a provider_ref to re-verify, created within the lookback window.
 *
 * 'pending' rows are deliberately excluded — reconciliation only re-checks
 * transactions BayaCash already believes are resolved one way or the
 * other; a still-pending row just hasn't settled yet, which isn't a
 * reconciliation concern. Withdrawals are excluded too — those already
 * have their own retry/dead-letter path (services/payoutRetryQueue.js).
 *
 * @param {{hoursBack: number}} opts
 * @returns {Promise<object[]>}
 */
async function listReconcilableTransactions({ hoursBack = 48 } = {}) {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.type = 'tip'
       AND t.status IN ('success', 'failed')
       AND t.provider_ref IS NOT NULL
       -- Split-tip sibling ("B") rows share their provider_ref with row A
       -- purely as a mirror (services/db.js getSplitSiblings /
       -- routes/webhooks.js creditCreatorIfNeeded) — row A already gets
       -- independently verified here, so re-checking B's copy would just
       -- verify the same provider charge twice and, worse, compare the
       -- provider's full-charge status/fee against B's own partial share.
       AND t.split_role IS DISTINCT FROM 'B'
       AND t.created_at >= now() - ($1 || ' hours')::interval
     ORDER BY t.created_at DESC`,
    [hoursBack]
  );
  return rows.map(rowToTransaction);
}

/**
 * Crypto withdrawals sitting in 'pending' with a provider_ref — i.e. sent to
 * NOWPayments and awaiting the 2FA code that confirms the send (see
 * services/providers/nowpayments.js disburse()/verifyPayout()). Surfaced to
 * admin via GET /api/admin/crypto/payouts/pending so someone knows to check
 * the account email/authenticator before NOWPayments auto-rejects them
 * (~1 hour).
 */
async function listPendingCryptoPayouts() {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.type = 'withdrawal'
       AND t.crypto_coin IS NOT NULL
       AND t.status = 'pending'
       AND t.provider_ref IS NOT NULL
     ORDER BY t.created_at ASC`
  );
  return rows.map(rowToTransaction);
}

async function getTransactionByIdempotencyKey(key) {
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.idempotency_key = $1`,
    [key]
  );
  return rowToTransaction(rows[0]);
}

/**
 * Returns every OTHER row sharing a split tip's split_group_id — i.e. this
 * transaction's co-stream sibling(s). Called exactly once, from
 * routes/webhooks.js creditCreatorIfNeeded(), the moment the real charge's
 * row is confirmed 'success' — the sibling row(s) then get their
 * status/providerRef mirrored and are credited the same way any ordinary
 * tip is.
 *
 * @param {string} splitGroupId
 * @param {string} excludeTransactionId - the row that just got confirmed;
 *   never returned as its own sibling
 * @returns {Promise<object[]>}
 */
async function getSplitSiblings(splitGroupId, excludeTransactionId) {
  if (!splitGroupId) return [];
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.split_group_id = $1 AND t.transaction_id != $2`,
    [splitGroupId, excludeTransactionId]
  );
  return rows.map(rowToTransaction);
}

// ── Co-streams (split-tip pairings) ─────────────────────────────────────────
// See schema_costream_split_tip_migration.sql for the table shape and
// routes/costream.js for the invite/accept/revoke flow this backs.

function rowToCoStream(row) {
  if (!row) return null;
  return {
    slug:              row.slug,
    creatorA:          row.creator_a_username,
    creatorB:          row.creator_b_username,
    status:            row.status,
    createdAt:         row.created_at,
    acceptedAt:        row.accepted_at,
    revokedAt:         row.revoked_at,
    updatedAt:         row.updated_at,
  };
}

/**
 * Creates a pending co-stream invite from `creatorAUsername` to
 * `creatorBUsername`. Relies on the partial unique index
 * (idx_costreams_unique_active_pair) to atomically reject a duplicate
 * pending/active pairing between the same two creators — no separate
 * SELECT-then-INSERT check needed.
 *
 * @throws an error tagged `isDuplicateCoStream: true` if a pending or
 *   active pairing between these two creators already exists.
 */
async function createCoStream(creatorAUsername, creatorBUsername, slug) {
  const [aRow, bRow] = await Promise.all([
    pool.query('SELECT id FROM creators WHERE username = $1', [creatorAUsername]),
    pool.query('SELECT id FROM creators WHERE username = $1', [creatorBUsername]),
  ]);
  if (!aRow.rows[0]) throw new Error(`Creator @${creatorAUsername} not found.`);
  if (!bRow.rows[0]) throw new Error(`Creator @${creatorBUsername} not found.`);

  try {
    const { rows } = await pool.query(
      `INSERT INTO co_streams (slug, creator_a_id, creator_b_id)
       VALUES ($1, $2, $3)
       RETURNING *, $4::text AS creator_a_username, $5::text AS creator_b_username`,
      [slug, aRow.rows[0].id, bRow.rows[0].id, creatorAUsername, creatorBUsername]
    );
    return rowToCoStream(rows[0]);
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'idx_costreams_unique_active_pair') {
      const dup = new Error(`@${creatorAUsername} and @${creatorBUsername} already have a pending or active co-stream.`);
      dup.isDuplicateCoStream = true;
      throw dup;
    }
    throw err;
  }
}

async function getCoStreamBySlug(slug) {
  const { rows } = await pool.query(
    `SELECT cs.*, ca.username AS creator_a_username, cb.username AS creator_b_username
     FROM co_streams cs
     JOIN creators ca ON ca.id = cs.creator_a_id
     JOIN creators cb ON cb.id = cs.creator_b_id
     WHERE cs.slug = $1`,
    [slug]
  );
  return rowToCoStream(rows[0]);
}

/**
 * Flips a pending co-stream to active. Only the invited partner (creator B)
 * may accept — enforced here by matching on creator_b's username, not just
 * status, so a stray call with the wrong username is a no-op (returns null)
 * rather than something the caller has to separately authorize.
 *
 * @returns {Promise<object|null>} the now-active co-stream, or null if there
 *   was no matching pending invite for this username
 */
async function acceptCoStream(slug, creatorBUsername) {
  const { rows } = await pool.query(
    `UPDATE co_streams SET status = 'active', accepted_at = now(), updated_at = now()
     WHERE slug = $1 AND status = 'pending'
       AND creator_b_id = (SELECT id FROM creators WHERE username = $2)
     RETURNING *, (SELECT username FROM creators WHERE id = co_streams.creator_a_id) AS creator_a_username,
                  $2::text AS creator_b_username`,
    [slug, creatorBUsername]
  );
  return rowToCoStream(rows[0]);
}

/**
 * Revokes a pending or active co-stream. Either party (A or B) may revoke —
 * enforced by matching on either creator's username.
 *
 * @returns {Promise<object|null>} the revoked co-stream, or null if there
 *   was no matching pending/active pairing for this username
 */
async function revokeCoStream(slug, requestingUsername) {
  const { rows } = await pool.query(
    `UPDATE co_streams SET status = 'revoked', revoked_at = now(), updated_at = now()
     WHERE slug = $1 AND status IN ('pending', 'active')
       AND (creator_a_id = (SELECT id FROM creators WHERE username = $2)
         OR creator_b_id = (SELECT id FROM creators WHERE username = $2))
     RETURNING *, (SELECT username FROM creators WHERE id = co_streams.creator_a_id) AS creator_a_username,
                  (SELECT username FROM creators WHERE id = co_streams.creator_b_id) AS creator_b_username`,
    [slug, requestingUsername]
  );
  return rowToCoStream(rows[0]);
}

/** Every co-stream (any status) where this creator is either party, most recent first. */
async function listCoStreamsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT cs.*, ca.username AS creator_a_username, cb.username AS creator_b_username
     FROM co_streams cs
     JOIN creators ca ON ca.id = cs.creator_a_id
     JOIN creators cb ON cb.id = cs.creator_b_id
     WHERE ca.username = $1 OR cb.username = $1
     ORDER BY cs.created_at DESC`,
    [username]
  );
  return rows.map(rowToCoStream);
}

// ── Payout retry queue ───────────────────────────────────────────────────────
// See schema_payout_retry_migration.sql for why this exists.

function rowToPayoutRetry(row) {
  if (!row) return null;
  return {
    id:             row.id,
    transactionId:  row.transaction_id,
    rail:           row.rail,
    payload:        row.payload,
    attemptCount:   row.attempt_count,
    maxAttempts:    row.max_attempts,
    nextAttemptAt:  row.next_attempt_at,
    lastError:      row.last_error,
    status:         row.status,
    createdAt:      row.created_at,
    updatedAt:      row.updated_at,
  };
}

/**
 * Enqueues a transient disbursement failure for automatic retry. Also flips
 * the transaction to 'retrying' so the creator-facing balance/status views
 * reflect that this is still in flight, not dead.
 *
 * @param {object} params
 * @param {string} params.transactionId
 * @param {string} params.rail          — 'fiat' | 'crypto'
 * @param {object} params.payload       — everything needed to replay the
 *                                         disbursement call (see callers in
 *                                         routes/payouts.js)
 * @param {string} params.error         — message from the failed attempt
 * @param {Date}   params.nextAttemptAt — when the scheduler should try again
 */
async function enqueuePayoutRetry({ transactionId, rail, payload, error, nextAttemptAt }) {
  await pool.query(
    `UPDATE transactions SET status = 'retrying' WHERE transaction_id = $1`,
    [transactionId]
  );
  const { rows } = await pool.query(
    `INSERT INTO payout_retry_queue
       (transaction_id, rail, payload, attempt_count, last_error, next_attempt_at)
     VALUES ($1, $2, $3, 1, $4, $5)
     RETURNING *`,
    [transactionId, rail, JSON.stringify(payload), error, nextAttemptAt]
  );
  return rowToPayoutRetry(rows[0]);
}

/**
 * Atomically claims every retry row that's due and still pending, oldest
 * first — this is what services/payoutRetryQueue.js polls on its schedule.
 *
 * Uses `FOR UPDATE SKIP LOCKED` inside the UPDATE's subquery: if a second
 * server instance's scheduler runs this same query at the same moment,
 * Postgres guarantees each row can only be claimed (flipped to
 * 'processing') by one of them — the other instance's query simply skips
 * rows already locked by the first, rather than blocking or double-
 * claiming. This is what makes it safe to run more than one BayaCash
 * process at once; a plain SELECT-then-UPDATE here would let two instances
 * both grab the same row and send the same payout twice.
 *
 * Callers MUST resolve every returned row (via bumpPayoutRetry or
 * resolvePayoutRetry) — a row left 'processing' forever would never be
 * picked up again.
 */
async function claimDuePayoutRetries(limit = 50) {
  const { rows } = await pool.query(
    `UPDATE payout_retry_queue
     SET status = 'processing', updated_at = now()
     WHERE id IN (
       SELECT id FROM payout_retry_queue
       WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY next_attempt_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [limit]
  );
  return rows.map(rowToPayoutRetry);
}

/**
 * Requeues any row that's been stuck in 'processing' for longer than any
 * real attempt should take — the only way that happens is a process dying
 * mid-attempt (crash, OOM, forced deploy) between claiming a row and
 * resolving it. Without this, such a row is claimed once and then
 * silently ignored forever, and the underlying withdrawal never resolves
 * either way (not retried, not reversed). Returns the number of rows
 * reclaimed.
 */
async function reclaimStuckPayoutRetries(stuckMinutes = 15) {
  const { rows } = await pool.query(
    `UPDATE payout_retry_queue
     SET status = 'pending', updated_at = now()
     WHERE status = 'processing' AND updated_at < now() - ($1 || ' minutes')::interval
     RETURNING id`,
    [stuckMinutes]
  );
  return rows.length;
}

/**
 * Bumps a retry row's attempt count and schedules the next attempt further
 * out (exponential backoff computed by the caller) after another transient
 * failure — flips the row back to 'pending' so a future scheduler pass
 * (on this instance or another) can claim it again.
 */
async function bumpPayoutRetry(id, { nextAttemptAt, error }) {
  const { rows } = await pool.query(
    `UPDATE payout_retry_queue
     SET status = 'pending',
         attempt_count = attempt_count + 1,
         next_attempt_at = $2,
         last_error = $3,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [id, nextAttemptAt, error]
  );
  return rowToPayoutRetry(rows[0]);
}

/**
 * Marks a retry row resolved — either the disbursement finally succeeded,
 * or it was classified permanent / exhausted its attempts and the caller
 * has already reversed the creator's balance. Either way, the scheduler
 * should never pick this row up again.
 */
async function resolvePayoutRetry(id, status, error = null) {
  const { rows } = await pool.query(
    `UPDATE payout_retry_queue
     SET status = $2, last_error = COALESCE($3, last_error), updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [id, status, error]
  );
  return rowToPayoutRetry(rows[0]);
}

async function getActivePayoutRetryForTransaction(transactionId) {
  const { rows } = await pool.query(
    `SELECT * FROM payout_retry_queue WHERE transaction_id = $1 AND status IN ('pending', 'processing')`,
    [transactionId]
  );
  return rowToPayoutRetry(rows[0]);
}

/**
 * Admin visibility — every retry row that's still actively being retried
 * (waiting for its next attempt, or mid-attempt right now), most-overdue
 * first, so ops can see what's stuck and why.
 */
async function listPendingPayoutRetries() {
  const { rows } = await pool.query(
    `SELECT r.*, t.creator_id, c.username AS creator_username
     FROM payout_retry_queue r
     JOIN transactions t ON t.transaction_id = r.transaction_id
     JOIN creators c ON c.id = t.creator_id
     WHERE r.status IN ('pending', 'processing')
     ORDER BY r.next_attempt_at ASC`
  );
  return rows.map(row => ({ ...rowToPayoutRetry(row), creatorUsername: row.creator_username }));
}

async function listTransactionsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE c.username = $1
     ORDER BY t.created_at DESC`,
    [username]
  );
  return rows.map(rowToTransaction);
}

/**
 * Same as listTransactionsForCreator() but scoped to a time window and
 * (by default) tip transactions only — used by services/creatorAnalytics.js
 * for the creator-facing analytics dashboard.
 *
 * Deliberately NOT built on listTransactionsForCreator() + a JS-side date
 * filter: that would still pull a creator's ENTIRE lifetime transaction
 * history into Node on every dashboard load, which is fine for a new
 * creator and gets slower every month for an established one. This filters
 * in Postgres instead — idx_transactions_creator_type (creator_id, type,
 * created_at) already covers exactly this query shape, so it stays cheap
 * regardless of how long the creator's been on the platform.
 *
 * @param {string} username
 * @param {number} sinceMs - window size in milliseconds (e.g. 30 days)
 * @param {{type?: 'tip'|'withdrawal'}} [opts] - defaults to 'tip' (the
 *   dashboard's unit of analysis); pass type: null for both
 * @returns {Promise<Array>}
 */
async function listTransactionsForCreatorSince(username, sinceMs, { type = 'tip' } = {}) {
  const params = [username, sinceMs];
  let typeClause = '';
  if (type) {
    params.push(type);
    typeClause = ` AND t.type = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE c.username = $1
       AND t.created_at >= now() - ($2 || ' milliseconds')::interval
       ${typeClause}
     ORDER BY t.created_at DESC`,
    params
  );
  return rows.map(rowToTransaction);
}

async function getAllTransactions() {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     ORDER BY t.created_at DESC`
  );
  return rows.map(rowToTransaction);
}

/**
 * Returns only matured, not-yet-released card/local holds — used by the
 * holdRelease scheduler, which runs every 15 minutes for the life of the
 * process. Deliberately NOT built on getAllTransactions(): that pulls
 * every row in the whole table into Node on every sweep, which is fine
 * with a handful of test rows but gets slower and heavier every 15
 * minutes as real transaction volume accumulates over weeks — exactly
 * the kind of thing that looks fine in testing and then degrades or
 * OOMs in production once the table is large. This does the filtering
 * in Postgres instead, backed by idx_transactions_hold_release (see
 * schema.sql), so the query stays cheap regardless of how big the
 * transactions table gets.
 *
 * @param {string|null} usernameFilter - if given, scope to one creator
 * @returns {Promise<Array>}
 */
async function getMaturedHoldTransactions(usernameFilter = null) {
  const params = [];
  let where = `t.type = 'tip' AND t.held = true AND t.hold_released = false AND t.hold_release_at IS NOT NULL AND t.hold_release_at <= now()`;
  if (usernameFilter) {
    params.push(usernameFilter);
    where += ` AND c.username = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE ${where}
     ORDER BY t.hold_release_at ASC`,
    params
  );
  return rows.map(rowToTransaction);
}

/**
 * Pending withdrawals whose 48h processing SLA (see routes/payouts.js,
 * where slaDeadline is computed at creation time as requestedAt + 48h) is
 * either already breached or will breach within `withinHours`. Computed in
 * Postgres rather than the admin route's original approach of pulling
 * every transaction row into Node and filtering there — same reasoning as
 * getMaturedHoldTransactions() above: fine on a handful of test rows, but
 * it re-scans and re-filters the whole table on every check as real
 * withdrawal volume grows, and this query needs to run on a timer (see
 * services/withdrawalSlaMonitor.js), not just on an admin's occasional
 * page load.
 *
 * hoursRemaining is negative for withdrawals that have already breached
 * their SLA — same convention the admin route already uses, so ordering
 * by it ASC naturally surfaces the worst breaches first.
 *
 * @param {{withinHours: number, slaHours: number}} opts
 * @returns {Promise<Array<{transactionId, creator, amount, currency, requestedAt, slaDeadline, hoursRemaining}>>}
 */
async function getAtRiskWithdrawals({ withinHours = 6, slaHours = 48 } = {}) {
  const { rows } = await pool.query(
    `SELECT
       t.transaction_id,
       c.username AS creator_username,
       t.withdraw_amount,
       t.currency,
       t.created_at,
       (t.created_at + ($2::numeric * interval '1 hour')) AS sla_deadline,
       EXTRACT(EPOCH FROM ((t.created_at + ($2::numeric * interval '1 hour')) - now())) / 3600 AS hours_remaining
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.type = 'withdrawal' AND t.status = 'pending'
       AND (t.created_at + ($2::numeric * interval '1 hour')) <= now() + ($1::numeric * interval '1 hour')
     ORDER BY hours_remaining ASC`,
    [withinHours, slaHours]
  );
  return rows.map(row => ({
    transactionId:  row.transaction_id,
    creator:        row.creator_username,
    amount:         row.withdraw_amount !== null ? row.withdraw_amount.toString() : null,
    currency:       row.currency,
    requestedAt:    row.created_at,
    slaDeadline:    row.sla_deadline,
    hoursRemaining: Math.round(parseFloat(row.hours_remaining) * 10) / 10,
  }));
}

// ── Widget token ──────────────────────────────────────────────────────────────

/**
 * Generates a random, URL-safe widget token. Kept as a plain function
 * (not a DB call) since it's pure randomness, used by routes/auth.js
 * when first provisioning a creator's overlay token.
 */
function generateWidgetToken() {
  return crypto.randomBytes(24).toString('base64url');
}


/**
 * Updates a withdrawal transaction record (type='withdrawal') by its ID.
 * Called from the PawaPay payout webhook to set status and reference.
 *
 * @param {string} withdrawalId   - BayaCash withdrawal ID (wd_xxx)
 * @param {{ status: string, reference: string }} fields
 */
async function updateWithdrawal(withdrawalId, fields) {
  const sets = [];
  const vals = [];
  let idx = 1;

  if (fields.status !== undefined) {
    sets.push(`status = $${idx++}`);
    vals.push(fields.status);
  }
  if (fields.reference !== undefined) {
    sets.push(`provider_ref = $${idx++}`);
    vals.push(fields.reference);
  }

  if (sets.length === 0) return;

  vals.push(withdrawalId);
  await pool.query(
    `UPDATE transactions SET ${sets.join(', ')} WHERE transaction_id = $${idx} AND type = 'withdrawal'`,
    vals
  );
}


// ══════════════════════════════════════════════════════════════════════════════
// CRYPTO — Per-creator balance, per-creator addresses, platform treasury
// ══════════════════════════════════════════════════════════════════════════════
//
// Three isolated buckets — none share rows:
//   creators.crypto_balances[coin]   — creator 88% share
//   platform_crypto_treasury[coin]   — BayaCash 12% share
//   creators.crypto_addresses[coin]  — creator withdrawal wallets
//
// All amounts are TEXT with 8dp. Arithmetic is done in Node via Decimal.js.
// The DB never does crypto arithmetic — it only stores and retrieves strings.

/**
 * Atomically credits a creator's crypto balance AND the platform treasury
 * for the same coin, inside a single DB transaction (BEGIN / COMMIT).
 *
 * This is the ONLY function that writes to both tables. It is called once
 * per confirmed NOWPayments tip (from the webhook handler). The two amounts
 * are computed by nowpayments.splitCrypto() before this call.
 *
 * Uses PostgreSQL JSONB merge operator (||) with a sub-expression that
 * adds the new amount to the existing balance for that coin key, so
 * concurrent tips to the same creator for the same coin always accumulate
 * correctly even under load.
 *
 * @param {string} username       — creator username
 * @param {string} coin           — coin slug e.g. 'btc'
 * @param {string} creatorAmount  — 88% share (8dp TEXT)
 * @param {string} platformFee    — 12% share (8dp TEXT)
 */
/**
 * Atomically claims a transaction for crypto crediting AND performs the
 * balance split + transaction update in one DB transaction, locked on the
 * transaction row via SELECT ... FOR UPDATE.
 *
 * This replaces the old NOWPayments webhook pattern of: plain SELECT to
 * check `tx.credited` in JS, then (outside any lock) call creditCryptoSplit,
 * then separately mark the transaction credited=true. That was the same
 * TOCTOU race as every other provider handler — two concurrent deliveries
 * of the same 'finished' event could both read credited=false and both
 * split the balance.
 *
 * Locking the transaction row for the duration means a concurrent caller
 * blocks until the first one commits (at which point credited is true and
 * it returns null), rather than racing past the check. Crash-safety is
 * preserved: if this throws partway through, the whole DB transaction
 * rolls back — including the crypto balance writes — so the row is left
 * exactly as before and a retried webhook will try the whole thing again,
 * rather than the risky old shape of "money credited but flag not yet set".
 *
 * @returns {object|null} the updated transaction row if this call won the
 *   claim and credited the balance; null if already credited by another call.
 */
async function creditCryptoSplitAndMarkTx(transactionId, { username, coin, creatorAmount, platformFee, providerRef, cryptoFields }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: txRows } = await client.query(
      'SELECT credited FROM transactions WHERE transaction_id = $1 FOR UPDATE',
      [transactionId]
    );
    if (!txRows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    if (txRows[0].credited) {
      await client.query('ROLLBACK');
      return null; // already credited by another (or a prior) call
    }

    // 1. Credit creator crypto balance
    await client.query(
      `UPDATE creators
       SET crypto_balances = crypto_balances || jsonb_build_object(
         $1::text,
         (COALESCE((crypto_balances->>$1)::numeric, 0) + $2::numeric)::text
       ),
       updated_at = now()
       WHERE username = $3`,
      [coin, creatorAmount, username]
    );

    // 2. Credit platform treasury
    await client.query(
      `INSERT INTO platform_crypto_treasury (coin, balance, total_earned, updated_at)
       VALUES ($1, $2, $2, now())
       ON CONFLICT (coin) DO UPDATE SET
         balance      = (platform_crypto_treasury.balance::numeric      + $2::numeric)::text,
         total_earned = (platform_crypto_treasury.total_earned::numeric + $2::numeric)::text,
         updated_at   = now()`,
      [coin, platformFee]
    );

    // 3. Mark the transaction credited + success, in the same DB transaction
    const { rows: updatedRows } = await client.query(
      `UPDATE transactions SET
         status = 'success',
         credited = true,
         provider_ref = $2,
         crypto_coin = $3,
         crypto_amount = $4,
         crypto_platform_fee = $5,
         crypto_creator_amount = $6,
         crypto_nowpayments_id = $7,
         updated_at = now()
       WHERE transaction_id = $1
       RETURNING *, (SELECT username FROM creators WHERE id = transactions.creator_id) AS creator_username`,
      [
        transactionId,
        providerRef,
        cryptoFields.coin,
        cryptoFields.amount,
        cryptoFields.platformFee,
        cryptoFields.creatorAmount,
        cryptoFields.nowpaymentsId,
      ]
    );

    await client.query('COMMIT');
    return rowToTransaction(updatedRows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Debits a creator's crypto balance for a specific coin (withdrawal).
 * Uses SELECT...FOR UPDATE to prevent concurrent withdrawals racing each other.
 * Throws if balance would go negative.
 *
 * @param {string} username  — creator username
 * @param {string} coin      — coin slug
 * @param {string} amount    — amount to debit (8dp TEXT)
 * @returns {string}  new balance after debit
 */
async function debitCreatorCrypto(username, coin, amount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the row so a concurrent withdrawal can't read the same balance
    const { rows } = await client.query(
      'SELECT crypto_balances FROM creators WHERE username = $1 FOR UPDATE',
      [username]
    );
    if (!rows[0]) throw new Error(`Creator @${username} not found.`);

    const current = rows[0].crypto_balances || {};
    const Decimal = require('decimal.js');
    const existing = new Decimal(current[coin] || '0');
    const debit    = new Decimal(amount);

    if (debit.gt(existing)) {
      throw new Error(
        `Insufficient ${coin.toUpperCase()} balance. ` +
        `Available: ${existing.toFixed(8)}, requested: ${debit.toFixed(8)}.`
      );
    }

    const newBalance = existing.minus(debit).toFixed(8);

    await client.query(
      `UPDATE creators
       SET crypto_balances = crypto_balances || jsonb_build_object($1::text, $2::text),
           updated_at = now()
       WHERE username = $3`,
      [coin, newBalance, username]
    );

    await client.query('COMMIT');
    return newBalance;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reverses a crypto debit (if payout fails after debit). Adds amount back.
 * @param {string} username
 * @param {string} coin
 * @param {string} amount
 */
async function refundCreatorCrypto(username, coin, amount) {
  await pool.query(
    `UPDATE creators
     SET crypto_balances = crypto_balances || jsonb_build_object(
       $1::text,
       (COALESCE((crypto_balances->>$1)::numeric, 0) + $2::numeric)::text
     ),
     updated_at = now()
     WHERE username = $3`,
    [coin, amount, username]
  );
}

// ── Crypto conversions (real coin-to-coin swaps, tracked idempotently) ───────
//
// See schema_crypto_convert_migration.sql for why this is a dedicated table
// rather than a `transactions` row: a conversion executes a real trade at
// NOWPayments that may not resolve instantly, so we track it as its own
// pending → success/failed row, and only ever apply the ledger credit once
// (guarded by `ledger_applied`), no matter how many times its status is checked.

/**
 * Creates a pending conversion record right after the real conversion has
 * been submitted to NOWPayments (POST /v1/conversion) — before we know
 * whether it has finished yet.
 */
async function createPendingConversion({ conversionId, username, providerId, fromCoin, toCoin, fromAmount, grossEstimate, feeAmount }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot create conversion — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO crypto_conversions
       (conversion_id, creator_id, provider_id, from_coin, to_coin, from_amount, gross_estimate, fee_amount, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending')
     RETURNING *`,
    [conversionId, creatorRow.rows[0].id, providerId || null, fromCoin, toCoin, fromAmount, grossEstimate || null, feeAmount || null]
  );
  return rows[0];
}

async function getConversion(conversionId) {
  const { rows } = await pool.query(
    `SELECT cc.*, c.username AS creator_username
     FROM crypto_conversions cc
     JOIN creators c ON c.id = cc.creator_id
     WHERE cc.conversion_id = $1`,
    [conversionId]
  );
  return rows[0] || null;
}

/**
 * Marks a conversion's raw status (pending/failed) without touching the
 * ledger. Used while polling NOWPayments before it has finished, and for
 * a definitive REJECTED result.
 */
async function updateConversionStatus(conversionId, status, providerId = null) {
  await pool.query(
    `UPDATE crypto_conversions
     SET status = $2, provider_id = COALESCE($3, provider_id), updated_at = now()
     WHERE conversion_id = $1`,
    [conversionId, status, providerId]
  );
}

/**
 * Finalizes a conversion that NOWPayments has confirmed FINISHED: applies
 * the actual ledger credit exactly once. Uses `ledger_applied` as the guard —
 * if a second status check calls this again for the same conversion_id, the
 * UPDATE's WHERE clause matches zero rows and the ledger is left untouched.
 *
 * IMPORTANT: this only CREDITS to_coin. from_coin is debited up front, by
 * debitCreatorCrypto() in routes/payouts.js, BEFORE the real trade is ever
 * submitted to NOWPayments — not here. This function used to also debit
 * from_coin at finalize time, which meant the balance check that gated the
 * real trade (in routes/payouts.js, before executeConversion()) was just a
 * plain unlocked read: two concurrent conversion requests for the same coin
 * could both pass it, both execute REAL trades at NOWPayments, and then only
 * one could ever win this function's from_coin debit — permanently
 * stranding the other's already-executed trade with no automatic recovery.
 * Reserving (debiting) from_coin under a row lock at request time, before
 * any money moves externally, closes that gap: a second concurrent request
 * now fails the reservation and never reaches NOWPayments at all. See
 * failConversionAndRefund() for the matching refund path if the reserved
 * trade doesn't finish successfully.
 *
 * @returns {{ applied: boolean, fromBalance?: string, toBalance?: string }}
 */
async function finalizeConversion(conversionId, actualToAmount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the conversion row and re-check the guard inside the transaction —
    // this is what makes two concurrent status checks for the same
    // conversion physically unable to both apply the ledger credit.
    const { rows } = await client.query(
      'SELECT * FROM crypto_conversions WHERE conversion_id = $1 FOR UPDATE',
      [conversionId]
    );
    const conv = rows[0];
    if (!conv) throw new Error(`Conversion ${conversionId} not found.`);
    if (conv.ledger_applied) {
      await client.query('COMMIT');
      return { applied: false }; // already applied by a previous check — no-op
    }

    // Lock the creator row too, not just the conversion row. The
    // ledger_applied guard above only stops this SAME conversion from being
    // applied twice — it does nothing to stop a second, DIFFERENT conversion
    // or withdrawal for the same creator (e.g. the inline poll in
    // POST /crypto-convert racing GET /crypto-convert/:id/status) from
    // reading crypto_balances at the same moment and clobbering this write.
    // FOR UPDATE here makes Postgres serialize the two, same as every other
    // balance mutation in this file.
    const creatorRow = await client.query(
      'SELECT username, crypto_balances FROM creators WHERE id = $1 FOR UPDATE',
      [conv.creator_id]
    );
    const username = creatorRow.rows[0]?.username;
    if (!username) throw new Error(`Creator for conversion ${conversionId} not found.`);

    const balances = creatorRow.rows[0].crypto_balances || {};

    const existingTo = new Decimal(balances[conv.to_coin] || '0');
    const credit = new Decimal(actualToAmount);
    const newToBalance = existingTo.plus(credit).toFixed(8);

    await client.query(
      `UPDATE creators
       SET crypto_balances = crypto_balances || jsonb_build_object($1::text, $2::text),
           updated_at = now()
       WHERE id = $3`,
      [conv.to_coin, newToBalance, conv.creator_id]
    );

    await client.query(
      `UPDATE crypto_conversions
       SET status = 'success', to_amount = $2, ledger_applied = true, updated_at = now()
       WHERE conversion_id = $1 AND ledger_applied = false`,
      [conversionId, credit.toFixed(8)]
    );

    await client.query('COMMIT');
    // from_coin's balance wasn't touched by this function (it was already
    // reserved/debited up front) — report its current value for the caller's
    // display purposes.
    const fromBalance = new Decimal(balances[conv.from_coin] || '0').toFixed(8);
    return { applied: true, fromBalance, toBalance: newToBalance };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Marks a conversion as definitively failed (NOWPayments rejected it, or a
 * status poll reported 'failed') and refunds the from_coin amount that was
 * reserved (debited) up front when the conversion was submitted. Guarded by
 * the same `ledger_applied` flag as finalizeConversion() so a conversion
 * that has already succeeded can never be "failed" out from under a creator,
 * and by an explicit status check so a conversion already marked failed
 * can't be refunded twice.
 *
 * @returns {{ refunded: boolean, fromBalance?: string }}
 */
async function failConversionAndRefund(conversionId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      'SELECT * FROM crypto_conversions WHERE conversion_id = $1 FOR UPDATE',
      [conversionId]
    );
    const conv = rows[0];
    if (!conv) throw new Error(`Conversion ${conversionId} not found.`);
    if (conv.ledger_applied || conv.status === 'failed') {
      await client.query('COMMIT');
      return { refunded: false }; // already resolved (succeeded, or already refunded)
    }

    const creatorRow = await client.query(
      'SELECT username, crypto_balances FROM creators WHERE id = $1 FOR UPDATE',
      [conv.creator_id]
    );
    const username = creatorRow.rows[0]?.username;
    let fromBalance;
    if (username) {
      const balances = creatorRow.rows[0].crypto_balances || {};
      const existing = new Decimal(balances[conv.from_coin] || '0');
      const refundAmount = new Decimal(conv.from_amount);
      fromBalance = existing.plus(refundAmount).toFixed(8);

      await client.query(
        `UPDATE creators
         SET crypto_balances = crypto_balances || jsonb_build_object($1::text, $2::text),
             updated_at = now()
         WHERE id = $3`,
        [conv.from_coin, fromBalance, conv.creator_id]
      );
    }

    await client.query(
      `UPDATE crypto_conversions SET status = 'failed', updated_at = now()
       WHERE conversion_id = $1`,
      [conversionId]
    );

    await client.query('COMMIT');
    return { refunded: true, fromBalance };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function listConversionsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT cc.* FROM crypto_conversions cc
     JOIN creators c ON c.id = cc.creator_id
     WHERE c.username = $1
     ORDER BY cc.created_at DESC`,
    [username]
  );
  return rows;
}

/**
 * Saves a creator's withdrawal wallet address for a specific coin.
 * Called from POST /api/payouts/crypto-address.
 * A creator who has no address can still receive tips — this just unlocks withdrawals.
 *
 * @param {string} username
 * @param {string} coin
 * @param {string} address  — wallet address string
 */
async function setCreatorCryptoAddress(username, coin, address) {
  await pool.query(
    `UPDATE creators
     SET crypto_addresses = crypto_addresses || jsonb_build_object($1::text, $2::text),
         updated_at = now()
     WHERE username = $3`,
    [coin, address, username]
  );
}

/**
 * Removes a creator's withdrawal address for a specific coin (opt-out).
 * @param {string} username
 * @param {string} coin
 */
async function removeCreatorCryptoAddress(username, coin) {
  await pool.query(
    `UPDATE creators
     SET crypto_addresses = crypto_addresses - $1,
         updated_at = now()
     WHERE username = $2`,
    [coin, username]
  );
}

/**
 * Returns a creator's crypto balance for a specific coin. '0.00000000' if none.
 * @param {string} username
 * @param {string} coin
 * @returns {string}
 */
async function getCreatorCryptoBalance(username, coin) {
  const { rows } = await pool.query(
    'SELECT crypto_balances->>$1 AS bal FROM creators WHERE username = $2',
    [coin, username]
  );
  return rows[0]?.bal || '0.00000000';
}

// ── Platform treasury reads (admin only) ──────────────────────────────────────

/**
 * Returns the full platform crypto treasury — all coins, current balance,
 * and cumulative total earned. Called by /api/admin/crypto/treasury.
 *
 * @returns {Array<{ coin, balance, total_earned, updated_at }>}
 */
async function getPlatformTreasury() {
  const { rows } = await pool.query(
    `SELECT coin, balance, total_earned, updated_at
     FROM platform_crypto_treasury
     ORDER BY coin`
  );
  return rows;
}

/**
 * Debits the platform treasury after an admin withdrawal.
 * Called from /api/admin/crypto/withdraw after successful NOWPayments payout.
 *
 * @param {string} coin
 * @param {string} amount
 * @returns {string}  new balance
 */
async function debitPlatformTreasury(coin, amount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      'SELECT balance FROM platform_crypto_treasury WHERE coin = $1 FOR UPDATE',
      [coin]
    );
    if (!rows[0]) throw new Error(`No treasury balance found for coin: ${coin}`);

    const Decimal = require('decimal.js');
    const existing = new Decimal(rows[0].balance);
    const debit    = new Decimal(amount);

    if (debit.gt(existing)) {
      throw new Error(
        `Insufficient platform treasury ${coin.toUpperCase()} balance. ` +
        `Available: ${existing.toFixed(8)}, requested: ${debit.toFixed(8)}.`
      );
    }

    const newBalance = existing.minus(debit).toFixed(8);

    await client.query(
      `UPDATE platform_crypto_treasury
       SET balance = $1, updated_at = now()
       WHERE coin = $2`,
      [newBalance, coin]
    );

    await client.query('COMMIT');
    return newBalance;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Find a transaction by its NOWPayments payment_id.
 * Used by webhook handler to match IPN callbacks reliably.
 */

/**
 * Restores funds to the platform treasury after a failed admin withdrawal.
 * Called from routes/admin.js when the NOWPayments payout call fails AFTER
 * the treasury balance was already debited.
 *
 * @param {string} coin
 * @param {string} amount  — amount to ADD BACK (positive 8dp string)
 */
async function refundPlatformTreasury(coin, amount) {
  await pool.query(
    `UPDATE platform_crypto_treasury
     SET balance    = (balance::numeric + $1::numeric)::text,
         updated_at = now()
     WHERE coin = $2`,
    [amount, coin]
  );
}

async function getTransactionByNowpaymentsId(nowpaymentsId) {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.crypto_nowpayments_id = $1`,
    [nowpaymentsId]
  );
  return rowToTransaction(rows[0]);
}

// ══════════════════════════════════════════════════════════════════════════════
// TIP GOALS — one active fundraising-style goal per creator
// ══════════════════════════════════════════════════════════════════════════════
// See schema_tip_goals_migration.sql for the table shape and why "one active
// goal per creator" is enforced by a partial unique index, not just app code.

function rowToGoal(row) {
  if (!row) return null;
  return {
    goalId:         row.goal_id,
    label:          row.label,
    targetAmount:   row.target_amount   !== null ? row.target_amount.toString()   : '0.00',
    currentAmount:  row.current_amount  !== null ? row.current_amount.toString()  : '0.00',
    currency:       row.currency,
    status:         row.status,
    createdAt:      row.created_at,
    completedAt:    row.completed_at,
    updatedAt:      row.updated_at,
  };
}

/**
 * Creates a new active goal for a creator. Relies on the partial unique
 * index (idx_one_active_goal_per_creator) to atomically reject a second
 * active goal — no separate SELECT-then-INSERT check needed, so this can't
 * race with itself the way a check-then-write would.
 *
 * @throws an error tagged `isDuplicateActiveGoal: true` if the creator
 *   already has an active goal — caller should surface a friendly 409
 *   telling them to reset their current goal first.
 */
async function createGoal(username, { goalId, label, targetAmount, currency }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot create goal — creator @${username} not found.`);

  try {
    const { rows } = await pool.query(
      `INSERT INTO tip_goals (goal_id, creator_id, label, target_amount, currency)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [goalId, creatorRow.rows[0].id, label, targetAmount, currency]
    );
    return rowToGoal(rows[0]);
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'idx_one_active_goal_per_creator') {
      const dup = new Error(`@${username} already has an active goal.`);
      dup.isDuplicateActiveGoal = true;
      throw dup;
    }
    throw err;
  }
}

/**
 * Returns a creator's current active goal, or null if they don't have one.
 */
async function getActiveGoal(username) {
  const { rows } = await pool.query(
    `SELECT g.* FROM tip_goals g
     JOIN creators c ON c.id = g.creator_id
     WHERE c.username = $1 AND g.status = 'active'`,
    [username]
  );
  return rowToGoal(rows[0]);
}

/**
 * Adds `amount` to a creator's active goal, if they have one — called once
 * per credited fiat tip (routes/webhooks.js creditCreatorIfNeeded). Locks
 * the goal row so concurrent tips landing at the same moment accumulate
 * correctly instead of racing each other, same pattern as every other
 * balance mutation in this file. Auto-completes the goal (status set to
 * 'completed', completed_at stamped) the moment current_amount reaches
 * target_amount.
 *
 * Safe to call even when the creator has no active goal — returns null,
 * no-op. Never throws for "no active goal"; only real DB errors propagate,
 * so a webhook credit is never put at risk by a missing/completed goal.
 *
 * @returns {Promise<object|null>} the updated goal, or null if there wasn't
 *   an active one to update
 */
async function incrementGoalProgress(username, amount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT g.* FROM tip_goals g
       JOIN creators c ON c.id = g.creator_id
       WHERE c.username = $1 AND g.status = 'active'
       FOR UPDATE OF g`,
      [username]
    );
    const goal = rows[0];
    if (!goal) {
      await client.query('COMMIT');
      return null; // no active goal — nothing to do
    }

    const newAmount = new Decimal(goal.current_amount).plus(new Decimal(amount)).toFixed(2);
    const completed = new Decimal(newAmount).gte(new Decimal(goal.target_amount));

    const { rows: updatedRows } = await client.query(
      `UPDATE tip_goals SET
         current_amount = $2,
         status         = $3,
         completed_at   = $4,
         updated_at     = now()
       WHERE id = $1
       RETURNING *`,
      [
        goal.id,
        newAmount,
        completed ? 'completed' : 'active',
        completed ? new Date().toISOString() : null,
      ]
    );

    await client.query('COMMIT');
    return rowToGoal(updatedRows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cancels a creator's active goal (if any). Called from
 * POST /api/goals/reset. A cancelled goal stays in the table for history —
 * nothing is deleted — it just stops being the one active row the partial
 * unique index counts, freeing the creator to start a new one.
 *
 * @returns {Promise<object|null>} the cancelled goal, or null if there
 *   wasn't an active one
 */
async function cancelActiveGoal(username) {
  const { rows } = await pool.query(
    `UPDATE tip_goals SET status = 'cancelled', updated_at = now()
     WHERE creator_id = (SELECT id FROM creators WHERE username = $1)
       AND status = 'active'
     RETURNING *`,
    [username]
  );
  return rowToGoal(rows[0]);
}

/**
 * Full goal history for a creator, most recent first — active, completed,
 * and cancelled goals all included. Used by the (future) creator dashboard.
 */
async function listGoalsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT g.* FROM tip_goals g
     JOIN creators c ON c.id = g.creator_id
     WHERE c.username = $1
     ORDER BY g.created_at DESC`,
    [username]
  );
  return rows.map(rowToGoal);
}

// ─────────────────────────────────────────────────────────────────────────────
// TOP TIPPERS LEADERBOARD
// ─────────────────────────────────────────────────────────────────────────────
// Aggregates credited fiat tips by payer_name, scoped to a time window.
// Read-only reporting query — no ledger interaction, nothing here can affect
// a balance.
//
// SCOPE: this counts every credited 'tip' transaction, fiat AND crypto.
// Unlike tip goals (see schema_tip_goals_migration.sql, which increments
// current_amount directly off actualNetworkFee-adjusted fiat credits and
// has no equivalent hook in the crypto credit path), a tip's tip_amount
// column is always populated in the creator's own ledger currency at
// checkout time (routes/checkout.js — quoteInbound() runs regardless of
// paymentMethod), and crypto tips still go through the same 'tip' row and
// credited flag (creditCryptoSplitAndMarkTx() in routes/webhooks.js sets
// credited = true on the same transactions row, it just also fills in the
// crypto_* columns). So SUM(tip_amount) here already reflects both rails
// in one comparable currency with no extra FX conversion needed — no
// separate crypto handling required, unlike tip goals.
//
// Filters on `credited = true` rather than `status = 'success'` — credited
// is the field routes/webhooks.js's claimTransactionForCredit() sets
// atomically at the moment money actually lands in the creator's balance
// (see services/db.js's own notes on that function), so it's the more
// authoritative "this tip really counted" signal even though in practice
// the two are set together.
//
// KNOWN SIMPLIFICATION: payer_name is a free-text field a fan optionally
// types at checkout (routes/checkout.js) — there's no fan account behind
// it. Every tip with no name (or a blank one) is grouped into a single
// "Anonymous" row rather than excluded, so multiple different anonymous
// fans can appear to rank as one combined entry. Documented rather than
// solved: BayaCash has no fan identity to group by instead.
/**
 * @param {string} username
 * @param {'today'|'month'|'all'} period
 * @param {number} limit - max rows returned (default 10, hard-capped at 50)
 * @returns {Promise<{period: string, currency: string, entries: Array}|null>}
 *   null if the creator doesn't exist.
 */
async function getLeaderboard(username, period = 'all', limit = 10) {
  const creatorRow = await pool.query(
    'SELECT id, currency FROM creators WHERE username = $1 AND deleted_at IS NULL',
    [username]
  );
  if (!creatorRow.rows[0]) return null;
  const { id: creatorId, currency } = creatorRow.rows[0];

  let dateFilter = '';
  if (period === 'today') {
    dateFilter = `AND created_at >= date_trunc('day', now())`;
  } else if (period === 'month') {
    dateFilter = `AND created_at >= date_trunc('month', now())`;
  } else if (period !== 'all') {
    throw new Error(`Invalid leaderboard period: "${period}" (expected today, month, or all).`);
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);

  const { rows } = await pool.query(
    `SELECT
       COALESCE(NULLIF(TRIM(payer_name), ''), 'Anonymous') AS name,
       SUM(tip_amount) AS total,
       COUNT(*) AS tip_count
     FROM transactions
     WHERE creator_id = $1
       AND type = 'tip'
       AND credited = true
       ${dateFilter}
     GROUP BY name
     ORDER BY total DESC
     LIMIT $2`,
    [creatorId, safeLimit]
  );

  return {
    period,
    currency,
    entries: rows.map((row, i) => ({
      rank:     i + 1,
      name:     row.name,
      total:    new Decimal(row.total).toFixed(2),
      tipCount: Number(row.tip_count),
    })),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// FRAUD / VELOCITY CHECK LOG
// ─────────────────────────────────────────────────────────────────────────────
// See schema_fraud_check_migration.sql for the table shape and why this is
// its own append-only log rather than a column on `transactions` (a BLOCKED
// attempt never becomes a transaction row at all). Business logic — the
// actual thresholds and which rule fires — lives in services/fraudCheck.js;
// everything here is pure read/insert, same separation of concerns as every
// other domain in this file.

/**
 * Appends one row to the fraud attempt log. Called once per
 * POST /api/checkout/process-tip request, after services/fraudCheck.js has
 * already decided the outcome — this is the record of that decision, not
 * part of making it.
 *
 * @param {object} attempt
 * @param {string|null} attempt.ip
 * @param {string|null} attempt.payerEmail
 * @param {string|null} attempt.payerPhone
 * @param {string|null} attempt.creatorUsername — looked up to creator_id;
 *   null is fine (e.g. an unresolvable username never reaches this far in
 *   practice, but the column tolerates it)
 * @param {string|null} attempt.amount
 * @param {string|null} attempt.currency
 * @param {string|null} attempt.paymentMethod
 * @param {'allowed'|'flagged'|'blocked'} attempt.outcome
 * @param {string|null} attempt.reason
 */
async function recordFraudAttempt({ ip, payerEmail, payerPhone, creatorUsername, amount, currency, paymentMethod, outcome, reason }) {
  let creatorId = null;
  if (creatorUsername) {
    const { rows } = await pool.query('SELECT id FROM creators WHERE username = $1', [creatorUsername]);
    creatorId = rows[0]?.id || null;
  }

  await pool.query(
    `INSERT INTO fraud_tip_attempts
       (ip, payer_email, payer_phone, creator_id, amount, currency, payment_method, outcome, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      ip || null,
      payerEmail || null,
      payerPhone || null,
      creatorId,
      amount || null,
      currency || null,
      paymentMethod || null,
      outcome,
      reason || null,
    ]
  );
}

/**
 * Counts fraud_tip_attempts rows for a given IP in the last `sinceMs`
 * milliseconds. Historically the building block for hard IP velocity
 * blocks in services/fraudCheck.js — those were removed (raw attempt
 * count on an IP doesn't distinguish an attacker from a shared/NAT'd IP
 * with several real fans behind it), but the function is left in place
 * since it's harmless read-only telemetry other admin views may still
 * want later.
 *
 * @param {string} ip
 * @param {number} sinceMs — window size in milliseconds (e.g. 5*60*1000)
 * @returns {Promise<number>}
 */
async function countFraudAttemptsByIp(ip, sinceMs) {
  if (!ip) return 0;
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM fraud_tip_attempts
     WHERE ip = $1 AND created_at >= now() - ($2 || ' milliseconds')::interval`,
    [ip, sinceMs]
  );
  return rows[0].n;
}

/**
 * Counts ACTUAL provider declines (transactions.status = 'failed') for a
 * given payer email in the last `sinceMs` milliseconds — the single hard
 * block signal in services/fraudCheck.js v2 (CONTACT_DECLINE).
 *
 * Deliberately different from countFraudAttemptsByContactForCreator below:
 * that counts REQUESTS (an attempt, whether it succeeded or not); this
 * counts CONFIRMED FAILURES at the payment provider. A fan who mistypes a
 * mobile-money PIN or hits a flaky USSD prompt but succeeds on retry never
 * trips this — only a payer whose charges keep actually failing does,
 * which is real evidence of a broken or stolen instrument rather than a
 * guess based on request volume. Keyed on the payer's own email (not IP),
 * so it can't be tripped by a shared/NAT'd IP with several unrelated real
 * fans behind it.
 *
 * @param {{email: string}} contact
 * @param {number} sinceMs
 * @returns {Promise<number>}
 */
async function countFailedTransactionsByContact({ email }, sinceMs) {
  if (!email) return 0;
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM transactions
     WHERE payer_email = $1 AND status = 'failed'
       AND created_at >= now() - ($2 || ' milliseconds')::interval`,
    [email, sinceMs]
  );
  return rows[0].n;
}

/**
 * Counts DISTINCT creators an IP has attempted to tip in the last `sinceMs`
 * milliseconds — the card-testing signature (one IP, many different
 * creators, in a short window) that a flat per-IP count alone can't catch:
 * a genuine superfan spamming ONE creator's stream looks identical to a
 * flat counter as a script fanning out across twenty accounts, but this
 * query tells them apart.
 *
 * @param {string} ip
 * @param {number} sinceMs
 * @returns {Promise<number>}
 */
async function countDistinctCreatorsByIp(ip, sinceMs) {
  if (!ip) return 0;
  const { rows } = await pool.query(
    `SELECT COUNT(DISTINCT creator_id)::int AS n FROM fraud_tip_attempts
     WHERE ip = $1 AND creator_id IS NOT NULL
       AND created_at >= now() - ($2 || ' milliseconds')::interval`,
    [ip, sinceMs]
  );
  return rows[0].n;
}

/**
 * Counts attempts by a payer contact (email OR phone — whichever was given;
 * a request with both matches either) against ONE specific creator in the
 * last `sinceMs` milliseconds. Used to catch one fan (or one stolen
 * card/contact detail reused across attempts) hammering a single creator
 * repeatedly in a short window.
 *
 * @param {{email: string|null, phone: string|null}} contact
 * @param {string} creatorUsername
 * @param {number} sinceMs
 * @returns {Promise<number>}
 */
async function countFraudAttemptsByContactForCreator({ email, phone }, creatorUsername, sinceMs) {
  if (!email && !phone) return 0;
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM fraud_tip_attempts a
     JOIN creators c ON c.id = a.creator_id
     WHERE c.username = $1
       AND ((a.payer_email = $2 AND $2 IS NOT NULL) OR (a.payer_phone = $3 AND $3 IS NOT NULL))
       AND a.created_at >= now() - ($4 || ' milliseconds')::interval`,
    [creatorUsername, email || null, phone || null, sinceMs]
  );
  return rows[0].n;
}

/**
 * Counts DISTINCT creators a payer contact has attempted to tip in the last
 * `sinceMs` milliseconds — the same fan-out signature as
 * countDistinctCreatorsByIp(), keyed on contact instead of IP (catches the
 * case where an attacker rotates IPs but reuses the same stolen email/phone
 * across attempts).
 *
 * @param {{email: string|null, phone: string|null}} contact
 * @param {number} sinceMs
 * @returns {Promise<number>}
 */
async function countDistinctCreatorsByContact({ email, phone }, sinceMs) {
  if (!email && !phone) return 0;
  const { rows } = await pool.query(
    `SELECT COUNT(DISTINCT creator_id)::int AS n FROM fraud_tip_attempts
     WHERE creator_id IS NOT NULL
       AND ((payer_email = $1 AND $1 IS NOT NULL) OR (payer_phone = $2 AND $2 IS NOT NULL))
       AND created_at >= now() - ($3 || ' milliseconds')::interval`,
    [email || null, phone || null, sinceMs]
  );
  return rows[0].n;
}

/**
 * Appends one row to admin_audit_log (schema_admin_audit_migration.sql).
 * Called by services/auditLog.js — never call pool.query directly for
 * this from a route; go through that module so the "never let a logging
 * failure block the underlying action" contract lives in exactly one
 * place.
 *
 * @param {{action: string, actor: string, ip: string|null, outcome: 'success'|'failure', detail: object|null}} entry
 */
async function insertAdminAuditLog({ action, actor, ip, outcome, detail }) {
  await pool.query(
    `INSERT INTO admin_audit_log (action, actor, ip, outcome, detail)
     VALUES ($1, $2, $3, $4, $5)`,
    [action, actor || 'unknown', ip || null, outcome, detail ? JSON.stringify(detail) : null]
  );
}

// ── Admin users (per-admin login) ─────────────────────────────────────────────
// See schema_admin_users_migration.sql and middleware/adminAuth.js.

function rowToAdminUser(row) {
  if (!row) return null;
  return {
    id:           row.id,
    username:     row.username,
    passwordHash: row.password_hash,
    // Defaults defensively to 'admin' for any row read before
    // schema_admin_role_and_reset_migration.sql has been applied.
    role:         row.role || 'admin',
    email:        row.email || null,
    active:       row.active,
    createdAt:    row.created_at,
    lastLoginAt:  row.last_login_at,
  };
}

/**
 * @param {string} username
 * @returns {Promise<object|null>} includes passwordHash — caller (routes/admin.js
 *   login handler) is the only place that should ever read that field.
 */
async function getAdminUserByUsername(username) {
  if (!username) return null;
  const { rows } = await pool.query(
    `SELECT * FROM admin_users WHERE username = $1`,
    [String(username).toLowerCase().trim()]
  );
  return rowToAdminUser(rows[0]);
}

/**
 * Lists admins for GET /api/admin/admins. Never returns password_hash.
 */
async function listAdminUsers() {
  const { rows } = await pool.query(
    `SELECT id, username, role, email, active, created_at, last_login_at
     FROM admin_users ORDER BY created_at ASC`
  );
  return rows.map(row => {
    const mapped = rowToAdminUser(row);
    delete mapped.passwordHash;
    return mapped;
  });
}

/**
 * @param {{username: string, passwordHash: string, role?: string, email?: string}} params
 *   role defaults to 'admin' at the DB level if omitted.
 * @returns {Promise<object>} — throws a unique_violation error (23505) if
 *   the username is already taken; caller maps that to a 409.
 */
async function createAdminUser({ username, passwordHash, role, email }) {
  const { rows } = await pool.query(
    `INSERT INTO admin_users (username, password_hash, role, email)
     VALUES ($1, $2, COALESCE($3, 'admin'), $4) RETURNING *`,
    [String(username).toLowerCase().trim(), passwordHash, role || null, email || null]
  );
  return rowToAdminUser(rows[0]);
}

/**
 * Activates/deactivates an admin. Deactivating never deletes the row —
 * past admin_audit_log entries still need a name to resolve to.
 */
async function setAdminUserActive(username, active) {
  const { rows } = await pool.query(
    `UPDATE admin_users SET active = $2
     WHERE username = $1 RETURNING *`,
    [String(username).toLowerCase().trim(), !!active]
  );
  return rowToAdminUser(rows[0]);
}

/**
 * Promotes/demotes an admin between 'admin' and 'superadmin'. Caller
 * (routes/admin.js) is responsible for the "don't demote the last
 * superadmin" guard — this function just writes the column.
 */
async function setAdminUserRole(username, role) {
  const { rows } = await pool.query(
    `UPDATE admin_users SET role = $2
     WHERE username = $1 RETURNING *`,
    [String(username).toLowerCase().trim(), role]
  );
  return rowToAdminUser(rows[0]);
}

/**
 * Counts active admins holding a given role — used by routes/admin.js to
 * refuse a role change or deactivation that would leave zero active
 * superadmins able to manage admin accounts or crypto treasury withdrawals.
 */
async function countActiveAdminsByRole(role) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM admin_users WHERE role = $1 AND active = true`,
    [role]
  );
  return rows[0].count;
}

async function touchAdminUserLogin(username) {
  await pool.query(
    `UPDATE admin_users SET last_login_at = now() WHERE username = $1`,
    [String(username).toLowerCase().trim()]
  );
}

/**
 * Sets a new password hash directly — used by the password-reset flow
 * (POST /api/admin/auth/reset-password) once a code has been verified.
 */
async function setAdminUserPassword(username, passwordHash) {
  const { rows } = await pool.query(
    `UPDATE admin_users SET password_hash = $2
     WHERE username = $1 RETURNING *`,
    [String(username).toLowerCase().trim(), passwordHash]
  );
  return rowToAdminUser(rows[0]);
}

// ── Admin password reset (self-serve, email-a-code) ──────────────────────────
// See schema_admin_role_and_reset_migration.sql. Same shape as the payout
// destination-change OTP (createPayoutOtp/consumePayoutOtp above) — a
// hashed 6-digit code, single active code per admin, capped attempts and
// lifetime, nothing ever deleted (only ever marked consumed).

function rowToAdminPasswordReset(row) {
  if (!row) return null;
  return {
    id:         row.id,
    adminId:    row.admin_id,
    codeHash:   row.code_hash,
    attempts:   row.attempts,
    consumed:   row.consumed,
    expiresAt:  row.expires_at,
    createdAt:  row.created_at,
  };
}

/**
 * Creates a new pending password-reset row. Any previously unconsumed code
 * for this admin is invalidated first — same reasoning as createPayoutOtp.
 */
async function createAdminPasswordReset(adminId, codeHash, expiresAt) {
  await pool.query(
    `UPDATE admin_password_resets SET consumed = true
     WHERE admin_id = $1 AND consumed = false`,
    [adminId]
  );
  const { rows } = await pool.query(
    `INSERT INTO admin_password_resets (admin_id, code_hash, expires_at)
     VALUES ($1, $2, $3) RETURNING *`,
    [adminId, codeHash, expiresAt]
  );
  return rowToAdminPasswordReset(rows[0]);
}

async function getActiveAdminPasswordReset(adminId) {
  const { rows } = await pool.query(
    `SELECT * FROM admin_password_resets
     WHERE admin_id = $1 AND consumed = false
     ORDER BY created_at DESC LIMIT 1`,
    [adminId]
  );
  return rowToAdminPasswordReset(rows[0]);
}

async function incrementAdminPasswordResetAttempts(id) {
  const { rows } = await pool.query(
    `UPDATE admin_password_resets SET attempts = attempts + 1
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToAdminPasswordReset(rows[0]);
}

async function consumeAdminPasswordReset(id) {
  const { rows } = await pool.query(
    `UPDATE admin_password_resets SET consumed = true
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToAdminPasswordReset(rows[0]);
}

/**
 * Lists recent admin_audit_log rows for GET /api/admin/audit-log.
 *
 * @param {object} [opts]
 * @param {string} [opts.action] — filter to one action type (e.g. 'crypto_withdraw')
 * @param {number} [opts.limit] — defaults to 200
 */
async function listAdminAuditLog({ action, limit = 200 } = {}) {
  const params = [];
  let where = '1=1';
  if (action) {
    params.push(action);
    where = `action = $${params.length}`;
  }
  params.push(limit);

  const { rows } = await pool.query(
    `SELECT * FROM admin_audit_log
     WHERE ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params
  );

  return rows.map(row => ({
    id:        row.id,
    action:    row.action,
    actor:     row.actor,
    ip:        row.ip,
    outcome:   row.outcome,
    detail:    row.detail,
    timestamp: row.created_at,
  }));
}


/**
 * Lists recent fraud_tip_attempts rows for admin review — GET
 * /api/admin/fraud/attempts. Defaults to flagged/blocked only (the rows
 * actually worth a human's attention); pass outcome:'all' for the full log
 * including allowed attempts.
 *
 * @param {object} [opts]
 * @param {'all'|'flagged'|'blocked'|'allowed'} [opts.outcome] — defaults to
 *   returning both 'flagged' and 'blocked', excluding 'allowed'
 * @param {number} [opts.limit] — defaults to 200
 */
async function listFraudAttempts({ outcome, limit = 200 } = {}) {
  const params = [];
  let where = '1=1';
  if (outcome && outcome !== 'all') {
    params.push(outcome);
    where = `a.outcome = $${params.length}`;
  } else if (!outcome) {
    where = `a.outcome != 'allowed'`;
  }
  params.push(limit);

  const { rows } = await pool.query(
    `SELECT a.*, c.username AS creator_username
     FROM fraud_tip_attempts a
     LEFT JOIN creators c ON c.id = a.creator_id
     WHERE ${where}
     ORDER BY a.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(row => ({
    id:              row.id,
    ip:              row.ip,
    payerEmail:      row.payer_email,
    payerPhone:      row.payer_phone,
    creatorUsername: row.creator_username,
    amount:          row.amount !== null ? row.amount.toString() : null,
    currency:        row.currency,
    paymentMethod:   row.payment_method,
    outcome:         row.outcome,
    reason:          row.reason,
    createdAt:       row.created_at,
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTIONS (recurring/monthly tips — Stripe only, see
// Aggregate for services/fraudSpikeMonitor.js — a rolling-window count of
// flagged+blocked attempts, plus a breakdown of which single IPs and
// creators are driving it. This is deliberately NOT a queue stat like
// getKycQueueStats()/getRefundQueueStats(): fraud_tip_attempts rows are
// never "resolved" one at a time (there's no admin action that clears a
// row — the whole table is a log, not a work queue), so what matters here
// is the recent *rate*, not a backlog depth. A total count alone can hide
// a real attack: 30 flagged attempts spread evenly across 30 IPs over an
// hour looks very different from 30 attempts from one IP in five minutes,
// so the per-IP and per-creator breakdowns are returned alongside the
// total rather than folded into it — same reasoning as
// getDisputeQueueStats() pairing a total with a deadline breakdown, just
// for a spike instead of a backlog.
async function getFraudAttemptSpikeStats({ windowMinutes = 15 } = {}) {
  const [{ rows: totalRows }, { rows: byIpRows }, { rows: byCreatorRows }] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS count
       FROM fraud_tip_attempts
       WHERE outcome IN ('flagged', 'blocked')
         AND created_at >= now() - ($1 || ' minutes')::interval`,
      [windowMinutes]
    ),
    pool.query(
      `SELECT ip, COUNT(*)::int AS count
       FROM fraud_tip_attempts
       WHERE outcome IN ('flagged', 'blocked')
         AND created_at >= now() - ($1 || ' minutes')::interval
         AND ip IS NOT NULL
       GROUP BY ip
       ORDER BY count DESC
       LIMIT 5`,
      [windowMinutes]
    ),
    pool.query(
      `SELECT c.username, COUNT(*)::int AS count
       FROM fraud_tip_attempts a
       JOIN creators c ON c.id = a.creator_id
       WHERE a.outcome IN ('flagged', 'blocked')
         AND a.created_at >= now() - ($1 || ' minutes')::interval
       GROUP BY c.username
       ORDER BY count DESC
       LIMIT 5`,
      [windowMinutes]
    ),
  ]);

  return {
    count:   totalRows[0].count,
    byIp:      byIpRows.map(r => ({ ip: r.ip, count: r.count })),
    byCreator: byCreatorRows.map(r => ({ creator: r.username, count: r.count })),
  };
}

function rowToSubscription(row) {
  if (!row) return null;
  return {
    id:                     row.id,
    subscriptionId:         row.subscription_id,
    creatorUsername:        row.creator_username || undefined, // present only when joined
    fanEmail:               row.fan_email,
    fanName:                row.fan_name,
    currency:               row.currency,
    tipAmount:              row.tip_amount !== null ? row.tip_amount.toString() : null,
    networkFee:             row.network_fee !== null ? row.network_fee.toString() : null,
    totalCharge:            row.total_charge !== null ? row.total_charge.toString() : null,
    platformFee:            row.platform_fee !== null ? row.platform_fee.toString() : null,
    creatorReceives:        row.creator_receives !== null ? row.creator_receives.toString() : null,
    status:                 row.status,
    provider:               row.provider,
    providerCustomerId:     row.provider_customer_id,
    providerSubscriptionId: row.provider_subscription_id,
    checkoutSessionId:      row.checkout_session_id,
    currentPeriodEnd:       row.current_period_end,
    cancelAtPeriodEnd:      row.cancel_at_period_end,
    cancelledAt:            row.cancelled_at,
    createdAt:              row.created_at,
    updatedAt:              row.updated_at,

    // Set only by linkFanGuestActivity() below, matching on fan_email —
    // subscriptions aren't created through a fan-authenticated route in v1,
    // so this is never written at creation time, only retroactively.
    fanId:                  row.fan_id || null,
  };
}

/**
 * Creates a new subscription row in 'incomplete' status — called right
 * before the Stripe Checkout Session is created (routes/subscriptions.js),
 * so the checkout_session_id can be stamped onto it immediately after.
 */
async function createSubscription(username, {
  subscriptionId, fanEmail, fanName, currency,
  tipAmount, networkFee, totalCharge, platformFee, creatorReceives,
}) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot create subscription — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO subscriptions
       (subscription_id, creator_id, fan_email, fan_name, currency,
        tip_amount, network_fee, total_charge, platform_fee, creator_receives)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      subscriptionId, creatorRow.rows[0].id, fanEmail, fanName || null, currency,
      tipAmount, networkFee, totalCharge, platformFee, creatorReceives,
    ]
  );
  return rowToSubscription(rows[0]);
}

/** Stamps the Stripe Checkout Session ID onto a freshly-created subscription row. */
async function setSubscriptionCheckoutSession(subscriptionId, checkoutSessionId) {
  const { rows } = await pool.query(
    `UPDATE subscriptions SET checkout_session_id = $2, updated_at = now()
     WHERE subscription_id = $1
     RETURNING *`,
    [subscriptionId, checkoutSessionId]
  );
  return rowToSubscription(rows[0]);
}

/**
 * Looked up by our own public subscription_id — used by the fan-facing
 * cancel endpoint and the creator dashboard detail view.
 */
async function getSubscriptionById(subscriptionId) {
  const { rows } = await pool.query(
    `SELECT s.*, c.username AS creator_username FROM subscriptions s
     JOIN creators c ON c.id = s.creator_id
     WHERE s.subscription_id = $1`,
    [subscriptionId]
  );
  return rowToSubscription(rows[0]);
}

/** Looked up by Stripe's Checkout Session ID — used by checkout.session.completed. */
async function getSubscriptionByCheckoutSession(checkoutSessionId) {
  const { rows } = await pool.query(
    `SELECT s.*, c.username AS creator_username FROM subscriptions s
     JOIN creators c ON c.id = s.creator_id
     WHERE s.checkout_session_id = $1`,
    [checkoutSessionId]
  );
  return rowToSubscription(rows[0]);
}

/** Looked up by Stripe's Subscription ID — used by every recurring-billing webhook after activation. */
async function getSubscriptionByProviderId(providerSubscriptionId) {
  const { rows } = await pool.query(
    `SELECT s.*, c.username AS creator_username FROM subscriptions s
     JOIN creators c ON c.id = s.creator_id
     WHERE s.provider_subscription_id = $1`,
    [providerSubscriptionId]
  );
  return rowToSubscription(rows[0]);
}

/**
 * Activates a subscription once checkout.session.completed fires — links the
 * Stripe Customer + Subscription IDs and flips status to 'active'. Safe to
 * call more than once for the same row (Stripe redelivers webhooks); the
 * UPDATE is idempotent, it just re-writes the same values.
 */
async function activateSubscription(subscriptionId, { providerCustomerId, providerSubscriptionId, currentPeriodEnd }) {
  const { rows } = await pool.query(
    `UPDATE subscriptions SET
       status = 'active',
       provider_customer_id = $2,
       provider_subscription_id = $3,
       current_period_end = $4,
       updated_at = now()
     WHERE subscription_id = $1
     RETURNING *`,
    [subscriptionId, providerCustomerId, providerSubscriptionId, currentPeriodEnd || null]
  );
  return rowToSubscription(rows[0]);
}

/**
 * Updates status/period-end fields — used on invoice.paid (bump
 * current_period_end, clear past_due), invoice.payment_failed (mark
 * past_due), and customer.subscription.deleted (mark cancelled).
 */
async function updateSubscriptionStatus(providerSubscriptionId, { status, currentPeriodEnd, cancelledAt }) {
  const { rows } = await pool.query(
    `UPDATE subscriptions SET
       status              = COALESCE($2, status),
       current_period_end  = COALESCE($3, current_period_end),
       cancelled_at        = COALESCE($4, cancelled_at),
       updated_at          = now()
     WHERE provider_subscription_id = $1
     RETURNING *`,
    [providerSubscriptionId, status || null, currentPeriodEnd || null, cancelledAt || null]
  );
  return rowToSubscription(rows[0]);
}

/**
 * Marks cancel_at_period_end (fan/creator asked to cancel but the current
 * paid period should still run out) without touching status — the row
 * flips to 'cancelled' for real once customer.subscription.deleted arrives
 * at the end of that period.
 */
async function setSubscriptionCancelAtPeriodEnd(subscriptionId, value) {
  const { rows } = await pool.query(
    `UPDATE subscriptions SET cancel_at_period_end = $2, updated_at = now()
     WHERE subscription_id = $1
     RETURNING *`,
    [subscriptionId, value]
  );
  return rowToSubscription(rows[0]);
}

/**
 * Every active/past_due subscriber for a creator's dashboard, newest first.
 * Cancelled subscriptions are excluded — history lives in transactions/
 * subscription_charges, not here.
 */
async function listActiveSubscriptionsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT s.*, c.username AS creator_username FROM subscriptions s
     JOIN creators c ON c.id = s.creator_id
     WHERE c.username = $1 AND s.status IN ('active', 'past_due')
     ORDER BY s.created_at DESC`,
    [username]
  );
  return rows.map(rowToSubscription);
}

/**
 * Records one recurring charge attempt against a subscription, guarded by
 * stripe_invoice_id's UNIQUE constraint so a redelivered invoice.paid /
 * invoice.payment_failed webhook can never be recorded twice. Returns null
 * (rather than throwing) on a duplicate — callers should treat that as
 * "already processed, skip" exactly like transactions.idempotency_key
 * conflicts elsewhere in this file.
 */
async function addSubscriptionCharge({ subscriptionRowId, transactionId, stripeInvoiceId, status }) {
  try {
    const { rows } = await pool.query(
      `INSERT INTO subscription_charges (subscription_id, transaction_id, stripe_invoice_id, status)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [subscriptionRowId, transactionId || null, stripeInvoiceId, status]
    );
    return rows[0];
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'subscription_charges_stripe_invoice_id_key') {
      console.log(`[db] Duplicate subscription charge for invoice ${stripeInvoiceId} — already recorded, skipping.`);
      return null;
    }
    throw err;
  }
}

/** Charge history for one subscription, most recent first — creator dashboard detail view. */
async function listChargesForSubscription(subscriptionRowId) {
  const { rows } = await pool.query(
    `SELECT sc.*, t.total_charged, t.creator_receives, t.currency, t.credited
     FROM subscription_charges sc
     LEFT JOIN transactions t ON t.transaction_id = sc.transaction_id
     WHERE sc.subscription_id = $1
     ORDER BY sc.created_at DESC`,
    [subscriptionRowId]
  );
  return rows.map(row => ({
    stripeInvoiceId: row.stripe_invoice_id,
    status:          row.status,
    totalCharged:    row.total_charged !== null ? row.total_charged.toString() : null,
    creatorReceives: row.creator_receives !== null ? row.creator_receives.toString() : null,
    currency:        row.currency,
    credited:        row.credited,
    createdAt:       row.created_at,
  }));
}

// ── Fan accounts ─────────────────────────────────────────────────────────────
// See schema_fan_accounts_migration.sql. Direct tipping stays account-free —
// nothing here is required to complete a tip. This is the optional identity
// a fan can pick up post-checkout: one place for tip history, a persistent
// leaderboard nickname (display_name), and (later) subscription management.

function rowToFan(row) {
  if (!row) return null;
  return {
    id:            row.id,
    email:         row.email,
    passwordHash:  row.password_hash,
    displayName:   row.display_name || null,
    emailVerified: row.email_verified,
    createdAt:     row.created_at,
    updatedAt:     row.updated_at,
    lastLoginAt:   row.last_login_at,
    // See schema_account_deletion_migration.sql. Same reasoning as
    // rowToCreator()'s deletedAt — findFanByEmail/getFanById below already
    // filter this out, so callers should never actually see it set.
    deletedAt:     row.deleted_at || null,
    // See schema_fan_credit_migration.sql. Canonical UGX — convert via
    // services/fx.js for display/spending in any other currency. Only
    // present when the row actually selected the column (some older
    // queries in this file use an explicit column list); undefined rather
    // than a wrong "0" in that case, since callers that need it use
    // getFanCreditBalance() below, not this field.
    creditBalance: row.credit_balance !== undefined ? (row.credit_balance !== null ? row.credit_balance.toString() : '0') : undefined,
  };
}

/**
 * @returns {Promise<object|null>} includes passwordHash — caller
 *   (routes/fans.js login handler) is the only place that should read it.
 */
async function findFanByEmail(email) {
  if (!email) return null;
  const { rows } = await pool.query(
    `SELECT * FROM fans WHERE email = $1 AND deleted_at IS NULL`,
    [String(email).toLowerCase().trim()]
  );
  return rowToFan(rows[0]);
}

async function getFanById(id) {
  const { rows } = await pool.query(
    `SELECT * FROM fans WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  return rowToFan(rows[0]);
}

/**
 * @returns {Promise<object>} — throws a unique_violation (23505) if the
 *   email is already registered; caller maps that to a 409, same pattern
 *   as createCreator/createAdminUser.
 */
async function createFan({ email, passwordHash, displayName }) {
  const { rows } = await pool.query(
    `INSERT INTO fans (email, password_hash, display_name)
     VALUES ($1, $2, $3) RETURNING *`,
    [String(email).toLowerCase().trim(), passwordHash, displayName || null]
  );
  return rowToFan(rows[0]);
}

async function touchFanLogin(fanId) {
  await pool.query(`UPDATE fans SET last_login_at = now() WHERE id = $1`, [fanId]);
}

// ── Fan platform credit ─────────────────────────────────────────────────
// See schema_fan_credit_migration.sql for the full design rationale.
// services/fanCredit.js is the only caller of these — it owns the
// currency conversion (amounts here are always already-converted UGX);
// this layer only owns the ledger-plus-balance mutation.

async function getFanCreditBalance(fanId) {
  const { rows } = await pool.query('SELECT credit_balance FROM fans WHERE id = $1', [fanId]);
  return rows[0] ? rows[0].credit_balance.toString() : '0';
}

/**
 * Credits a fan's platform-credit balance. Idempotent when sourcePurchaseId
 * is given: a second call for the same cancelled order hits the unique
 * partial index on fan_credit_ledger.source_purchase_id and is reported as
 * already-credited rather than double-crediting — the caller
 * (services/fanCredit.js, called from a creator's order-cancellation
 * request) doesn't have to guard against being invoked twice itself.
 *
 * @returns {{ credited: boolean, alreadyCredited?: boolean, newBalanceUgx?: string }}
 */
async function creditFanAccount({ fanId, amountUgx, reason, sourcePurchaseId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    try {
      await client.query(
        `INSERT INTO fan_credit_ledger (fan_id, delta_ugx, reason, source_purchase_id)
         VALUES ($1, $2, $3, $4)`,
        [fanId, amountUgx, reason || null, sourcePurchaseId || null]
      );
    } catch (err) {
      if (err.code === '23505') {
        await client.query('ROLLBACK');
        return { credited: false, alreadyCredited: true };
      }
      throw err;
    }

    const upd = await client.query(
      `UPDATE fans SET credit_balance = credit_balance + $2, updated_at = now()
       WHERE id = $1 RETURNING credit_balance`,
      [fanId, amountUgx]
    );
    if (!upd.rows[0]) {
      throw new Error(`Fan ${fanId} not found while crediting platform credit.`);
    }

    await client.query('COMMIT');
    return { credited: true, newBalanceUgx: upd.rows[0].credit_balance.toString() };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Debits a fan's platform-credit balance to pay for a checkout. Locks the
 * fan row FOR UPDATE and re-checks the balance under that lock — a
 * pre-check earlier in routes/checkout.js is only advisory; this is the
 * real gate, so two concurrent credit-funded checkouts for the same fan
 * can't both succeed against a balance that only covers one of them.
 *
 * @returns {{ debited: boolean, reason?: 'fan_not_found'|'insufficient_balance', balanceUgx?: string, newBalanceUgx?: string }}
 */
async function debitFanAccount({ fanId, amountUgx, reason, sourceTransactionId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const lock = await client.query(
      'SELECT credit_balance FROM fans WHERE id = $1 FOR UPDATE',
      [fanId]
    );
    const row = lock.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { debited: false, reason: 'fan_not_found' };
    }

    const Decimal = require('decimal.js');
    if (new Decimal(row.credit_balance).lessThan(new Decimal(amountUgx))) {
      await client.query('ROLLBACK');
      return { debited: false, reason: 'insufficient_balance', balanceUgx: row.credit_balance.toString() };
    }

    await client.query(
      `INSERT INTO fan_credit_ledger (fan_id, delta_ugx, reason, source_transaction_id)
       VALUES ($1, $2, $3, $4)`,
      [fanId, `-${amountUgx}`, reason || null, sourceTransactionId || null]
    );

    const upd = await client.query(
      `UPDATE fans SET credit_balance = credit_balance - $2, updated_at = now()
       WHERE id = $1 RETURNING credit_balance`,
      [fanId, amountUgx]
    );

    await client.query('COMMIT');
    return { debited: true, newBalanceUgx: upd.rows[0].credit_balance.toString() };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function setFanDisplayName(fanId, displayName) {
  const { rows } = await pool.query(
    `UPDATE fans SET display_name = $2, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [fanId, displayName || null]
  );
  return rowToFan(rows[0]);
}

/**
 * Marks a fan's email as verified — called once from POST
 * /api/fans/verify-email after the emailed code checks out. Nothing else
 * (registration, login) ever sets this directly.
 */
async function markFanEmailVerified(fanId) {
  const { rows } = await pool.query(
    `UPDATE fans SET email_verified = true, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [fanId]
  );
  return rowToFan(rows[0]);
}

/**
 * Sets a new password hash directly — used by the password-reset flow
 * (POST /api/fans/reset-password) once a code has been verified.
 */
async function setFanPassword(fanId, passwordHash) {
  const { rows } = await pool.query(
    `UPDATE fans SET password_hash = $2, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [fanId, passwordHash]
  );
  return rowToFan(rows[0]);
}

// ── Fan password reset (self-serve, email-a-code) ────────────────────────────
// See schema_creator_fan_password_reset_migration.sql. Same shape as
// fan_email_verifications — a hashed 6-digit code, single active code per
// fan, capped attempts and lifetime. Completing this flow ALSO marks the
// fan's email verified if it wasn't already (routes/fans.js) — see that
// migration's note on why a completed reset counts as inbox proof too.

function rowToFanPasswordReset(row) {
  if (!row) return null;
  return {
    id:        row.id,
    fanId:     row.fan_id,
    codeHash:  row.code_hash,
    attempts:  row.attempts,
    consumed:  row.consumed,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

async function createFanPasswordReset(fanId, codeHash, expiresAt) {
  await pool.query(
    `UPDATE fan_password_resets SET consumed = true
     WHERE fan_id = $1 AND consumed = false`,
    [fanId]
  );
  const { rows } = await pool.query(
    `INSERT INTO fan_password_resets (fan_id, code_hash, expires_at)
     VALUES ($1, $2, $3) RETURNING *`,
    [fanId, codeHash, expiresAt]
  );
  return rowToFanPasswordReset(rows[0]);
}

async function getActiveFanPasswordReset(fanId) {
  const { rows } = await pool.query(
    `SELECT * FROM fan_password_resets
     WHERE fan_id = $1 AND consumed = false
     ORDER BY created_at DESC LIMIT 1`,
    [fanId]
  );
  return rowToFanPasswordReset(rows[0]);
}

async function incrementFanPasswordResetAttempts(id) {
  const { rows } = await pool.query(
    `UPDATE fan_password_resets SET attempts = attempts + 1
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToFanPasswordReset(rows[0]);
}

async function consumeFanPasswordReset(id) {
  const { rows } = await pool.query(
    `UPDATE fan_password_resets SET consumed = true
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToFanPasswordReset(rows[0]);
}

// ── Fan email verification (self-serve, email-a-code) ───────────────────────
// See schema_fan_email_verification_migration.sql. Same shape as the payout
// destination-change OTP and admin password reset — a hashed 6-digit code,
// single active code per fan, capped attempts and lifetime, nothing ever
// deleted (only ever marked consumed).

function rowToFanEmailVerification(row) {
  if (!row) return null;
  return {
    id:        row.id,
    fanId:     row.fan_id,
    codeHash:  row.code_hash,
    attempts:  row.attempts,
    consumed:  row.consumed,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/**
 * Creates a new pending verification row. Any previously unconsumed code
 * for this fan is invalidated first — same reasoning as
 * createAdminPasswordReset/createPayoutOtp.
 */
async function createFanEmailVerification(fanId, codeHash, expiresAt) {
  await pool.query(
    `UPDATE fan_email_verifications SET consumed = true
     WHERE fan_id = $1 AND consumed = false`,
    [fanId]
  );
  const { rows } = await pool.query(
    `INSERT INTO fan_email_verifications (fan_id, code_hash, expires_at)
     VALUES ($1, $2, $3) RETURNING *`,
    [fanId, codeHash, expiresAt]
  );
  return rowToFanEmailVerification(rows[0]);
}

async function getActiveFanEmailVerification(fanId) {
  const { rows } = await pool.query(
    `SELECT * FROM fan_email_verifications
     WHERE fan_id = $1 AND consumed = false
     ORDER BY created_at DESC LIMIT 1`,
    [fanId]
  );
  return rowToFanEmailVerification(rows[0]);
}

async function incrementFanEmailVerificationAttempts(id) {
  const { rows } = await pool.query(
    `UPDATE fan_email_verifications SET attempts = attempts + 1
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToFanEmailVerification(rows[0]);
}

async function consumeFanEmailVerification(id) {
  const { rows } = await pool.query(
    `UPDATE fan_email_verifications SET consumed = true
     WHERE id = $1 RETURNING *`,
    [id]
  );
  return rowToFanEmailVerification(rows[0]);
}

/**
 * Retroactive guest-tip/subscription linking — called on both fan signup
 * and fan login (routes/fans.js), never on a timer or trigger. Matches
 * PAST rows by email only; a fan logging in from a new device tomorrow
 * with a tip made under the same email today gets it linked too, since
 * this re-runs every login, not just once at signup.
 *
 * Deliberately does NOT touch rows that already have a fan_id — once
 * linked, a row is never silently reassigned to a different account.
 *
 * @returns {Promise<{ transactionsLinked: number, subscriptionsLinked: number }>}
 */
async function linkFanGuestActivity(fanId, email) {
  const normalizedEmail = String(email).toLowerCase().trim();

  const txResult = await pool.query(
    `UPDATE transactions SET fan_id = $1, updated_at = now()
     WHERE fan_id IS NULL AND lower(payer_email) = $2
     RETURNING id`,
    [fanId, normalizedEmail]
  );
  const subResult = await pool.query(
    `UPDATE subscriptions SET fan_id = $1, updated_at = now()
     WHERE fan_id IS NULL AND lower(fan_email) = $2
     RETURNING id`,
    [fanId, normalizedEmail]
  );

  return {
    transactionsLinked:   txResult.rowCount,
    subscriptionsLinked:  subResult.rowCount,
  };
}

/**
 * A fan's own tip history — GET /api/fans/me/tips. Only ever returns tips
 * linked to this fan_id, ordered most-recent-first, joined out to the
 * creator's username the same way getTransaction() does.
 */
async function listTipsForFan(fanId, { limit = 100 } = {}) {
  const { rows } = await pool.query(
    `SELECT t.*, c.username AS creator_username
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     WHERE t.fan_id = $1 AND t.type = 'tip'
     ORDER BY t.created_at DESC
     LIMIT $2`,
    [fanId, limit]
  );
  return rows.map(rowToTransaction);
}

/** A fan's own subscriptions — GET /api/fans/me/subscriptions. */
async function listSubscriptionsForFan(fanId) {
  const { rows } = await pool.query(
    `SELECT s.*, c.username AS creator_username
     FROM subscriptions s
     JOIN creators c ON c.id = s.creator_id
     WHERE s.fan_id = $1
     ORDER BY s.created_at DESC`,
    [fanId]
  );
  return rows.map(rowToSubscription);
}

// ─────────────────────────────────────────────────────────────────────────────
// GDPR / DATA PRIVACY — self-service export (Art. 15/20) and erasure (Art. 17)
// ─────────────────────────────────────────────────────────────────────────────
// See schema_account_deletion_migration.sql for the full design rationale
// (why erasure is anonymization, not row deletion, and why that's still a
// correct reading of "erasure" under Art. 17(3)(b)'s legal-retention
// carve-out). Routes/auth.js and routes/fans.js own the financial
// safeguards (balance must be zero, no open disputes, etc.) — everything
// here is the mechanical read or the mechanical field wipe, not the
// business rule gating whether it's allowed to run.

/**
 * GET /api/auth/me/export — every piece of personal data BayaCash holds
 * against this creator's account: profile, KYC submission, and every
 * transaction/dispute/subscription/co-stream tied to it. Read-only.
 *
 * Scope note: subscriptions here is "currently active or past_due" (via
 * listActiveSubscriptionsForCreator) rather than every subscription that
 * ever existed — a cancelled/expired subscription's own charge history is
 * still fully present under transactions. Worth widening if a full
 * subscription-lifecycle export is ever needed.
 *
 * @returns {Promise<object|null>} null if the account doesn't exist (or is
 *   already deleted — getCreator() filters that out the same as "never
 *   existed").
 */
async function exportCreatorData(username) {
  const creator = await getCreator(username);
  if (!creator) return null;

  const [transactions, disputes, subscriptions, coStreams] = await Promise.all([
    listTransactionsForCreator(username),
    listDisputesForCreator(username),
    listActiveSubscriptionsForCreator(username),
    listCoStreamsForCreator(username),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      username:         creator.username,
      email:            creator.email,
      region:           creator.region,
      country:          creator.country,
      currency:         creator.currency,
      displayName:      creator.displayName,
      bio:              creator.bio,
      avatarUrl:        creator.avatarUrl,
      discoverable:     creator.discoverable,
      payoutMethod:     creator.payoutMethod,
      payoutHandle:     creator.payoutHandle,
      supportedMethods: creator.supportedMethods,
      createdAt:        creator.createdAt,
    },
    kyc: {
      status:      creator.kycStatus,
      fullName:    creator.kycFullName,
      idType:      creator.kycIdType,
      idNumber:    creator.kycIdNumber,
      country:     creator.kycCountry,
      submittedAt: creator.kycSubmittedAt,
      reviewedAt:  creator.kycReviewedAt,
    },
    balances: {
      available: creator.balance,
      held:      creator.heldBalance,
      crypto:    creator.cryptoBalances,
    },
    transactions,
    disputes,
    subscriptions,
    coStreams,
  };
}

/**
 * POST /api/auth/me/delete — irreversibly wipes every directly-identifying
 * field on a creator's row and permanently disables login, but keeps the
 * row itself (transactions.creator_id is a NOT NULL FK into this table —
 * see schema_account_deletion_migration.sql for why that's the correct
 * shape, not a workaround).
 *
 * Callers MUST have already verified balance/held_balance are both zero,
 * there are no open disputes, no active subscriptions, and no in-flight
 * payout retries for this creator — this function does not re-check any
 * of that itself, by design; it's a pure mechanical anonymization, and the
 * business rule for *when* it's safe to call lives in routes/auth.js
 * (right next to the password confirmation check) where it's easy to see
 * and change as one unit, not split across two files.
 *
 * `deleted_at IS NULL` in the WHERE clause makes this idempotent-safe: a
 * second call against an already-anonymized account is a no-op (returns
 * null) rather than re-randomizing the username/email pointlessly.
 *
 * @returns {Promise<object|null>} the anonymized row, or null if the
 *   username doesn't exist or was already deleted.
 */
async function anonymizeCreatorAccount(username) {
  // New username/email are random, not derived from the old ones — the
  // old username may itself be personally identifying (many creators use
  // their real name or brand as their handle), so it must not survive
  // anywhere it'd still be readable, including in the replacement value.
  const suffix      = crypto.randomBytes(6).toString('hex'); // 12 hex chars
  const anonUsername = `deleted_${suffix}`;
  // .invalid is reserved by RFC 2606 specifically for addresses that must
  // never resolve — guarantees this can never accidentally become a real,
  // deliverable mailbox someone else controls.
  const anonEmail     = `${anonUsername}@deleted.invalid`;

  const { rows } = await pool.query(
    `UPDATE creators SET
       username          = $2,
       email             = $3,
       password_hash     = NULL,
       payout_method     = NULL,
       payout_handle     = NULL,
       payout_bank_code  = NULL,
       payout_pin_hash   = NULL,
       display_name      = NULL,
       bio               = NULL,
       avatar_url        = NULL,
       discoverable      = false,
       widget_token      = gen_random_uuid(),
       crypto_addresses  = '{}'::jsonb,
       kyc_full_name     = NULL,
       kyc_id_number     = NULL,
       deleted_at        = now(),
       updated_at        = now()
     WHERE username = $1 AND deleted_at IS NULL
     RETURNING *`,
    [username, anonUsername, anonEmail]
  );
  return rowToCreator(rows[0]);
}

/**
 * GET /api/fans/me/export — mirrors exportCreatorData() for a fan account:
 * profile plus every tip/subscription linked to it.
 * @returns {Promise<object|null>} null if the fan doesn't exist (or is
 *   already deleted).
 */
async function exportFanData(fanId) {
  const fan = await getFanById(fanId);
  if (!fan) return null;

  const [tips, subscriptions] = await Promise.all([
    listTipsForFan(fanId),
    listSubscriptionsForFan(fanId),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      email:         fan.email,
      displayName:   fan.displayName,
      emailVerified: fan.emailVerified,
      createdAt:     fan.createdAt,
      lastLoginAt:   fan.lastLoginAt,
    },
    tips,
    subscriptions,
  };
}

/**
 * POST /api/fans/me/delete — wipes a fan's email/display name and disables
 * login. Simpler than the creator version: fans never hold a balance or a
 * payout destination, so there's no money-in-flight case to protect
 * against here. routes/fans.js still gates this on no active/past_due
 * subscriptions before calling it, so a fan can't lose the ability to
 * manage/cancel a subscription that's still actively charging them.
 *
 * Existing transactions/subscriptions keep this fan_id (their own
 * payer_email/fan_email columns already hold the historical PII needed
 * for the creator's financial records independent of this row — see
 * schema_fan_accounts_migration.sql) — only the fans row itself, and the
 * ability to log into it, is erased.
 *
 * @returns {Promise<object|null>} the anonymized row, or null if the fan
 *   doesn't exist or was already deleted.
 */
async function anonymizeFanAccount(fanId) {
  const suffix   = crypto.randomBytes(6).toString('hex');
  const anonEmail = `deleted_${suffix}@deleted.invalid`;

  const { rows } = await pool.query(
    `UPDATE fans SET
       email         = $2,
       password_hash = NULL,
       display_name  = NULL,
       deleted_at    = now(),
       updated_at    = now()
     WHERE id = $1 AND deleted_at IS NULL
     RETURNING *`,
    [fanId, anonEmail]
  );
  return rowToFan(rows[0]);
}

// ══════════════════════════════════════════════════════════════════════════════
// DIGITAL PRODUCTS — one-off paid downloads (music/beats, digital merch)
// ══════════════════════════════════════════════════════════════════════════════
// See schema_digital_products_migration.sql. Purchases ride the existing
// `transactions` table as type='tip' rows (product_id/product_name/
// product_type, mirroring gift_id/gift_name) — this section only covers
// the catalog (digital_products) and the post-purchase fulfillment record
// (digital_product_purchases). Pricing is resolved server-side by
// services/digitalProducts.js, never trusted from the client, same
// principle as services/giftCatalog.js.

function rowToDigitalProduct(row) {
  if (!row) return null;
  return {
    dbId:              row.id, // internal UUID — FK target for digital_product_purchases.product_id
    productId:        row.product_id,
    creator:           row.creator_username || row.creator_id,
    type:              row.type,
    title:             row.title,
    description:       row.description,
    price:             row.price !== null ? row.price.toString() : '0.00',
    currency:          row.currency,
    coverImageUrl:     row.cover_image_url,
    fileKey:           row.file_key,
    fileName:          row.file_name,
    fileSizeBytes:     row.file_size_bytes !== null ? Number(row.file_size_bytes) : null,
    previewFileKey:    row.preview_file_key,
    previewDurationSeconds: row.preview_duration_seconds,
    status:            row.status,

    // PHYSICAL-only fields — NULL for every MUSIC/MERCH/VIDEO product. See
    // schema_digital_product_physical_migration.sql.
    shippingFee:       row.shipping_fee !== null && row.shipping_fee !== undefined ? row.shipping_fee.toString() : null,
    shipsFromCountry:  row.ships_from_country || null,
    processingNote:    row.processing_note || null,

    createdAt:         row.created_at,
    updatedAt:         row.updated_at,
  };
}

/**
 * Creates a new catalog entry for a creator. Starts life in 'draft' status
 * until the file upload finishes (services/productFiles.js flips it to
 * 'active' once the file — and, for MUSIC, the trimmed preview — is
 * confirmed stored in S3), so a half-uploaded product can never show up
 * for sale.
 */
async function createDigitalProduct(username, {
  productId, type, title, description, price, currency, coverImageUrl,
  shippingFee, shipsFromCountry, processingNote,
}) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot create product — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO digital_products
       (product_id, creator_id, type, title, description, price, currency, cover_image_url, status,
        shipping_fee, ships_from_country, processing_note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9,$10,$11)
     RETURNING *, $12::text AS creator_username`,
    [
      productId, creatorRow.rows[0].id, type, title, description || null, price, currency, coverImageUrl || null,
      // Only ever set for type='PHYSICAL' — routes/products.js only reads
      // these off req.body when the creator picked PHYSICAL, so this is
      // just persisting whatever it was handed (chk_shipping_fee_physical_only
      // enforces the invariant at the DB level too).
      shippingFee || null, shipsFromCountry || null, processingNote || null,
      username,
    ]
  );
  return rowToDigitalProduct(rows[0]);
}

/**
 * Attaches the stored file (and, for MUSIC, the generated preview clip) to
 * a product and flips it to 'active' — called once by
 * services/productFiles.js after the S3 upload (and ffmpeg trim, for
 * MUSIC) succeed. Never called with a partial file — either the whole
 * write succeeds and the product goes live, or it stays 'draft'.
 */
async function attachDigitalProductFile(productId, {
  fileKey, fileName, fileSizeBytes, previewFileKey, previewDurationSeconds,
}) {
  const { rows } = await pool.query(
    `UPDATE digital_products SET
       file_key = $2, file_name = $3, file_size_bytes = $4,
       preview_file_key = $5, preview_duration_seconds = $6,
       status = 'active', updated_at = now()
     WHERE product_id = $1
     RETURNING *`,
    [productId, fileKey, fileName, fileSizeBytes || null, previewFileKey || null, previewDurationSeconds || null]
  );
  return rowToDigitalProduct(rows[0]);
}

async function getDigitalProduct(productId) {
  const { rows } = await pool.query(
    `SELECT p.*, c.username AS creator_username
     FROM digital_products p
     JOIN creators c ON c.id = p.creator_id
     WHERE p.product_id = $1`,
    [productId]
  );
  return rowToDigitalProduct(rows[0]);
}

/**
 * A creator's own catalog (creator-facing management view) — includes
 * drafts and archived products, unlike listActiveDigitalProducts below.
 */
/**
 * Looks up a product by its internal UUID (digital_product_purchases.
 * product_id is a FK to digital_products.id, not the public product_id
 * text) — used when resolving a purchase back to its product, e.g.
 * services/digitalProducts.js resolveDownload().
 */
async function getDigitalProductByDbId(dbId) {
  const { rows } = await pool.query(
    `SELECT p.*, c.username AS creator_username
     FROM digital_products p
     JOIN creators c ON c.id = p.creator_id
     WHERE p.id = $1`,
    [dbId]
  );
  return rowToDigitalProduct(rows[0]);
}

async function listDigitalProductsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT p.*, c.username AS creator_username
     FROM digital_products p
     JOIN creators c ON c.id = p.creator_id
     WHERE c.username = $1
     ORDER BY p.created_at DESC`,
    [username]
  );
  return rows.map(rowToDigitalProduct);
}

/**
 * Public storefront / overlay listing — only 'active' products, oldest
 * first excluded (newest first), used by public/store.html and the
 * routes/overlay.js scrolling product strip.
 */
async function listActiveDigitalProducts(username, { type } = {}) {
  const { rows } = await pool.query(
    `SELECT p.*, c.username AS creator_username
     FROM digital_products p
     JOIN creators c ON c.id = p.creator_id
     WHERE c.username = $1 AND p.status = 'active'
       AND ($2::text IS NULL OR p.type = $2)
     ORDER BY p.created_at DESC`,
    [username, type || null]
  );
  return rows.map(rowToDigitalProduct);
}

async function updateDigitalProduct(productId, {
  title, description, price, coverImageUrl, status,
  shippingFee, shipsFromCountry, processingNote,
}) {
  const { rows } = await pool.query(
    `UPDATE digital_products SET
       title = COALESCE($2, title),
       description = COALESCE($3, description),
       price = COALESCE($4, price),
       cover_image_url = COALESCE($5, cover_image_url),
       status = COALESCE($6, status),
       shipping_fee = COALESCE($7, shipping_fee),
       ships_from_country = COALESCE($8, ships_from_country),
       processing_note = COALESCE($9, processing_note),
       updated_at = now()
     WHERE product_id = $1
     RETURNING *`,
    [
      productId, title || null, description || null, price || null, coverImageUrl || null, status || null,
      shippingFee || null, shipsFromCountry || null, processingNote || null,
    ]
  );
  return rowToDigitalProduct(rows[0]);
}

async function deleteDigitalProduct(productId) {
  await pool.query(`DELETE FROM digital_products WHERE product_id = $1`, [productId]);
}

function rowToPurchase(row) {
  if (!row) return null;
  return {
    purchaseId:        row.purchase_id,
    productId:         row.product_id,
    transactionId:     row.transaction_id,
    fanId:             row.fan_id || null,
    payerEmail:        row.payer_email,
    downloadToken:     row.download_token,
    downloadCount:     row.download_count,
    lastDownloadedAt:  row.last_downloaded_at,
    createdAt:         row.created_at,

    // PHYSICAL-only fulfillment fields — meaningless (but harmless) on a
    // MUSIC/MERCH/VIDEO purchase, which is fulfilled the instant the row
    // exists. See schema_digital_product_physical_migration.sql.
    shippingAddress:   row.shipping_address || null,
    fulfillmentStatus: row.fulfillment_status,
    trackingCarrier:   row.tracking_carrier || null,
    trackingNumber:    row.tracking_number || null,
    shippedAt:         row.shipped_at || null,
    deliveredAt:       row.delivered_at || null,
    creatorNote:       row.creator_note || null,

    // Contactless proof-of-delivery PIN (Jumia-style) — see
    // schema_delivery_pin_migration.sql. NULL for every non-PHYSICAL
    // purchase and for any PHYSICAL order created before this migration
    // shipped. Callers that hand a purchase object back to the CREATOR
    // over the API (routes/products.js GET/PATCH /manage/orders) must
    // strip this field before responding — it must only ever reach the
    // fan (receipt email, "My purchases"), never the creator's dashboard,
    // or it stops proving anything.
    deliveryPin:       row.delivery_pin || null,
  };
}

/**
 * Creates the fulfillment record for a credited purchase — called once by
 * routes/webhooks.js creditCreatorIfNeeded(), the same place gift alerts
 * and goal progress are triggered, right after the underlying transaction
 * is confirmed credited. Idempotent by transaction_id (idx_purchases_
 * transaction is UNIQUE) so a duplicate webhook delivery can't create two
 * purchase/download-token pairs for the same charge.
 */
async function createDigitalProductPurchase({ purchaseId, productDbId, transactionId, fanId, payerEmail, shippingAddress }) {
  // A delivery PIN only ever makes sense when there's an actual delivery
  // to confirm — shippingAddress is only ever set for a PHYSICAL purchase
  // (see services/digitalProducts.js fulfillPurchase). Six random digits,
  // generated once up front so it's already sitting on the row (and can
  // go out in the same receipt email) the moment the fulfillment record
  // is created — long before the creator ships anything.
  const deliveryPin = shippingAddress
    ? String(crypto.randomInt(100000, 1000000))
    : null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO digital_product_purchases
         (purchase_id, product_id, transaction_id, fan_id, payer_email, shipping_address, delivery_pin)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      [purchaseId, productDbId, transactionId, fanId || null, payerEmail || null, shippingAddress ? JSON.stringify(shippingAddress) : null, deliveryPin]
    );
    return rowToPurchase(rows[0]);
  } catch (err) {
    if (err.code === '23505') { // already fulfilled (duplicate webhook delivery)
      const { rows } = await pool.query(
        `SELECT * FROM digital_product_purchases WHERE transaction_id = $1`,
        [transactionId]
      );
      return rowToPurchase(rows[0]);
    }
    throw err;
  }
}

/**
 * Creator marks an order shipped/delivered/cancelled, or edits the
 * tracking info/note on it. Ownership (this order belongs to a PHYSICAL
 * product owned by this creator) is checked by the caller
 * (routes/products.js) before this runs — this is a plain field update.
 * shippedAt/deliveredAt are stamped server-side the first time status
 * moves into 'shipped'/'delivered' respectively (re-saving the same
 * status again, e.g. editing the tracking number after already marking
 * shipped, doesn't reset the timestamp).
 */
async function updatePurchaseFulfillment(purchaseId, { status, trackingCarrier, trackingNumber, creatorNote }) {
  const { rows } = await pool.query(
    `UPDATE digital_product_purchases SET
       fulfillment_status = COALESCE($2, fulfillment_status),
       tracking_carrier   = COALESCE($3, tracking_carrier),
       tracking_number    = COALESCE($4, tracking_number),
       creator_note       = COALESCE($5, creator_note),
       shipped_at   = CASE WHEN $2 = 'shipped'   AND shipped_at   IS NULL THEN now() ELSE shipped_at   END,
       delivered_at = CASE WHEN $2 = 'delivered' AND delivered_at IS NULL THEN now() ELSE delivered_at END
     WHERE purchase_id = $1
     RETURNING *`,
    [purchaseId, status || null, trackingCarrier || null, trackingNumber || null, creatorNote || null]
  );
  return rowToPurchase(rows[0]);
}

async function getPurchaseByPurchaseId(purchaseId) {
  const { rows } = await pool.query(
    `SELECT dp.*, p.product_id AS product_public_id, p.title, p.type, c.username AS creator_username
     FROM digital_product_purchases dp
     JOIN digital_products p ON p.id = dp.product_id
     JOIN creators c ON c.id = p.creator_id
     WHERE dp.purchase_id = $1`,
    [purchaseId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ...rowToPurchase(row),
    productPublicId: row.product_public_id,
    productTitle:    row.title,
    productType:     row.type,
    creatorUsername: row.creator_username,
  };
}

/**
 * The creator's shipping queue — every PHYSICAL order for this creator,
 * newest first, optionally filtered to one fulfillment_status. Powers
 * GET /api/products/manage/orders (routes/products.js), the only place a
 * creator can see the shipping address a fan entered at checkout.
 */
async function listOrdersForCreator(username, { status } = {}) {
  const { rows } = await pool.query(
    `SELECT dp.*, p.product_id AS product_public_id, p.title, p.cover_image_url
     FROM digital_product_purchases dp
     JOIN digital_products p ON p.id = dp.product_id
     JOIN creators c ON c.id = p.creator_id
     WHERE c.username = $1
       AND p.type = 'PHYSICAL'
       AND ($2::text IS NULL OR dp.fulfillment_status = $2)
     ORDER BY dp.created_at DESC`,
    [username, status || null]
  );
  return rows.map(row => ({
    ...rowToPurchase(row),
    productPublicId: row.product_public_id,
    productTitle:    row.title,
    coverImageUrl:   row.cover_image_url,
  }));
}

async function getPurchaseByDownloadToken(token) {
  const { rows } = await pool.query(
    `SELECT * FROM digital_product_purchases WHERE download_token = $1`,
    [token]
  );
  return rowToPurchase(rows[0]);
}

/**
 * Every PHYSICAL order still sitting in 'shipped' whose shipped_at is
 * older than `days` days ago — the auto-confirm safety net
 * (services/physicalOrderAutoConfirm.js). Protects a creator from a fan
 * who goes silent after their package arrives (never taps "I received
 * this", never disputes) by treating that silence as an implicit
 * confirmation once enough time has passed. Filtered in SQL, not pulled
 * in full and filtered here, same reasoning as
 * db.getMaturedHoldTransactions() — this runs on a recurring sweep for
 * the life of the process.
 */
async function getStaleShippedPurchases(days) {
  const { rows } = await pool.query(
    `SELECT dp.*, p.product_id AS product_public_id, p.title, c.username AS creator_username
     FROM digital_product_purchases dp
     JOIN digital_products p ON p.id = dp.product_id
     JOIN creators c ON c.id = p.creator_id
     WHERE p.type = 'PHYSICAL'
       AND dp.fulfillment_status = 'shipped'
       AND dp.shipped_at IS NOT NULL
       AND dp.shipped_at <= now() - ($1 || ' days')::interval`,
    [days]
  );
  return rows.map(row => ({
    ...rowToPurchase(row),
    productPublicId: row.product_public_id,
    productTitle:    row.title,
    creatorUsername: row.creator_username,
  }));
}

async function recordDownload(purchaseId) {
  await pool.query(
    `UPDATE digital_product_purchases
     SET download_count = download_count + 1, last_downloaded_at = now()
     WHERE purchase_id = $1`,
    [purchaseId]
  );
}

async function listPurchasesForFan(fanId) {
  const { rows } = await pool.query(
    `SELECT dp.purchase_id, dp.download_token, dp.created_at,
            dp.fulfillment_status, dp.tracking_carrier, dp.tracking_number,
            dp.shipped_at, dp.delivered_at, dp.creator_note, dp.delivery_pin,
            p.product_id, p.title, p.type, p.cover_image_url,
            c.username AS creator_username
     FROM digital_product_purchases dp
     JOIN digital_products p ON p.id = dp.product_id
     JOIN creators c ON c.id = p.creator_id
     WHERE dp.fan_id = $1
     ORDER BY dp.created_at DESC`,
    [fanId]
  );
  // camelCase the fulfillment columns for the frontend — everything else
  // on this row was already returned raw pre-existing behavior, left
  // untouched so public/fan-account.html's existing rendering doesn't break.
  return rows.map(row => ({
    ...row,
    fulfillmentStatus: row.type === 'PHYSICAL' ? row.fulfillment_status : null,
    trackingCarrier:   row.tracking_carrier || null,
    trackingNumber:    row.tracking_number || null,
    shippedAt:         row.shipped_at || null,
    deliveredAt:       row.delivered_at || null,
    creatorNote:       row.creator_note || null,
    // The fan is the ONE place this is ever shown — see
    // schema_delivery_pin_migration.sql. Only meaningful while the order
    // hasn't reached a terminal state yet; nulled out afterwards so a
    // fan's purchase history doesn't keep displaying a PIN that no longer
    // does anything.
    deliveryPin: (row.type === 'PHYSICAL' && row.fulfillment_status !== 'delivered' && row.fulfillment_status !== 'cancelled')
      ? (row.delivery_pin || null)
      : null,
  }));
}

module.exports = {
  createDigitalProduct,
  attachDigitalProductFile,
  getDigitalProduct,
  getDigitalProductByDbId,
  listDigitalProductsForCreator,
  listActiveDigitalProducts,
  updateDigitalProduct,
  deleteDigitalProduct,
  createDigitalProductPurchase,
  getPurchaseByDownloadToken,
  recordDownload,
  updatePurchaseFulfillment,
  getPurchaseByPurchaseId,
  listOrdersForCreator,
  getStaleShippedPurchases,
  listPurchasesForFan,
  updateWithdrawal,
  getCreator,
  findCreatorByEmail,
  findCreatorByWidgetToken,
  createCreator,
  saveCreator,
  setPayoutPin,
  setCreatorPassword,
  setCreatorEmail,
  setCreatorProfile,
  searchCreators,
  createCreatorPasswordReset,
  getActiveCreatorPasswordReset,
  incrementCreatorPasswordResetAttempts,
  consumeCreatorPasswordReset,
  createCreatorEmailVerification,
  getActiveCreatorEmailVerification,
  incrementCreatorEmailVerificationAttempts,
  consumeCreatorEmailVerification,
  markCreatorEmailVerified,
  setWidgetToken,
  setPayoutConfig,
  createPayoutOtp,
  getActivePayoutOtp,
  incrementPayoutOtpAttempts,
  consumePayoutOtp,
  expireStalePayoutOtps,
  listPayoutOtpActivity,
  adjustCreatorBalance,
  getAllCreators,

  addTransaction,
  updateTransaction,
  getTransaction,
  claimTransactionForDispute,
  claimTransactionForCredit,
  getTransactionByIdempotencyKey,
  getTransactionByProviderRef,
  listReconcilableTransactions,
  listPendingCryptoPayouts,
  listTransactionsForCreator,
  listTransactionsForCreatorSince,
  getAllTransactions,
  getMaturedHoldTransactions,
  getAtRiskWithdrawals,
  getSplitSiblings,

  // ── Co-streams (split-tip pairings) ─────────────────────────────────────────
  createCoStream,
  getCoStreamBySlug,
  acceptCoStream,
  revokeCoStream,
  listCoStreamsForCreator,

  // ── Payout retry queue ──────────────────────────────────────────────────────
  enqueuePayoutRetry,
  claimDuePayoutRetries,
  reclaimStuckPayoutRetries,
  bumpPayoutRetry,
  resolvePayoutRetry,
  getActivePayoutRetryForTransaction,
  listPendingPayoutRetries,

  generateWidgetToken,

  // Exposed for graceful shutdown in server.js
  pool,

  // ── Crypto ──────────────────────────────────────────────────────────────────
  creditCryptoSplitAndMarkTx,
  debitCreatorCrypto,
  refundCreatorCrypto,
  setCreatorCryptoAddress,
  removeCreatorCryptoAddress,
  getCreatorCryptoBalance,
  getPlatformTreasury,
  debitPlatformTreasury,
  refundPlatformTreasury,
  getTransactionByNowpaymentsId,

  // ── Crypto conversions ──────────────────────────────────────────────────────
  createPendingConversion,
  getConversion,
  updateConversionStatus,
  finalizeConversion,
  failConversionAndRefund,
  listConversionsForCreator,

  // ── Subscriptions (recurring tips) ────────────────────────────────────────────
  createSubscription,
  setSubscriptionCheckoutSession,
  getSubscriptionById,
  getSubscriptionByCheckoutSession,
  getSubscriptionByProviderId,
  activateSubscription,
  updateSubscriptionStatus,
  setSubscriptionCancelAtPeriodEnd,
  listActiveSubscriptionsForCreator,
  addSubscriptionCharge,
  listChargesForSubscription,

  // ── Tip goals ────────────────────────────────────────────────────────────────
  createGoal,
  getActiveGoal,
  incrementGoalProgress,
  cancelActiveGoal,
  listGoalsForCreator,

  // ── Leaderboard ──────────────────────────────────────────────────────────────
  getLeaderboard,

  // ── Fraud / velocity check ──────────────────────────────────────────────────
  recordFraudAttempt,
  countFraudAttemptsByIp,
  countFailedTransactionsByContact,
  countDistinctCreatorsByIp,
  countFraudAttemptsByContactForCreator,
  countDistinctCreatorsByContact,
  listFraudAttempts,
  getFraudAttemptSpikeStats,
  insertAdminAuditLog,
  listAdminAuditLog,

  // ── Admin users (per-admin login) ────────────────────────────────────────
  getAdminUserByUsername,
  listAdminUsers,
  createAdminUser,
  setAdminUserActive,
  setAdminUserRole,
  countActiveAdminsByRole,
  touchAdminUserLogin,
  setAdminUserPassword,
  createAdminPasswordReset,
  getActiveAdminPasswordReset,
  incrementAdminPasswordResetAttempts,
  consumeAdminPasswordReset,
  setPendingAdminTotpSecret,
  enableAdminTotp,
  disableAdminTotp,
  getAdminTotpConfig,
  consumeAdminBackupCodeAt,

  // ── Fan accounts ─────────────────────────────────────────────────────────
  findFanByEmail,
  getFanById,
  getFanCreditBalance,
  creditFanAccount,
  debitFanAccount,
  createFan,
  touchFanLogin,
  setFanDisplayName,
  markFanEmailVerified,
  setFanPassword,
  createFanPasswordReset,
  getActiveFanPasswordReset,
  incrementFanPasswordResetAttempts,
  consumeFanPasswordReset,
  createFanEmailVerification,
  getActiveFanEmailVerification,
  incrementFanEmailVerificationAttempts,
  consumeFanEmailVerification,
  linkFanGuestActivity,
  listTipsForFan,
  listSubscriptionsForFan,
  exportCreatorData,
  anonymizeCreatorAccount,
  exportFanData,
  anonymizeFanAccount,

  // ── KYC / identity verification ─────────────────────────────────────────────
  submitKyc,
  reviewKyc,
  listPendingKyc,
  getKycQueueStats,
  recordDojahCheck,
  recordDojahBiometricCheck,
  createWidgetKycReference,
  getStaleWidgetKycSessions,
  expireWidgetKycSession,
  getCreatorByWidgetReferenceId,
  recordWidgetKycResult,

  // ── Dispute / chargeback queue ───────────────────────────────────────────────
  insertDispute,
  restoreDisputeWin,
  listDisputes,
  getDisputeQueueStats,
  getAtRiskDisputes,
  getDispute,
  resolveDispute,
  listDisputesForCreator,

  claimRefund,
  failRefund,
  completeRefund,
  getRefund,
  listRefunds,
  getRefundQueueStats,

  // ── Scheduled / recurring payouts ────────────────────────────────────────────
  createPayoutSchedule,
  getPayoutScheduleForCreator,
  pausePayoutSchedule,
  resumePayoutSchedule,
  deletePayoutSchedule,
  listDueCadenceSchedules,
  listActiveThresholdSchedules,
  recordScheduleRun,

  // ── Outbound creator webhooks ────────────────────────────────────────────────
  upsertCreatorWebhook,
  getCreatorWebhook,
  getCreatorWebhookByUsername,
  rotateCreatorWebhookSecret,
  setCreatorWebhookEnabled,
  disableWebhookById,
  deleteCreatorWebhook,
  enqueueWebhookDelivery,
  listDueWebhookDeliveries,
  claimDueWebhookDeliveries,
  reclaimStuckWebhookDeliveries,
  markWebhookDeliveryResult,
  listRecentWebhookDeliveries,
  listRecentDeliveriesForWebhook,

  // ── Tax documentation ────────────────────────────────────────────────────────
  upsertTaxInfo,
  getTaxInfo,
  getAnnualEarningsForCreator,
  listCreatorsOverThresholdMissingTaxInfo,

  // ── Creator referrals ────────────────────────────────────────────────────────
  ensureReferralCode,
  getCreatorByReferralCode,
  recordReferralSignup,
  listReferralsForCreator,
  markReferralRewardGranted,
  getPendingUnrewardedReferrals,
  adminListReferrals,
  getReferralStats,

  // ── Push notifications ───────────────────────────────────────────────────────
  addPushSubscription,
  removePushSubscription,
  listPushSubscriptionsForCreator,

  // ── Creator 2FA (TOTP) ───────────────────────────────────────────────────────
  setPendingTotpSecret,
  enableTotp,
  disableTotp,
  getTotpConfig,
  consumeBackupCodeAt,

  // ── Creator API keys ─────────────────────────────────────────────────────────
  createApiKey,
  listApiKeysForCreator,
  getApiKeyByPrefix,
  touchApiKeyLastUsed,
  revokeApiKey,
  adminRevokeApiKey,

  // ── Livestream links ─────────────────────────────────────────────────────────
  upsertLivestreamLink,
  getLivestreamLinkForCreator,
  getLivestreamLinkByChannelId,
  setLivestreamLiveStatus,
  deleteLivestreamLink,

  // ── Weekly earnings digest ───────────────────────────────────────────────────
  listCreatorsDueForDigest,
  getEarningsForCreatorInRange,
  markDigestSent,

  // ── Admin risk dashboard ─────────────────────────────────────────────────────
  getAdminRiskDashboard,

  // ── Team / agency sub-accounts ───────────────────────────────────────────────
  createTeamInvite,
  getTeamMemberById,
  getTeamMemberByInviteLookup,
  getTeamMemberByEmail,
  acceptTeamInvite,
  listTeamMembersForCreator,
  setTeamMemberRole,
  revokeTeamMember,
  touchTeamMemberLastLogin,

  // ── In-app notification center ───────────────────────────────────────────────
  createNotification,
  listNotificationsForCreator,
  countUnreadNotifications,
  markNotificationRead,
  markAllNotificationsRead,

  // ── Fan follows ───────────────────────────────────────────────────────────────
  followCreator,
  unfollowCreator,
  isFollowingCreator,
  listFollowedCreatorsForFan,
  listFollowerFanIdsForCreator,
  countFollowers,

  // ── Fan in-app notification center ──────────────────────────────────────────
  createFanNotification,
  listNotificationsForFan,
  countUnreadFanNotifications,
  markFanNotificationRead,
  markAllFanNotificationsRead,

  // ── Fan push notifications ──────────────────────────────────────────────────
  addFanPushSubscription,
  removeFanPushSubscription,
  listPushSubscriptionsForFan,

  // ── Dispute creator/team response ────────────────────────────────────────────
  recordDisputeCreatorResponse,

  // ── Webhook delivery history / replay ────────────────────────────────────────
  recordWebhookDelivery,
  getWebhookDeliveryById,

  // ── Multi-platform livestream links ──────────────────────────────────────────
  listLivestreamLinksForCreator,
  listLivestreamLinksByPlatform,
  touchLivestreamPolled,

  // ── API key rate-limit tiers ─────────────────────────────────────────────────
  setApiKeyTier,
  getApiKeyById,
  listAllApiKeys,

  // ── Creator/fan messaging ─────────────────────────────────────────────────────
  hasFanTippedCreator,
  getOrCreateConversation,
  listMessagesForOrder,
  getConversationById,
  listConversationsForCreator,
  listConversationsForFan,
  listMessages,
  insertMessage,
  markConversationRead,
  setConversationBlocked,
  setConversationBlockedByFan,
  getMessageAttachment,
  countUnreadMessagesForCreator,
  insertMessageReport,
  listMessageReports,
  getMessageReport,
  resolveMessageReport,

  // ── Multistream relay: destinations + platform subscription ─────────────────
  addRelayDestination,
  listRelayDestinationsForCreator,
  getRelayDestinationById,
  updateRelayDestination,
  deleteRelayDestination,
  getRelayFanoutStatus,
  upsertPlatformSubscriptionCheckout,
  getPlatformSubscriptionByCreatorUsername,
  getPlatformSubscriptionByProviderId,
  activatePlatformSubscription,
  updatePlatformSubscriptionStatus,
  setPlatformSubscriptionCancelAtPeriodEnd,
};

// ═══════════════════════════════════════════════════════════════════════════
// Scheduled / recurring payouts — see schema_scheduled_payouts_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToSchedule(row) {
  if (!row) return null;
  return {
    scheduleId:          row.schedule_id,
    mode:                row.mode,
    cadence:             row.cadence,
    minAmount:           row.min_amount,
    active:               row.active,
    pausedReason:        row.paused_reason,
    nextRunAt:           row.next_run_at,
    lastRunAt:           row.last_run_at,
    lastStatus:          row.last_status,
    lastTransactionId:   row.last_transaction_id,
    consecutiveFailures: row.consecutive_failures,
    createdAt:           row.created_at,
    updatedAt:           row.updated_at,
  };
}

async function createPayoutSchedule(username, { scheduleId, mode, cadence, minAmount, nextRunAt }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot create schedule — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO payout_schedules (schedule_id, creator_id, mode, cadence, min_amount, next_run_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (creator_id) DO UPDATE SET
       schedule_id   = EXCLUDED.schedule_id,
       mode          = EXCLUDED.mode,
       cadence       = EXCLUDED.cadence,
       min_amount    = EXCLUDED.min_amount,
       next_run_at   = EXCLUDED.next_run_at,
       active        = true,
       paused_reason = NULL,
       consecutive_failures = 0,
       updated_at    = now()
     RETURNING *`,
    [scheduleId, creatorRow.rows[0].id, mode, cadence || null, minAmount || null, nextRunAt || null]
  );
  return rowToSchedule(rows[0]);
}

async function getPayoutScheduleForCreator(username) {
  const { rows } = await pool.query(
    `SELECT s.* FROM payout_schedules s
     JOIN creators c ON c.id = s.creator_id
     WHERE c.username = $1`,
    [username]
  );
  return rowToSchedule(rows[0]);
}

async function pausePayoutSchedule(username, reason) {
  const { rows } = await pool.query(
    `UPDATE payout_schedules s SET active = false, paused_reason = $2, updated_at = now()
     FROM creators c WHERE c.id = s.creator_id AND c.username = $1
     RETURNING s.*`,
    [username, reason || 'Paused by creator.']
  );
  return rowToSchedule(rows[0]);
}

async function resumePayoutSchedule(username) {
  const { rows } = await pool.query(
    `UPDATE payout_schedules s SET active = true, paused_reason = NULL, consecutive_failures = 0, updated_at = now()
     FROM creators c WHERE c.id = s.creator_id AND c.username = $1
     RETURNING s.*`,
    [username]
  );
  return rowToSchedule(rows[0]);
}

async function deletePayoutSchedule(username) {
  const { rows } = await pool.query(
    `DELETE FROM payout_schedules s USING creators c
     WHERE c.id = s.creator_id AND c.username = $1
     RETURNING s.*`,
    [username]
  );
  return rowToSchedule(rows[0]);
}

// Returns [{ scheduleRow..., username, country, currency, balance, payoutHandle, payoutMethod, payoutBankCode, kycStatus }]
// joined against creators — the scheduler needs the full creator record to
// actually run a withdrawal, not just the schedule row.
async function listDueCadenceSchedules(asOf = new Date()) {
  const { rows } = await pool.query(
    `SELECT s.*, c.username, c.country, c.currency, c.balance, c.payout_handle,
            c.payout_method, c.payout_bank_code, c.email
     FROM payout_schedules s
     JOIN creators c ON c.id = s.creator_id
     WHERE s.active = true AND s.mode = 'cadence' AND s.next_run_at <= $1`,
    [asOf]
  );
  return rows;
}

async function listActiveThresholdSchedules() {
  const { rows } = await pool.query(
    `SELECT s.*, c.username, c.country, c.currency, c.balance, c.payout_handle,
            c.payout_method, c.payout_bank_code, c.email
     FROM payout_schedules s
     JOIN creators c ON c.id = s.creator_id
     WHERE s.active = true AND s.mode = 'threshold'`
  );
  return rows;
}

async function recordScheduleRun(scheduleId, { status, transactionId, nextRunAt, consecutiveFailures, autoPause }) {
  const { rows } = await pool.query(
    `UPDATE payout_schedules SET
       last_status          = $2,
       last_transaction_id  = COALESCE($3, last_transaction_id),
       last_run_at          = now(),
       next_run_at          = COALESCE($4, next_run_at),
       consecutive_failures = $5,
       active                = CASE WHEN $6 THEN false ELSE active END,
       paused_reason        = CASE WHEN $6 THEN 'Auto-paused after repeated failures — reconfigure your payout method and resume.' ELSE paused_reason END,
       updated_at           = now()
     WHERE schedule_id = $1
     RETURNING *`,
    [scheduleId, status, transactionId || null, nextRunAt || null, consecutiveFailures || 0, !!autoPause]
  );
  return rowToSchedule(rows[0]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Outbound creator webhooks — see schema_creator_webhooks_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToWebhookConfig(row) {
  if (!row) return null;
  return {
    id:            row.id,
    url:           row.url,
    secret:        row.secret,
    events:        row.events,
    enabled:       row.enabled,
    disabledReason: row.disabled_reason,
    consecutiveFailures: row.consecutive_failures,
    createdAt:     row.created_at,
    updatedAt:     row.updated_at,
  };
}

async function upsertCreatorWebhook(username, { url, secret, events }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot configure webhook — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO creator_webhooks (creator_id, url, secret, events, enabled)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (creator_id) DO UPDATE SET
       url = EXCLUDED.url, secret = EXCLUDED.secret, events = EXCLUDED.events,
       enabled = true, disabled_reason = NULL, consecutive_failures = 0, updated_at = now()
     RETURNING *`,
    [creatorRow.rows[0].id, url, secret, events]
  );
  return rowToWebhookConfig(rows[0]);
}

async function getCreatorWebhook(username) {
  const { rows } = await pool.query(
    `SELECT w.* FROM creator_webhooks w JOIN creators c ON c.id = w.creator_id WHERE c.username = $1`,
    [username]
  );
  return rowToWebhookConfig(rows[0]);
}

// Used by the dispatch path (tip.received / goal.completed events), which
// already has the creator's username on hand and needs the config + secret
// in one query rather than round-tripping through the creator id.
async function getCreatorWebhookByUsername(username) {
  return getCreatorWebhook(username);
}

async function rotateCreatorWebhookSecret(username, newSecret) {
  const { rows } = await pool.query(
    `UPDATE creator_webhooks w SET secret = $2, updated_at = now()
     FROM creators c WHERE c.id = w.creator_id AND c.username = $1
     RETURNING w.*`,
    [username, newSecret]
  );
  return rowToWebhookConfig(rows[0]);
}

async function setCreatorWebhookEnabled(username, enabled, reason) {
  const { rows } = await pool.query(
    `UPDATE creator_webhooks w SET enabled = $2, disabled_reason = $3,
       consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures END, updated_at = now()
     FROM creators c WHERE c.id = w.creator_id AND c.username = $1
     RETURNING w.*`,
    [username, enabled, reason || null]
  );
  return rowToWebhookConfig(rows[0]);
}

async function disableWebhookById(webhookId, reason) {
  const { rows } = await pool.query(
    `UPDATE creator_webhooks SET enabled = false, disabled_reason = $2, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [webhookId, reason]
  );
  return rowToWebhookConfig(rows[0]);
}

async function deleteCreatorWebhook(username) {
  const { rows } = await pool.query(
    `DELETE FROM creator_webhooks w USING creators c
     WHERE c.id = w.creator_id AND c.username = $1
     RETURNING w.*`,
    [username]
  );
  return rowToWebhookConfig(rows[0]);
}

function rowToDelivery(row) {
  if (!row) return null;
  return {
    id:            row.id,
    webhookId:     row.webhook_id,
    eventType:     row.event_type,
    payload:       row.payload,
    attemptCount:  row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    status:        row.status,
    lastError:     row.last_error,
    createdAt:     row.created_at,
  };
}

async function enqueueWebhookDelivery({ webhookId, eventType, payload, nextAttemptAt }) {
  const { rows } = await pool.query(
    `INSERT INTO webhook_delivery_queue (webhook_id, event_type, payload, next_attempt_at, status)
     VALUES ($1, $2, $3, $4, 'pending') RETURNING *`,
    [webhookId, eventType, JSON.stringify(payload), nextAttemptAt || new Date()]
  );
  return rowToDelivery(rows[0]);
}

async function listDueWebhookDeliveries(asOf = new Date(), limit = 50) {
  const { rows } = await pool.query(
    `SELECT q.*, w.url, w.secret, w.enabled, w.creator_id
     FROM webhook_delivery_queue q
     JOIN creator_webhooks w ON w.id = q.webhook_id
     WHERE q.status = 'pending' AND q.next_attempt_at <= $1
     ORDER BY q.next_attempt_at ASC LIMIT $2`,
    [asOf, limit]
  );
  return rows;
}

/**
 * Atomically claims every due, still-pending delivery, oldest first — this
 * is what services/webhookDeliveryQueue.js polls on its schedule, and is
 * to webhook deliveries what claimDuePayoutRetries() is to payout retries.
 *
 * Uses `FOR UPDATE SKIP LOCKED` inside the UPDATE's subquery: if a second
 * server instance's scheduler runs this same query at the same moment,
 * Postgres guarantees each row can only be claimed (flipped to
 * 'processing') by one of them — the other instance's query simply skips
 * rows already locked by the first. Without this, listDueWebhookDeliveries()
 * (a plain SELECT, kept above for read-only/debug callers) let two
 * instances both grab the same row and both fire the same outbound HTTP
 * webhook at the creator's endpoint — a real, externally-visible
 * duplicate, not just an internal double-write.
 *
 * Callers MUST resolve every returned row (via markWebhookDeliveryResult)
 * — a row left 'processing' forever would never be picked up again until
 * reclaimStuckWebhookDeliveries() sweeps it back to 'pending'.
 *
 * Returns rows in the same raw shape listDueWebhookDeliveries() did
 * (creator_webhooks' url/secret/enabled/creator_id joined in) since
 * services/webhookDeliveryQueue.js's processOneDelivery() reads those
 * fields directly off the row.
 */
async function claimDueWebhookDeliveries(limit = 50) {
  const { rows: claimed } = await pool.query(
    `UPDATE webhook_delivery_queue
     SET status = 'processing', updated_at = now()
     WHERE id IN (
       SELECT id FROM webhook_delivery_queue
       WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY next_attempt_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [limit]
  );
  if (claimed.length === 0) return [];

  const { rows: webhooks } = await pool.query(
    `SELECT id, url, secret, enabled, creator_id FROM creator_webhooks WHERE id = ANY($1::uuid[])`,
    [claimed.map(row => row.webhook_id)]
  );
  const webhooksById = new Map(webhooks.map(w => [w.id, w]));

  return claimed.map(row => {
    const webhook = webhooksById.get(row.webhook_id) || {};
    return { ...row, url: webhook.url, secret: webhook.secret, enabled: webhook.enabled, creator_id: webhook.creator_id };
  });
}

/**
 * If a process dies mid-delivery (crash, OOM kill, forced deploy) between
 * claiming a row and resolving it, that row is stuck in 'processing'
 * forever — claimDueWebhookDeliveries() will never pick it up again since
 * it only looks at 'pending' rows. This reclaims anything that's been
 * "processing" far longer than any real delivery attempt should take and
 * puts it back in the pending pool. Mirrors reclaimStuckPayoutRetries()
 * exactly. Returns the number of rows reclaimed.
 */
async function reclaimStuckWebhookDeliveries(stuckMinutes = 15) {
  const { rows } = await pool.query(
    `UPDATE webhook_delivery_queue
     SET status = 'pending', updated_at = now()
     WHERE status = 'processing' AND updated_at < now() - ($1 || ' minutes')::interval
     RETURNING id`,
    [stuckMinutes]
  );
  return rows.length;
}

async function markWebhookDeliveryResult(deliveryId, { status, attemptCount, nextAttemptAt, lastError }) {
  const { rows } = await pool.query(
    `UPDATE webhook_delivery_queue SET status = $2, attempt_count = $3,
       next_attempt_at = $4, last_error = $5, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [deliveryId, status, attemptCount, nextAttemptAt || null, lastError || null]
  );
  return rowToDelivery(rows[0]);
}

async function listRecentDeliveriesForWebhook(webhookId, limit = 20) {
  const { rows } = await pool.query(
    `SELECT status FROM webhook_delivery_queue WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [webhookId, limit]
  );
  return rows;
}

async function listRecentWebhookDeliveries(username, limit = 20) {
  const { rows } = await pool.query(
    `SELECT q.id, q.event_type, q.status, q.attempt_count, q.last_error, q.created_at, q.replayed_from
     FROM webhook_delivery_queue q
     JOIN creator_webhooks w ON w.id = q.webhook_id
     JOIN creators c ON c.id = w.creator_id
     WHERE c.username = $1
     ORDER BY q.created_at DESC LIMIT $2`,
    [username, limit]
  );
  return rows;
}

// Records a delivery attempt's outcome directly — used for BOTH a
// successful immediate delivery (status='delivered') and a replay
// (services/creatorWebhooks.js#replayDelivery), unlike enqueueWebhookDelivery
// above which always inserts status='pending' for the retry scheduler to
// pick up later. Before this, only failed-then-queued deliveries left any
// row at all — see schema_webhook_replay_migration.sql for why that made
// the delivery history incomplete.
async function recordWebhookDelivery({ webhookId, eventType, payload, status, attemptCount, lastError, replayedFrom }) {
  const { rows } = await pool.query(
    `INSERT INTO webhook_delivery_queue (webhook_id, event_type, payload, status, attempt_count, last_error, next_attempt_at, replayed_from)
     VALUES ($1, $2, $3, $4, $5, $6, now(), $7) RETURNING *`,
    [webhookId, eventType, JSON.stringify(payload), status, attemptCount || 1, lastError || null, replayedFrom || null]
  );
  return rowToDelivery(rows[0]);
}

// Ownership-scoped fetch for the replay endpoint — a creator may only ever
// replay a delivery that belongs to their own webhook config.
async function getWebhookDeliveryById(username, deliveryId) {
  const { rows } = await pool.query(
    `SELECT q.*, w.url, w.secret, w.enabled FROM webhook_delivery_queue q
     JOIN creator_webhooks w ON w.id = q.webhook_id
     JOIN creators c ON c.id = w.creator_id
     WHERE c.username = $1 AND q.id = $2`,
    [username, deliveryId]
  );
  return rows[0] || null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Tax documentation — see schema_tax_docs_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToTaxInfo(row) {
  if (!row) return null;
  return {
    legalName:     row.legal_name,
    taxCountry:    row.tax_country,
    formType:      row.form_type,
    taxIdLast4:    row.tax_id_last4,
    status:        row.status,
    submittedAt:   row.submitted_at,
  };
}

// Only the last 4 digits of a submitted tax ID are ever persisted — this is
// a self-reported compliance record, not a KYC document vault, and storing
// full TINs/SSNs would need a much higher security bar than this table has.
async function upsertTaxInfo(username, { legalName, taxCountry, formType, taxIdLast4 }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot submit tax info — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO creator_tax_info (creator_id, legal_name, tax_country, form_type, tax_id_last4, status, submitted_at)
     VALUES ($1, $2, $3, $4, $5, 'submitted', now())
     ON CONFLICT (creator_id) DO UPDATE SET
       legal_name = EXCLUDED.legal_name, tax_country = EXCLUDED.tax_country,
       form_type = EXCLUDED.form_type, tax_id_last4 = EXCLUDED.tax_id_last4,
       status = 'submitted', submitted_at = now()
     RETURNING *`,
    [creatorRow.rows[0].id, legalName, taxCountry, formType, taxIdLast4]
  );
  return rowToTaxInfo(rows[0]);
}

async function getTaxInfo(username) {
  const { rows } = await pool.query(
    `SELECT t.* FROM creator_tax_info t JOIN creators c ON c.id = t.creator_id WHERE c.username = $1`,
    [username]
  );
  return rowToTaxInfo(rows[0]);
}

// Sums a creator's own share (creator_receives) of completed tips in a
// given calendar year — this is earnings the creator actually received,
// which is what a tax summary needs, not gross tip volume.
async function getAnnualEarningsForCreator(username, year) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(creator_receives), 0) AS total_earnings,
            COUNT(*) AS tip_count, MIN(currency) AS currency
     FROM transactions t JOIN creators c ON c.id = t.creator_id
     WHERE c.username = $1 AND t.type = 'tip' AND t.status = 'completed'
       AND EXTRACT(YEAR FROM t.created_at) = $2`,
    [username, year]
  );
  return {
    year,
    totalEarnings: rows[0].total_earnings,
    tipCount:      Number(rows[0].tip_count),
    currency:      rows[0].currency,
  };
}

// Admin compliance view: creators who earned over `thresholdAmount` in
// `year` (their own ledger currency — a rough proxy, not a currency-exact
// legal threshold check) but never submitted tax info. Flag-only; nothing
// here blocks a payout.
async function listCreatorsOverThresholdMissingTaxInfo(year, thresholdAmount) {
  const { rows } = await pool.query(
    `SELECT c.username, c.email, SUM(t.creator_receives) AS total_earnings
     FROM transactions t
     JOIN creators c ON c.id = t.creator_id
     LEFT JOIN creator_tax_info ti ON ti.creator_id = c.id
     WHERE t.type = 'tip' AND t.status = 'completed'
       AND EXTRACT(YEAR FROM t.created_at) = $1
       AND ti.creator_id IS NULL
     GROUP BY c.username, c.email
     HAVING SUM(t.creator_receives) >= $2
     ORDER BY total_earnings DESC`,
    [year, thresholdAmount]
  );
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════════
// Creator referrals — see schema_referrals_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

// Lazily assigns a referral code the first time it's needed (e.g. first
// GET /api/referrals/me) rather than backfilling every existing creator at
// migration time.
async function ensureReferralCode(username, generateCode) {
  const { rows } = await pool.query('SELECT referral_code FROM creators WHERE username = $1', [username]);
  if (!rows[0]) throw new Error(`Creator @${username} not found.`);
  if (rows[0].referral_code) return rows[0].referral_code;

  // Small retry loop in case of a random collision — extremely unlikely
  // given generateCode()'s keyspace, but the code column is UNIQUE so a
  // collision would otherwise throw.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    try {
      const { rows: updated } = await pool.query(
        `UPDATE creators SET referral_code = $2 WHERE username = $1 RETURNING referral_code`,
        [username, code]
      );
      return updated[0].referral_code;
    } catch (err) {
      if (err.code === '23505') continue; // collision — try another code
      throw err;
    }
  }
  throw new Error('Could not assign a unique referral code — please retry.');
}

async function getCreatorByReferralCode(code) {
  const { rows } = await pool.query('SELECT username FROM creators WHERE referral_code = $1', [code]);
  return rows[0] ? rows[0].username : null;
}

async function recordReferralSignup(referrerUsername, referredUsername) {
  const { rows } = await pool.query(
    `INSERT INTO creator_referrals (referrer_creator_id, referred_creator_id, status)
     SELECT r.id, d.id, 'pending'
     FROM creators r, creators d
     WHERE r.username = $1 AND d.username = $2
     ON CONFLICT (referred_creator_id) DO NOTHING
     RETURNING *`,
    [referrerUsername, referredUsername]
  );
  return rows[0] || null;
}

async function listReferralsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT d.username AS referred_username, r.status, r.reward_granted, r.created_at
     FROM creator_referrals r
     JOIN creators ref ON ref.id = r.referrer_creator_id
     JOIN creators d   ON d.id = r.referred_creator_id
     WHERE ref.username = $1
     ORDER BY r.created_at DESC`,
    [username]
  );
  return rows;
}

// Referrals become reward-eligible once the referred creator has completed
// their first real payout (proof they're an active, real creator, not a
// throwaway signup) and haven't been rewarded yet.
async function getPendingUnrewardedReferrals() {
  const { rows } = await pool.query(
    `SELECT r.id, ref.username AS referrer_username, ref.currency AS referrer_currency, d.username AS referred_username
     FROM creator_referrals r
     JOIN creators ref ON ref.id = r.referrer_creator_id
     JOIN creators d   ON d.id = r.referred_creator_id
     WHERE r.reward_granted = false
       AND EXISTS (
         SELECT 1 FROM transactions t
         WHERE t.creator_id = d.id AND t.type = 'withdrawal' AND t.status IN ('success', 'completed')
       )`
  );
  return rows;
}

async function markReferralRewardGranted(referralId) {
  const { rows } = await pool.query(
    `UPDATE creator_referrals SET reward_granted = true, rewarded_at = now(), status = 'rewarded'
     WHERE id = $1 RETURNING *`,
    [referralId]
  );
  return rows[0] || null;
}

// Admin-facing view of all referral activity, newest first. Mirrors the
// filter/limit shape of listDisputes/listRefunds so routes/admin.js can
// treat it the same way. Includes both usernames plus the payout-completion
// check inline (has_qualifying_payout) so the dashboard can distinguish
// "pending, not yet eligible" from "pending, eligible, waiting on next sweep".
async function adminListReferrals({ status, limit = 200 } = {}) {
  const ALLOWED = new Set(['pending', 'rewarded']);
  const params = [];
  let where = '';
  if (status && ALLOWED.has(status)) {
    params.push(status);
    where = `WHERE r.status = $${params.length}`;
  }
  params.push(limit);

  const { rows } = await pool.query(
    `SELECT r.id, ref.username AS referrer_username, d.username AS referred_username,
            r.status, r.reward_granted, r.created_at, r.rewarded_at,
            EXISTS (
              SELECT 1 FROM transactions t
              WHERE t.creator_id = d.id AND t.type = 'withdrawal' AND t.status IN ('success', 'completed')
            ) AS has_qualifying_payout
     FROM creator_referrals r
     JOIN creators ref ON ref.id = r.referrer_creator_id
     JOIN creators d   ON d.id = r.referred_creator_id
     ${where}
     ORDER BY r.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows;
}

// Summary counts for the admin referrals dashboard header.
async function getReferralStats() {
  const { rows } = await pool.query(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE reward_granted) AS rewarded,
       COUNT(*) FILTER (WHERE NOT reward_granted) AS pending
     FROM creator_referrals`
  );
  return {
    total: Number(rows[0].total),
    rewarded: Number(rows[0].rewarded),
    pending: Number(rows[0].pending),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Push notifications — see schema_push_subscriptions_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

async function addPushSubscription(username, { endpoint, p256dh, auth }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot subscribe — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO push_subscriptions (creator_id, endpoint, p256dh, auth)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
     RETURNING *`,
    [creatorRow.rows[0].id, endpoint, p256dh, auth]
  );
  return rows[0];
}

async function removePushSubscription(endpoint) {
  await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
}

async function listPushSubscriptionsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT p.endpoint, p.p256dh, p.auth FROM push_subscriptions p
     JOIN creators c ON c.id = p.creator_id WHERE c.username = $1`,
    [username]
  );
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════════
// Fan push notifications — schema_fan_push_subscriptions_migration.sql
// ═══════════════════════════════════════════════════════════════════════════
// Direct mirror of the creator push-subscription functions just above,
// against fan_push_subscriptions/fan_id instead of push_subscriptions/creator_id.

async function addFanPushSubscription(fanId, { endpoint, p256dh, auth }) {
  const { rows } = await pool.query(
    `INSERT INTO fan_push_subscriptions (fan_id, endpoint, p256dh, auth)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
     RETURNING *`,
    [fanId, endpoint, p256dh, auth]
  );
  return rows[0];
}

async function removeFanPushSubscription(endpoint) {
  await pool.query('DELETE FROM fan_push_subscriptions WHERE endpoint = $1', [endpoint]);
}

async function listPushSubscriptionsForFan(fanId) {
  const { rows } = await pool.query(
    `SELECT endpoint, p256dh, auth FROM fan_push_subscriptions WHERE fan_id = $1`,
    [fanId]
  );
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════════
// Creator two-factor authentication (TOTP) — schema_creator_2fa_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

// Stores the secret but does NOT enable 2FA yet — enableTotp() below does
// that once the creator has proven they can generate a valid code.
async function setPendingTotpSecret(username, secret) {
  await pool.query('UPDATE creators SET totp_secret = $2 WHERE username = $1', [username, secret]);
}

async function enableTotp(username, hashedBackupCodes) {
  const { rows } = await pool.query(
    `UPDATE creators SET totp_enabled = true, totp_backup_codes = $2
     WHERE username = $1 RETURNING totp_enabled`,
    [username, hashedBackupCodes]
  );
  return rows[0] || null;
}

async function disableTotp(username) {
  await pool.query(
    `UPDATE creators SET totp_enabled = false, totp_secret = NULL, totp_backup_codes = ARRAY[]::TEXT[]
     WHERE username = $1`,
    [username]
  );
}

async function getTotpConfig(username) {
  const { rows } = await pool.query(
    'SELECT totp_secret, totp_enabled, totp_backup_codes FROM creators WHERE username = $1',
    [username]
  );
  if (!rows[0]) return null;
  return {
    secret:      rows[0].totp_secret,
    enabled:     rows[0].totp_enabled,
    backupCodes: rows[0].totp_backup_codes || [],
  };
}

// Removes one backup code (by its already-matched array index) after it's
// been used to log in — a backup code is single-use.
async function consumeBackupCodeAt(username, index) {
  const { rows } = await pool.query(
    `UPDATE creators SET totp_backup_codes = totp_backup_codes[1:$2] || totp_backup_codes[$2+2:]
     WHERE username = $1 RETURNING totp_backup_codes`,
    [username, index]
  );
  return rows[0] ? rows[0].totp_backup_codes : [];
}

// ═══════════════════════════════════════════════════════════════════════════
// Admin two-factor authentication (TOTP) — schema_admin_2fa_migration.sql
// Direct mirror of the creator TOTP functions immediately above, applied
// to admin_users instead of creators — same setup/verify/enable shape,
// same reasoning throughout services/twoFactor.js.
// ═══════════════════════════════════════════════════════════════════════════

async function setPendingAdminTotpSecret(username, secret) {
  await pool.query(
    'UPDATE admin_users SET totp_secret = $2 WHERE username = $1',
    [String(username).toLowerCase().trim(), secret]
  );
}

async function enableAdminTotp(username, hashedBackupCodes) {
  const { rows } = await pool.query(
    `UPDATE admin_users SET totp_enabled = true, totp_backup_codes = $2
     WHERE username = $1 RETURNING totp_enabled`,
    [String(username).toLowerCase().trim(), hashedBackupCodes]
  );
  return rows[0] || null;
}

async function disableAdminTotp(username) {
  await pool.query(
    `UPDATE admin_users SET totp_enabled = false, totp_secret = NULL, totp_backup_codes = ARRAY[]::TEXT[]
     WHERE username = $1`,
    [String(username).toLowerCase().trim()]
  );
}

async function getAdminTotpConfig(username) {
  const { rows } = await pool.query(
    'SELECT totp_secret, totp_enabled, totp_backup_codes FROM admin_users WHERE username = $1',
    [String(username).toLowerCase().trim()]
  );
  if (!rows[0]) return null;
  return {
    secret:      rows[0].totp_secret,
    enabled:     rows[0].totp_enabled,
    backupCodes: rows[0].totp_backup_codes || [],
  };
}

// Removes one admin backup code (by its already-matched array index) after
// it's been used to log in — same 1-indexed Postgres-array slicing as
// consumeBackupCodeAt() above.
async function consumeAdminBackupCodeAt(username, index) {
  const { rows } = await pool.query(
    `UPDATE admin_users SET totp_backup_codes = totp_backup_codes[1:$2] || totp_backup_codes[$2+2:]
     WHERE username = $1 RETURNING totp_backup_codes`,
    [String(username).toLowerCase().trim(), index]
  );
  return rows[0] ? rows[0].totp_backup_codes : [];
}

// ═══════════════════════════════════════════════════════════════════════════
// Creator API keys — schema_api_keys_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToApiKey(row) {
  if (!row) return null;
  return {
    id:          row.id,
    keyPrefix:   row.key_prefix,
    label:       row.label,
    scopes:      row.scopes,
    tier:        row.tier,
    lastUsedAt:  row.last_used_at,
    createdAt:   row.created_at,
    revokedAt:   row.revoked_at,
  };
}

async function createApiKey(username, { keyPrefix, keyHash, label, scopes }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot create API key — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO creator_api_keys (creator_id, key_prefix, key_hash, label, scopes)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [creatorRow.rows[0].id, keyPrefix, keyHash, label || null, scopes]
  );
  return rowToApiKey(rows[0]);
}

async function listApiKeysForCreator(username) {
  const { rows } = await pool.query(
    `SELECT k.* FROM creator_api_keys k JOIN creators c ON c.id = k.creator_id
     WHERE c.username = $1 ORDER BY k.created_at DESC`,
    [username]
  );
  return rows.map(rowToApiKey);
}

// Looked up by prefix (indexed, not secret) at request time — the caller
// then bcrypt-verifies the full presented key against key_hash. Also
// returns the owning creator's username and current balance/currency so
// routes/publicApi.js doesn't need a second query per request.
async function getApiKeyByPrefix(keyPrefix) {
  const { rows } = await pool.query(
    `SELECT k.*, c.username, c.balance, c.currency FROM creator_api_keys k
     JOIN creators c ON c.id = k.creator_id
     WHERE k.key_prefix = $1 AND k.revoked_at IS NULL`,
    [keyPrefix]
  );
  return rows[0] || null;
}

async function touchApiKeyLastUsed(id) {
  await pool.query('UPDATE creator_api_keys SET last_used_at = now() WHERE id = $1', [id]).catch(() => {});
}

async function revokeApiKey(username, id) {
  const { rows } = await pool.query(
    `UPDATE creator_api_keys k SET revoked_at = now()
     FROM creators c WHERE c.id = k.creator_id AND c.username = $1 AND k.id = $2 AND k.revoked_at IS NULL
     RETURNING k.*`,
    [username, id]
  );
  return rowToApiKey(rows[0]);
}

// Admin variant of revokeApiKey — revokes by id alone, not scoped to a
// particular creator's username, since an admin working from the
// cross-creator /api/admin/api-keys list (listAllApiKeys() above) has the
// id but has no reason to separately know/pass the owning creator's
// username the way the creator's own self-serve route (routes/apiKeys.js)
// does.
async function adminRevokeApiKey(id) {
  const { rows } = await pool.query(
    `UPDATE creator_api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING *`,
    [id]
  );
  return rowToApiKey(rows[0]);
}

async function setApiKeyTier(id, tier) {
  const { rows } = await pool.query(
    `UPDATE creator_api_keys SET tier = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING *`,
    [id, tier]
  );
  return rowToApiKey(rows[0]);
}

async function getApiKeyById(id) {
  const { rows } = await pool.query(
    `SELECT k.*, c.username FROM creator_api_keys k JOIN creators c ON c.id = k.creator_id WHERE k.id = $1`,
    [id]
  );
  return rows[0] || null;
}

// Admin-wide view across every creator's keys — unlike listApiKeysForCreator
// (scoped to one creator, used by the creator's own dashboard), this backs
// GET /api/admin/api-keys so an admin can find a key's id to pass to
// POST /api/admin/api-keys/:id/tier without a database console.
// ?status=active|revoked|all — defaults to 'active', same convention as
// listDisputes()/listMessageReports().
async function listAllApiKeys({ status = 'active', limit = 200 } = {}) {
  const clauses = [];
  if (status === 'active') clauses.push('k.revoked_at IS NULL');
  else if (status === 'revoked') clauses.push('k.revoked_at IS NOT NULL');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT k.*, c.username AS creator_username
     FROM creator_api_keys k
     JOIN creators c ON c.id = k.creator_id
     ${where}
     ORDER BY k.created_at DESC
     LIMIT $1`,
    [limit]
  );
  return rows.map(row => ({ ...rowToApiKey(row), creatorUsername: row.creator_username }));
}

// ═══════════════════════════════════════════════════════════════════════════
// Team / agency sub-accounts — schema_team_members_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToTeamMember(row) {
  if (!row) return null;
  return {
    id:              row.id,
    creatorId:       row.creator_id,
    creatorUsername: row.creator_username || undefined,
    email:           row.email,
    role:            row.role,
    status:          row.status,
    invitedBy:       row.invited_by,
    lastLoginAt:     row.last_login_at,
    activatedAt:     row.activated_at,
    revokedAt:       row.revoked_at,
    createdAt:       row.created_at,
  };
}

// Creates a fresh invite, or re-invites an existing invited/revoked row for
// the same (creator, email) pair — the unique index on
// (creator_id, lower(email)) makes this an upsert rather than risking a
// duplicate-row error on a second invite to the same address. An already
// *active* member can't be re-invited this way (see routes/team.js, which
// checks status before calling this).
async function createTeamInvite(creatorUsername, { email, role, inviteTokenHash, inviteExpiresAt, invitedBy }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [creatorUsername]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot invite team member — creator @${creatorUsername} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO team_members (creator_id, email, role, status, invite_token_hash, invite_expires_at, invited_by)
     VALUES ($1, $2, $3, 'invited', $4, $5, $6)
     ON CONFLICT (creator_id, lower(email)) DO UPDATE SET
       role = EXCLUDED.role, status = 'invited', invite_token_hash = EXCLUDED.invite_token_hash,
       invite_expires_at = EXCLUDED.invite_expires_at, invited_by = EXCLUDED.invited_by,
       password_hash = NULL, activated_at = NULL, revoked_at = NULL, updated_at = now()
     RETURNING *`,
    [creatorRow.rows[0].id, email.toLowerCase(), role, inviteTokenHash, inviteExpiresAt, invitedBy]
  );
  return rowToTeamMember(rows[0]);
}

async function getTeamMemberById(id) {
  const { rows } = await pool.query(
    `SELECT tm.*, c.username AS creator_username FROM team_members tm
     JOIN creators c ON c.id = tm.creator_id WHERE tm.id = $1`,
    [id]
  );
  return rowToTeamMember(rows[0]);
}

// Returns the raw row (including invite_token_hash) for the accept-invite
// flow, which needs to bcrypt-compare the presented token against it —
// rowToTeamMember() deliberately omits sensitive hash fields from the
// shape everything else uses.
async function getTeamMemberByInviteLookup(email, creatorUsername) {
  const { rows } = await pool.query(
    `SELECT tm.* FROM team_members tm
     JOIN creators c ON c.id = tm.creator_id
     WHERE lower(tm.email) = lower($1) AND c.username = $2 AND tm.status = 'invited'`,
    [email, creatorUsername]
  );
  return rows[0] || null;
}

// Used by POST /api/team/login — a team member's email is only unique per
// owner, not globally, so login needs the owner's username too.
async function getTeamMemberByEmail(email, creatorUsername) {
  const { rows } = await pool.query(
    `SELECT tm.*, c.username AS creator_username FROM team_members tm
     JOIN creators c ON c.id = tm.creator_id
     WHERE lower(tm.email) = lower($1) AND c.username = $2`,
    [email, creatorUsername]
  );
  return rows[0] ? { ...rowToTeamMember(rows[0]), passwordHash: rows[0].password_hash } : null;
}

async function acceptTeamInvite(id, passwordHash) {
  const { rows } = await pool.query(
    `UPDATE team_members SET password_hash = $2, status = 'active', activated_at = now(),
       invite_token_hash = NULL, invite_expires_at = NULL, updated_at = now()
     WHERE id = $1 AND status = 'invited'
     RETURNING *, (SELECT username FROM creators WHERE id = team_members.creator_id) AS creator_username`,
    [id, passwordHash]
  );
  return rowToTeamMember(rows[0]);
}

async function listTeamMembersForCreator(creatorUsername) {
  const { rows } = await pool.query(
    `SELECT tm.* FROM team_members tm
     JOIN creators c ON c.id = tm.creator_id
     WHERE c.username = $1 ORDER BY tm.created_at DESC`,
    [creatorUsername]
  );
  return rows.map(rowToTeamMember);
}

async function setTeamMemberRole(creatorUsername, id, role) {
  const { rows } = await pool.query(
    `UPDATE team_members tm SET role = $3, updated_at = now()
     FROM creators c WHERE c.id = tm.creator_id AND c.username = $1 AND tm.id = $2
     RETURNING tm.*`,
    [creatorUsername, id, role]
  );
  return rowToTeamMember(rows[0]);
}

async function revokeTeamMember(creatorUsername, id) {
  const { rows } = await pool.query(
    `UPDATE team_members tm SET status = 'revoked', revoked_at = now(), updated_at = now()
     FROM creators c WHERE c.id = tm.creator_id AND c.username = $1 AND tm.id = $2 AND tm.status != 'revoked'
     RETURNING tm.*`,
    [creatorUsername, id]
  );
  return rowToTeamMember(rows[0]);
}

async function touchTeamMemberLastLogin(id) {
  await pool.query('UPDATE team_members SET last_login_at = now() WHERE id = $1', [id]).catch(() => {});
}

// ═══════════════════════════════════════════════════════════════════════════
// In-app notification center — schema_notifications_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToNotification(row) {
  if (!row) return null;
  return {
    id:        row.id,
    type:      row.type,
    title:     row.title,
    body:      row.body,
    data:      row.data,
    readAt:    row.read_at,
    createdAt: row.created_at,
  };
}

// Fire-and-forget from the caller's perspective (see services/notifications.js)
// — this is the durable in-app fallback for email/push, so it deliberately
// resolves the creator by username itself rather than requiring the caller
// to already have a creator_id on hand at every call site.
async function createNotification(creatorUsername, { type, title, body, data }) {
  const { rows } = await pool.query(
    `INSERT INTO creator_notifications (creator_id, type, title, body, data)
     VALUES ((SELECT id FROM creators WHERE username = $1), $2, $3, $4, $5)
     RETURNING *`,
    [creatorUsername, type, title, body || null, data ? JSON.stringify(data) : null]
  );
  return rowToNotification(rows[0]);
}

async function listNotificationsForCreator(username, { limit = 50, unreadOnly = false } = {}) {
  const { rows } = await pool.query(
    `SELECT n.* FROM creator_notifications n
     JOIN creators c ON c.id = n.creator_id
     WHERE c.username = $1 ${unreadOnly ? 'AND n.read_at IS NULL' : ''}
     ORDER BY n.created_at DESC LIMIT $2`,
    [username, limit]
  );
  return rows.map(rowToNotification);
}

async function countUnreadNotifications(username) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM creator_notifications n
     JOIN creators c ON c.id = n.creator_id
     WHERE c.username = $1 AND n.read_at IS NULL`,
    [username]
  );
  return rows[0].count;
}

async function markNotificationRead(username, id) {
  const { rows } = await pool.query(
    `UPDATE creator_notifications n SET read_at = now()
     FROM creators c WHERE c.id = n.creator_id AND c.username = $1 AND n.id = $2 AND n.read_at IS NULL
     RETURNING n.*`,
    [username, id]
  );
  return rowToNotification(rows[0]);
}

async function markAllNotificationsRead(username) {
  const { rows } = await pool.query(
    `UPDATE creator_notifications n SET read_at = now()
     FROM creators c WHERE c.id = n.creator_id AND c.username = $1 AND n.read_at IS NULL
     RETURNING n.id`,
    [username]
  );
  return rows.length;
}

// ═══════════════════════════════════════════════════════════════════════════
// Fan follows — schema_fan_follows_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

// Idempotent by design (ON CONFLICT DO NOTHING) — a repeat follow is a
// no-op success, not an error, same convention used for retroactive-link
// sweeps elsewhere in this file. Returns null if the creator doesn't exist
// (or isn't discoverable) rather than throwing — routes/fans.js turns that
// into a 404, same shape as every other "not found" lookup in this module.
async function followCreator(fanId, creatorUsername) {
  const creatorRow = await pool.query(
    'SELECT id FROM creators WHERE username = $1',
    [creatorUsername]
  );
  if (!creatorRow.rows[0]) return null;

  const { rows } = await pool.query(
    `INSERT INTO fan_follows (fan_id, creator_id)
     VALUES ($1, $2)
     ON CONFLICT (fan_id, creator_id) DO UPDATE SET fan_id = EXCLUDED.fan_id
     RETURNING *`,
    [fanId, creatorRow.rows[0].id]
  );
  return rows[0];
}

async function unfollowCreator(fanId, creatorUsername) {
  const { rowCount } = await pool.query(
    `DELETE FROM fan_follows f
     USING creators c
     WHERE f.creator_id = c.id AND f.fan_id = $1 AND c.username = $2`,
    [fanId, creatorUsername]
  );
  return rowCount > 0;
}

async function isFollowingCreator(fanId, creatorUsername) {
  const { rows } = await pool.query(
    `SELECT 1 FROM fan_follows f
     JOIN creators c ON c.id = f.creator_id
     WHERE f.fan_id = $1 AND c.username = $2`,
    [fanId, creatorUsername]
  );
  return rows.length > 0;
}

// GET /api/fans/me/following — newest-followed first, same ordering
// convention as every other feed in this file.
async function listFollowedCreatorsForFan(fanId) {
  const { rows } = await pool.query(
    `SELECT c.username, c.display_name, c.avatar_url, f.created_at AS followed_at
     FROM fan_follows f
     JOIN creators c ON c.id = f.creator_id
     WHERE f.fan_id = $1
     ORDER BY f.created_at DESC`,
    [fanId]
  );
  return rows.map(r => ({
    username:    r.username,
    displayName: r.display_name,
    avatarUrl:   r.avatar_url,
    followedAt:  r.followed_at,
  }));
}

// The fan-out target list for services/fanFollows.js — every fan_id
// following this creator, used to notify (in-app + push) on "went live" /
// "goal reached" events. Returns bare fan ids rather than full rows since
// the caller only ever turns around and writes a notification per id.
async function listFollowerFanIdsForCreator(creatorUsername) {
  const { rows } = await pool.query(
    `SELECT f.fan_id FROM fan_follows f
     JOIN creators c ON c.id = f.creator_id
     WHERE c.username = $1`,
    [creatorUsername]
  );
  return rows.map(r => r.fan_id);
}

// Cheap count for creator-facing display (e.g. a future "X followers" on
// the dashboard/profile) — kept separate from listFollowerFanIdsForCreator
// so a UI badge doesn't have to pull every fan id just to show a number.
async function countFollowers(creatorUsername) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM fan_follows f
     JOIN creators c ON c.id = f.creator_id
     WHERE c.username = $1`,
    [creatorUsername]
  );
  return rows[0].count;
}

// ═══════════════════════════════════════════════════════════════════════════
// Fan in-app notification center — schema_fan_notifications_migration.sql
// ═══════════════════════════════════════════════════════════════════════════
//
// Direct mirror of the creator_notifications functions above (createNotification/
// listNotificationsForCreator/countUnreadNotifications/markNotificationRead/
// markAllNotificationsRead) — same shapes, same conventions, keyed by fan_id
// instead of resolving a creator username, since callers here
// (services/fanFollows.js) already have the fan id from listFollowerFanIdsForCreator.

function rowToFanNotification(row) {
  if (!row) return null;
  return {
    id:        row.id,
    type:      row.type,
    title:     row.title,
    body:      row.body,
    data:      row.data,
    readAt:    row.read_at,
    createdAt: row.created_at,
  };
}

async function createFanNotification(fanId, { type, title, body, data }) {
  const { rows } = await pool.query(
    `INSERT INTO fan_notifications (fan_id, type, title, body, data)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [fanId, type, title, body || null, data ? JSON.stringify(data) : null]
  );
  return rowToFanNotification(rows[0]);
}

async function listNotificationsForFan(fanId, { limit = 50, unreadOnly = false } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM fan_notifications
     WHERE fan_id = $1 ${unreadOnly ? 'AND read_at IS NULL' : ''}
     ORDER BY created_at DESC LIMIT $2`,
    [fanId, limit]
  );
  return rows.map(rowToFanNotification);
}

async function countUnreadFanNotifications(fanId) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM fan_notifications WHERE fan_id = $1 AND read_at IS NULL`,
    [fanId]
  );
  return rows[0].count;
}

async function markFanNotificationRead(fanId, id) {
  const { rows } = await pool.query(
    `UPDATE fan_notifications SET read_at = now()
     WHERE fan_id = $1 AND id = $2 AND read_at IS NULL
     RETURNING *`,
    [fanId, id]
  );
  return rowToFanNotification(rows[0]);
}

async function markAllFanNotificationsRead(fanId) {
  const { rows } = await pool.query(
    `UPDATE fan_notifications SET read_at = now()
     WHERE fan_id = $1 AND read_at IS NULL
     RETURNING id`,
    [fanId]
  );
  return rows.length;
}

// ═══════════════════════════════════════════════════════════════════════════
// Dispute creator/team response — schema_dispute_creator_response_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

// respondedBy is a team member's email or the owner's own username —
// self-reported, same convention as dispute_queue.reviewer for admin actors.
async function recordDisputeCreatorResponse(id, creatorUsername, { note, respondedBy }) {
  const { rows } = await pool.query(
    `UPDATE dispute_queue d SET creator_response = $3, creator_response_at = now(), creator_response_by = $4, updated_at = now()
     FROM creators c WHERE c.id = d.creator_id AND d.id = $1 AND c.username = $2
     RETURNING *, (SELECT username FROM creators WHERE id = d.creator_id) AS creator_username`,
    [id, creatorUsername, note, respondedBy]
  );
  return rowToDispute(rows[0]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Livestream platform links — schema_livestream_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToLivestreamLink(row) {
  if (!row) return null;
  return {
    id:                row.id,
    platform:          row.platform,
    platformChannelId: row.platform_channel_id,
    platformLogin:     row.platform_login,
    subscriptionId:    row.subscription_id,
    isLive:            row.is_live,
    lastEventAt:       row.last_event_at,
    lastPolledAt:      row.last_polled_at,
    createdAt:         row.created_at,
  };
}

// `platform` defaults to 'twitch' for backward compatibility with the
// original single-platform (Twitch-only) call sites — schema_youtube_livestream_migration.sql
// moved uniqueness from (creator_id) to (creator_id, platform), so a
// creator can now hold one link per platform simultaneously.
async function upsertLivestreamLink(username, { platform = 'twitch', platformChannelId, platformLogin, subscriptionId }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot link livestream — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO creator_livestream_links (creator_id, platform, platform_channel_id, platform_login, subscription_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (creator_id, platform) DO UPDATE SET
       platform_channel_id = EXCLUDED.platform_channel_id,
       platform_login = EXCLUDED.platform_login, subscription_id = EXCLUDED.subscription_id
     RETURNING *`,
    [creatorRow.rows[0].id, platform, platformChannelId, platformLogin, subscriptionId || null]
  );
  return rowToLivestreamLink(rows[0]);
}

// `platform` defaults to 'twitch' — same backward-compat reasoning as
// upsertLivestreamLink. Use listLivestreamLinksForCreator() to get every
// platform a creator has linked at once.
async function getLivestreamLinkForCreator(username, platform = 'twitch') {
  const { rows } = await pool.query(
    `SELECT l.* FROM creator_livestream_links l JOIN creators c ON c.id = l.creator_id
     WHERE c.username = $1 AND l.platform = $2`,
    [username, platform]
  );
  return rowToLivestreamLink(rows[0]);
}

async function listLivestreamLinksForCreator(username) {
  const { rows } = await pool.query(
    `SELECT l.* FROM creator_livestream_links l JOIN creators c ON c.id = l.creator_id
     WHERE c.username = $1 ORDER BY l.platform`,
    [username]
  );
  return rows.map(rowToLivestreamLink);
}

// Used by the YouTube poll scheduler (services/livestream.js) to fetch
// every linked channel for a platform in one query, rather than one query
// per creator.
async function listLivestreamLinksByPlatform(platform) {
  const { rows } = await pool.query(
    `SELECT l.*, c.username FROM creator_livestream_links l
     JOIN creators c ON c.id = l.creator_id WHERE l.platform = $1`,
    [platform]
  );
  return rows;
}

async function getLivestreamLinkByChannelId(platformChannelId, platform) {
  const { rows } = await pool.query(
    platform
      ? `SELECT l.*, c.username FROM creator_livestream_links l
         JOIN creators c ON c.id = l.creator_id WHERE l.platform_channel_id = $1 AND l.platform = $2`
      : `SELECT l.*, c.username FROM creator_livestream_links l
         JOIN creators c ON c.id = l.creator_id WHERE l.platform_channel_id = $1`,
    platform ? [platformChannelId, platform] : [platformChannelId]
  );
  return rows[0] || null;
}

async function setLivestreamLiveStatus(platformChannelId, isLive, platform) {
  const { rows } = await pool.query(
    platform
      ? `UPDATE creator_livestream_links SET is_live = $2, last_event_at = now(), last_polled_at = now()
         WHERE platform_channel_id = $1 AND platform = $3 RETURNING *`
      : `UPDATE creator_livestream_links SET is_live = $2, last_event_at = now(), last_polled_at = now()
         WHERE platform_channel_id = $1 RETURNING *`,
    platform ? [platformChannelId, isLive, platform] : [platformChannelId, isLive]
  );
  return rowToLivestreamLink(rows[0]);
}

async function touchLivestreamPolled(id) {
  await pool.query('UPDATE creator_livestream_links SET last_polled_at = now() WHERE id = $1', [id]).catch(() => {});
}

async function deleteLivestreamLink(username, platform = 'twitch') {
  const { rows } = await pool.query(
    `DELETE FROM creator_livestream_links l USING creators c
     WHERE c.id = l.creator_id AND c.username = $1 AND l.platform = $2 RETURNING l.*`,
    [username, platform]
  );
  return rowToLivestreamLink(rows[0]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Weekly earnings digest — schema_earnings_digest_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

// Creators who haven't been sent a digest in over `staleDays` (or never),
// have an email on file, and have earned at least one completed tip
// ever (no point emailing a digest to an account with zero activity).
async function listCreatorsDueForDigest(staleDays = 7) {
  const { rows } = await pool.query(
    `SELECT DISTINCT c.username, c.email, c.currency FROM creators c
     JOIN transactions t ON t.creator_id = c.id AND t.type = 'tip' AND t.status = 'completed'
     WHERE c.email IS NOT NULL
       AND (c.last_digest_sent_at IS NULL OR c.last_digest_sent_at < now() - ($1 || ' days')::interval)`,
    [staleDays]
  );
  return rows;
}

// Generic date-range earnings sum — same shape as getAnnualEarningsForCreator
// but for an arbitrary window, used by the weekly digest.
async function getEarningsForCreatorInRange(username, start, end) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(creator_receives), 0) AS total_earnings, COUNT(*) AS tip_count
     FROM transactions t JOIN creators c ON c.id = t.creator_id
     WHERE c.username = $1 AND t.type = 'tip' AND t.status = 'completed'
       AND t.created_at >= $2 AND t.created_at < $3`,
    [username, start, end]
  );
  return { totalEarnings: rows[0].total_earnings, tipCount: Number(rows[0].tip_count) };
}

async function markDigestSent(username) {
  await pool.query('UPDATE creators SET last_digest_sent_at = now() WHERE username = $1', [username]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Admin risk dashboard (read-only aggregation, no new table)
// ═══════════════════════════════════════════════════════════════════════════

// One row per creator with at least one risk signal (a decline, a
// dispute, or a non-approved KYC status) — deliberately NOT every
// creator, so the dashboard stays useful as the platform grows instead of
// listing thousands of clean accounts. Sorted worst-first.
async function getAdminRiskDashboard(limit = 100) {
  const { rows } = await pool.query(
    `SELECT c.username, c.email, c.country, c.kyc_status,
            COUNT(*) FILTER (WHERE t.type = 'tip' AND t.status = 'failed') AS decline_count,
            (SELECT COUNT(*) FROM dispute_queue d WHERE d.creator_id = c.id) AS dispute_count,
            (SELECT COUNT(*) FROM refunds r WHERE r.creator_id = c.id) AS refund_count
     FROM creators c
     LEFT JOIN transactions t ON t.creator_id = c.id
     GROUP BY c.id
     HAVING COUNT(*) FILTER (WHERE t.type = 'tip' AND t.status = 'failed') > 0
         OR (SELECT COUNT(*) FROM dispute_queue d WHERE d.creator_id = c.id) > 0
         OR (SELECT COUNT(*) FROM refunds r WHERE r.creator_id = c.id) > 0
         OR c.kyc_status IN ('pending', 'rejected')
     ORDER BY dispute_count DESC, decline_count DESC
     LIMIT $1`,
    [limit]
  );
  return rows;
}

// ═══════════════════════════════════════════════════════════════════════════
// Creator/fan direct messaging — see schema_messaging_migration.sql and
// services/messaging.js for the gating/notification logic that sits on top
// of these. Fan-initiated only: startConversation() is the only creator/fan
// path that creates a row here, and it requires hasFanTippedCreator() to
// return true first (checked by the caller in services/messaging.js, not
// here — this module stays a thin DB layer, same convention as everywhere
// else in this file).
// ═══════════════════════════════════════════════════════════════════════════

function rowToConversation(row) {
  if (!row) return null;
  return {
    id:                 row.id,
    creatorId:          row.creator_id,
    fanId:              row.fan_id,
    blockedByCreator:   row.blocked_by_creator,
    blockedByFan:       row.blocked_by_fan,
    creatorUnreadCount: row.creator_unread_count,
    fanUnreadCount:     row.fan_unread_count,
    lastMessageAt:      row.last_message_at,
    createdAt:          row.created_at,
    updatedAt:          row.updated_at,
    // Only present when the row came from a query that joined them in
    // (list/get helpers below) — undefined otherwise, same optional-join
    // convention as rowToTransaction's creator_username.
    creatorUsername:    row.creator_username,
    fanDisplayName:      row.fan_display_name,
    fanEmail:            row.fan_email,
  };
}

function rowToMessage(row) {
  if (!row) return null;
  return {
    id:             row.id,
    conversationId: row.conversation_id,
    senderType:     row.sender_type, // 'creator' | 'fan' | 'system'
    body:           row.body,
    // Metadata only, never the bytea payload itself — listMessages() would
    // otherwise ship every image in a thread on every poll. The actual
    // bytes are fetched on demand via getMessageAttachment(), one message
    // at a time, from the dedicated attachment routes in routes/messages.js.
    hasAttachment:    row.attachment_data != null,
    attachmentMime:   row.attachment_mime || null,
    attachmentSize:   row.attachment_size || null,
    // NULL for an ordinary human message — set only when this message is a
    // platform-generated order update or a human reply sent in the context
    // of a specific PHYSICAL order. See
    // schema_messaging_order_context_migration.sql.
    orderPurchaseId: row.order_purchase_id || null,
    readAt:         row.read_at,
    createdAt:      row.created_at,
  };
}

/**
 * True only if this fan has at least one completed tip on record to this
 * specific creator. The gate that decides whether a fan is allowed to
 * start a conversation — see the header note in
 * schema_messaging_migration.sql for why this exists.
 */
async function hasFanTippedCreator(fanId, creatorId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM transactions
     WHERE fan_id = $1 AND creator_id = $2 AND type = 'tip' AND status = 'completed'
     LIMIT 1`,
    [fanId, creatorId]
  );
  return rows.length > 0;
}

/**
 * Returns the existing creator/fan conversation, or creates one. Safe under
 * concurrent calls (e.g. a double-tap on "message creator") thanks to the
 * UNIQUE(creator_id, fan_id) constraint + ON CONFLICT — mirrors the
 * get-or-create idiom used for co-stream pairings.
 */
async function getOrCreateConversation(creatorId, fanId) {
  const { rows } = await pool.query(
    `INSERT INTO conversations (creator_id, fan_id)
     VALUES ($1, $2)
     ON CONFLICT (creator_id, fan_id) DO UPDATE SET updated_at = conversations.updated_at
     RETURNING *`,
    [creatorId, fanId]
  );
  return rowToConversation(rows[0]);
}

/** Fetches one conversation by id, joined out to creator username + fan identity for display. */
async function getConversationById(conversationId) {
  const { rows } = await pool.query(
    `SELECT conv.*, c.username AS creator_username, f.display_name AS fan_display_name, f.email AS fan_email
     FROM conversations conv
     JOIN creators c ON c.id = conv.creator_id
     JOIN fans f     ON f.id = conv.fan_id
     WHERE conv.id = $1`,
    [conversationId]
  );
  return rowToConversation(rows[0]);
}

async function listConversationsForCreator(creatorId, { limit = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT conv.*, f.display_name AS fan_display_name, f.email AS fan_email
     FROM conversations conv
     JOIN fans f ON f.id = conv.fan_id
     WHERE conv.creator_id = $1
     ORDER BY conv.last_message_at DESC NULLS LAST
     LIMIT $2`,
    [creatorId, limit]
  );
  return rows.map(rowToConversation);
}

async function listConversationsForFan(fanId, { limit = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT conv.*, c.username AS creator_username
     FROM conversations conv
     JOIN creators c ON c.id = conv.creator_id
     WHERE conv.fan_id = $1
     ORDER BY conv.last_message_at DESC NULLS LAST
     LIMIT $2`,
    [fanId, limit]
  );
  return rows.map(rowToConversation);
}

async function listMessages(conversationId, { limit = 100 } = {}) {
  // Deliberately NOT `SELECT *` — attachment_data is a bytea column that
  // can hold a multi-MB image; a thread listing only needs to know an
  // attachment exists (attachment_mime/attachment_size), not carry every
  // image's bytes over the wire on each poll. See rowToMessage() and
  // getMessageAttachment() below.
  const { rows } = await pool.query(
    `SELECT id, conversation_id, sender_type, body, read_at, created_at,
            attachment_mime, attachment_size,
            (attachment_data IS NOT NULL) AS has_attachment
     FROM messages WHERE conversation_id = $1
     ORDER BY created_at ASC LIMIT $2`,
    [conversationId, limit]
  );
  return rows.map(row => ({
    id:             row.id,
    conversationId: row.conversation_id,
    senderType:     row.sender_type,
    body:           row.body,
    hasAttachment:  row.has_attachment,
    attachmentMime: row.attachment_mime || null,
    attachmentSize: row.attachment_size || null,
    readAt:         row.read_at,
    createdAt:      row.created_at,
  }));
}

/**
 * Inserts a message and, in the same statement set, bumps the
 * conversation's last_message_at and the RECIPIENT's unread counter (a
 * creator's message increments fan_unread_count, and vice versa) — never
 * the sender's own counter, since a sender's messages start out read by
 * definition. Two statements, not a trigger, so the behavior stays visible
 * in application code the way every other write in this file is (see
 * DEPLOY_SAFETY.md's general preference for explicit app-level logic over
 * DB-side magic).
 */
/**
 * @param {object|null} attachment - { data: Buffer, mime: string, size: number } or null.
 *   Already validated (size cap, mime whitelist) by the caller — see
 *   MAX_ATTACHMENT_BYTES / ALLOWED_ATTACHMENT_MIMES in services/messaging.js;
 *   this stays a thin DB layer, same convention as everywhere else here.
 */
/**
 * @param {string} conversationId
 * @param {string} senderType - 'creator' | 'fan' | 'system'
 * @param {string} body
 * @param {object|null} attachment
 * @param {string|null} orderPurchaseId - tags this message as being about
 *   a specific PHYSICAL order (see schema_messaging_order_context_migration
 *   .sql). NULL for an ordinary, order-unrelated message.
 */
async function insertMessage(conversationId, senderType, body, attachment = null, orderPurchaseId = null) {
  // A human message only needs to wake up the OTHER party. A 'system'
  // message (order placed / shipped / delivered) is platform-generated,
  // not authored by either side, and is relevant information for whoever
  // didn't just trigger the status change themselves — in practice that's
  // almost always the fan (a creator marking their own order "shipped"
  // doesn't need to be notified about it), so system messages bump the
  // fan's unread count. See services/messaging.js#postOrderUpdate, which
  // is the only caller that ever passes 'system'.
  const unreadColumn = senderType === 'creator' ? 'fan_unread_count' : 'creator_unread_count';
  const { rows } = await pool.query(
    `INSERT INTO messages (conversation_id, sender_type, body, attachment_data, attachment_mime, attachment_size, order_purchase_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      conversationId, senderType, body,
      attachment ? attachment.data : null,
      attachment ? attachment.mime : null,
      attachment ? attachment.size : null,
      orderPurchaseId,
    ]
  );
  await pool.query(
    `UPDATE conversations
     SET last_message_at = now(), updated_at = now(), ${unreadColumn} = ${unreadColumn} + 1
     WHERE id = $1`,
    [conversationId]
  );
  return rowToMessage(rows[0]);
}

/**
 * Every message tagged to one specific order — the fan/creator's shared
 * delivery-coordination history for that purchase, oldest first. Used by
 * GET /api/products/manage/orders/:purchaseId/messages and its fan-side
 * mirror so an order detail view can show "what's been said about this
 * order" without pulling in the rest of the creator/fan inbox.
 */
async function listMessagesForOrder(purchaseId, { limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM messages
     WHERE order_purchase_id = $1
     ORDER BY created_at ASC
     LIMIT $2`,
    [purchaseId, limit]
  );
  return rows.map(rowToMessage);
}

/**
 * Marks every unread message from the OTHER party as read, and zeroes the
 * reader's own unread counter. `readerType` is who's doing the reading
 * ('creator' viewing their inbox, or 'fan' viewing theirs) — messages
 * they sent themselves are never touched.
 */
async function markConversationRead(conversationId, readerType) {
  const otherSenderType = readerType === 'creator' ? 'fan' : 'creator';
  const unreadColumn    = readerType === 'creator' ? 'creator_unread_count' : 'fan_unread_count';
  await pool.query(
    `UPDATE messages SET read_at = now()
     WHERE conversation_id = $1 AND sender_type = $2 AND read_at IS NULL`,
    [conversationId, otherSenderType]
  );
  await pool.query(
    `UPDATE conversations SET ${unreadColumn} = 0 WHERE id = $1`,
    [conversationId]
  );
}

async function setConversationBlocked(conversationId, blocked) {
  const { rows } = await pool.query(
    `UPDATE conversations SET blocked_by_creator = $2, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [conversationId, blocked]
  );
  return rowToConversation(rows[0]);
}

/** Fan-side mirror of setConversationBlocked() — see blocked_by_fan in schema_messaging_v2_migration.sql. */
async function setConversationBlockedByFan(conversationId, blocked) {
  const { rows } = await pool.query(
    `UPDATE conversations SET blocked_by_fan = $2, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [conversationId, blocked]
  );
  return rowToConversation(rows[0]);
}

/**
 * Fetches the raw attachment bytes for one message, along with the
 * conversation id they belong to (so the route layer can re-check the
 * requester actually owns that conversation before streaming anything —
 * same "id alone is not authorization" rule as every other handler in
 * routes/messages.js). Returns null if the message has no attachment.
 */
async function getMessageAttachment(messageId) {
  const { rows } = await pool.query(
    `SELECT conversation_id, attachment_data, attachment_mime, attachment_size
     FROM messages WHERE id = $1 AND attachment_data IS NOT NULL`,
    [messageId]
  );
  if (!rows[0]) return null;
  return {
    conversationId: rows[0].conversation_id,
    data:           rows[0].attachment_data,
    mime:           rows[0].attachment_mime,
    size:           rows[0].attachment_size,
  };
}

/** Cheap poll target for a creator dashboard unread badge — sums across all their conversations. */
async function countUnreadMessagesForCreator(creatorId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(creator_unread_count), 0) AS count FROM conversations WHERE creator_id = $1`,
    [creatorId]
  );
  return Number(rows[0].count);
}

// ── Abuse reports — see message_reports in schema_messaging_v2_migration.sql
// and the /api/admin/message-reports queue in routes/admin.js (same shape
// as the dispute queue: list open items, resolve one at a time). ──────────

function rowToMessageReport(row) {
  if (!row) return null;
  return {
    id:               row.id,
    conversationId:   row.conversation_id,
    messageId:        row.message_id,
    reportedBy:       row.reported_by, // 'creator' | 'fan'
    reason:           row.reason,
    status:           row.status, // 'open' | 'resolved'
    resolvedBy:       row.resolved_by,
    resolutionNote:   row.resolution_note,
    createdAt:        row.created_at,
    resolvedAt:       row.resolved_at,
    // Only present when the row came from listMessageReports()'s join.
    creatorUsername:  row.creator_username,
    fanDisplayName:   row.fan_display_name,
  };
}

async function insertMessageReport(conversationId, reportedBy, reason, messageId = null) {
  const { rows } = await pool.query(
    `INSERT INTO message_reports (conversation_id, message_id, reported_by, reason)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [conversationId, messageId, reportedBy, reason]
  );
  return rowToMessageReport(rows[0]);
}

/** ?status=open|resolved|all — defaults to 'open', same convention as listDisputes(). */
async function listMessageReports({ status = 'open', limit = 200 } = {}) {
  const clauses = [];
  const params = [];
  if (status && status !== 'all') {
    params.push(status);
    clauses.push(`mr.status = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);

  const { rows } = await pool.query(
    `SELECT mr.*, c.username AS creator_username, f.display_name AS fan_display_name
     FROM message_reports mr
     JOIN conversations conv ON conv.id = mr.conversation_id
     JOIN creators c ON c.id = conv.creator_id
     JOIN fans f     ON f.id = conv.fan_id
     ${where}
     ORDER BY mr.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  return rows.map(rowToMessageReport);
}

async function getMessageReport(id) {
  const { rows } = await pool.query('SELECT * FROM message_reports WHERE id = $1', [id]);
  return rowToMessageReport(rows[0]);
}

async function resolveMessageReport(id, { resolvedBy, note }) {
  const { rows } = await pool.query(
    `UPDATE message_reports
     SET status = 'resolved', resolved_by = $2, resolution_note = $3, resolved_at = now()
     WHERE id = $1 RETURNING *`,
    [id, resolvedBy, note || null]
  );
  return rowToMessageReport(rows[0]);
}

// ═══════════════════════════════════════════════════════════════════════════
// Multistream relay — see schema_relay_destinations_migration.sql
// ═══════════════════════════════════════════════════════════════════════════

function rowToRelayDestination(row) {
  if (!row) return null;
  return {
    id:                  row.id,
    creatorId:           row.creator_id,
    platform:            row.platform,
    label:               row.label,
    rtmpUrlEncrypted:    row.rtmp_url_encrypted,
    streamKeyEncrypted:  row.stream_key_encrypted,
    enabled:             row.enabled,
    createdAt:           row.created_at,
    updatedAt:           row.updated_at,
  };
}

/**
 * Inserts a new relay destination. Throws with `isDuplicatePlatform: true`
 * if the creator already has a destination configured for this named
 * platform (the partial unique index doesn't apply to 'custom' — see the
 * migration's header comment) — the route layer turns that into a 409.
 */
async function addRelayDestination(username, { platform, label, rtmpUrlEncrypted, streamKeyEncrypted, enabled = true }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1 AND deleted_at IS NULL', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot add relay destination — creator @${username} not found.`);

  try {
    const { rows } = await pool.query(
      `INSERT INTO relay_destinations (creator_id, platform, label, rtmp_url_encrypted, stream_key_encrypted, enabled)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [creatorRow.rows[0].id, platform, label || null, rtmpUrlEncrypted, streamKeyEncrypted, enabled]
    );
    return rowToRelayDestination(rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      const dupErr = new Error(`A ${platform} destination is already configured — edit or remove it instead.`);
      dupErr.isDuplicatePlatform = true;
      throw dupErr;
    }
    throw err;
  }
}

async function listRelayDestinationsForCreator(username) {
  const { rows } = await pool.query(
    `SELECT rd.* FROM relay_destinations rd
     JOIN creators c ON c.id = rd.creator_id
     WHERE c.username = $1 AND c.deleted_at IS NULL
     ORDER BY rd.created_at ASC`,
    [username]
  );
  return rows.map(rowToRelayDestination);
}

/** Ownership-checked single-row fetch — id alone is never treated as authorization. */
async function getRelayDestinationById(username, id) {
  const { rows } = await pool.query(
    `SELECT rd.* FROM relay_destinations rd
     JOIN creators c ON c.id = rd.creator_id
     WHERE c.username = $1 AND c.deleted_at IS NULL AND rd.id = $2`,
    [username, id]
  );
  return rowToRelayDestination(rows[0]);
}

/**
 * Partial update — only the fields present in `fields` are changed.
 * Ownership-checked via the same join as getRelayDestinationById.
 */
async function updateRelayDestination(username, id, fields) {
  const settable = {
    label: 'label',
    rtmpUrlEncrypted: 'rtmp_url_encrypted',
    streamKeyEncrypted: 'stream_key_encrypted',
    enabled: 'enabled',
  };
  const setClauses = [];
  const params = [];
  for (const [key, column] of Object.entries(settable)) {
    if (fields[key] !== undefined) {
      params.push(fields[key]);
      setClauses.push(`${column} = $${params.length}`);
    }
  }
  if (setClauses.length === 0) {
    return getRelayDestinationById(username, id);
  }
  setClauses.push('updated_at = now()');

  params.push(username, id);
  try {
    const { rows } = await pool.query(
      `UPDATE relay_destinations rd SET ${setClauses.join(', ')}
       FROM creators c
       WHERE c.id = rd.creator_id AND c.username = $${params.length - 1} AND c.deleted_at IS NULL AND rd.id = $${params.length}
       RETURNING rd.*`,
      params
    );
    return rowToRelayDestination(rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      const dupErr = new Error('A destination for that platform is already configured.');
      dupErr.isDuplicatePlatform = true;
      throw dupErr;
    }
    throw err;
  }
}

async function deleteRelayDestination(username, id) {
  const { rows } = await pool.query(
    `DELETE FROM relay_destinations rd USING creators c
     WHERE c.id = rd.creator_id AND c.username = $1 AND c.deleted_at IS NULL AND rd.id = $2
     RETURNING rd.*`,
    [username, id]
  );
  return rowToRelayDestination(rows[0]);
}

/**
 * Everything the relay server needs in one call: whether the creator is
 * on an active multistream subscription, and their currently-enabled
 * destinations (still encrypted here — decryption happens in the route
 * layer via services/relayDestinations.js, kept out of this
 * persistence-only module same as every other secret in this file).
 * Returns null if the username doesn't resolve to a real, non-deleted
 * creator at all.
 */
async function getRelayFanoutStatus(username) {
  const creator = await pool.query(
    'SELECT id FROM creators WHERE username = $1 AND deleted_at IS NULL',
    [username]
  );
  if (!creator.rows[0]) return null;
  const creatorId = creator.rows[0].id;

  const subRow = await pool.query(
    'SELECT status, current_period_end FROM platform_subscriptions WHERE creator_id = $1',
    [creatorId]
  );
  const active = subRow.rows[0]?.status === 'active';

  // Only fetched when the tier is active — a creator may configure
  // destinations before paying (routes/relay.js's Group 1 CRUD doesn't
  // require an active subscription), but the relay server must never
  // receive real fan-out targets for a creator who isn't on the paid
  // tier. Skipping the query entirely (rather than fetching then
  // discarding) also means an inactive creator's destinations are never
  // decrypted on this path at all.
  const destRows = active
    ? await pool.query(
        `SELECT * FROM relay_destinations WHERE creator_id = $1 AND enabled = true ORDER BY created_at ASC`,
        [creatorId]
      )
    : { rows: [] };

  return {
    username,
    tier: active ? 'multistream' : 'free',
    active,
    currentPeriodEnd: subRow.rows[0]?.current_period_end || null,
    destinations: destRows.rows.map(rowToRelayDestination),
  };
}

function rowToPlatformSubscription(row) {
  if (!row) return null;
  return {
    id:                     row.id,
    creatorId:              row.creator_id,
    tier:                   row.tier,
    status:                 row.status,
    provider:               row.provider,
    providerCustomerId:     row.provider_customer_id,
    providerSubscriptionId: row.provider_subscription_id,
    checkoutSessionId:      row.checkout_session_id,
    currentPeriodEnd:       row.current_period_end,
    cancelAtPeriodEnd:      row.cancel_at_period_end,
    cancelledAt:            row.cancelled_at,
    createdAt:              row.created_at,
    updatedAt:              row.updated_at,
  };
}

/**
 * Creates (or resets, for a creator re-subscribing after a prior
 * cancellation) the platform_subscriptions row when a Checkout Session is
 * created — status starts 'incomplete' until checkout.session.completed
 * confirms it. Route layer is responsible for refusing to call this when
 * the creator already has an 'active' row (see routes/relay.js).
 */
async function upsertPlatformSubscriptionCheckout(username, checkoutSessionId) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1 AND deleted_at IS NULL', [username]);
  if (!creatorRow.rows[0]) throw new Error(`Cannot start multistream checkout — creator @${username} not found.`);

  const { rows } = await pool.query(
    `INSERT INTO platform_subscriptions (creator_id, tier, status, checkout_session_id)
     VALUES ($1, 'multistream', 'incomplete', $2)
     ON CONFLICT (creator_id) DO UPDATE SET
       status = 'incomplete', checkout_session_id = EXCLUDED.checkout_session_id, updated_at = now()
     RETURNING *`,
    [creatorRow.rows[0].id, checkoutSessionId]
  );
  return rowToPlatformSubscription(rows[0]);
}

async function getPlatformSubscriptionByCreatorUsername(username) {
  const { rows } = await pool.query(
    `SELECT ps.* FROM platform_subscriptions ps
     JOIN creators c ON c.id = ps.creator_id
     WHERE c.username = $1 AND c.deleted_at IS NULL`,
    [username]
  );
  return rowToPlatformSubscription(rows[0]);
}

async function getPlatformSubscriptionByProviderId(providerSubscriptionId) {
  const { rows } = await pool.query(
    `SELECT ps.*, c.username AS creator_username FROM platform_subscriptions ps
     JOIN creators c ON c.id = ps.creator_id
     WHERE ps.provider_subscription_id = $1`,
    [providerSubscriptionId]
  );
  if (!rows[0]) return null;
  return { ...rowToPlatformSubscription(rows[0]), creatorUsername: rows[0].creator_username };
}

/**
 * Fired on checkout.session.completed — matched by creatorUsername
 * (client_reference_id/metadata), same pattern as fan subscriptions'
 * subscriptionId.
 *
 * Upserts rather than only updating: the normal flow always has a row
 * here already (upsertPlatformSubscriptionCheckout creates it, 'incomplete',
 * before Stripe Checkout is even shown), but the webhook is the source of
 * truth for billing state and must not silently no-op if that row is ever
 * missing — a stale UPDATE-only query here previously matched zero rows,
 * returned null, and the webhook handler (routes/webhooks.js) logged
 * success and notified the creator anyway, so multistream would appear
 * activated in the logs while actually staying off. Caught by
 * tests/relayRoutes.test.js.
 */
async function activatePlatformSubscription(username, { providerCustomerId, providerSubscriptionId, currentPeriodEnd }) {
  const creatorRow = await pool.query('SELECT id FROM creators WHERE username = $1 AND deleted_at IS NULL', [username]);
  if (!creatorRow.rows[0]) {
    console.error(`[db] activatePlatformSubscription: creator @${username} not found — cannot activate multistream.`);
    return null;
  }

  const { rows } = await pool.query(
    `INSERT INTO platform_subscriptions
       (creator_id, tier, status, provider_customer_id, provider_subscription_id, current_period_end)
     VALUES ($1, 'multistream', 'active', $2, $3, $4)
     ON CONFLICT (creator_id) DO UPDATE SET
       status = 'active', provider_customer_id = EXCLUDED.provider_customer_id,
       provider_subscription_id = EXCLUDED.provider_subscription_id,
       current_period_end = COALESCE(EXCLUDED.current_period_end, platform_subscriptions.current_period_end),
       cancelled_at = NULL, cancel_at_period_end = false, updated_at = now()
     RETURNING *`,
    [creatorRow.rows[0].id, providerCustomerId, providerSubscriptionId, currentPeriodEnd || null]
  );
  return rowToPlatformSubscription(rows[0]);
}

/** Fired on invoice.paid / invoice.payment_failed / customer.subscription.deleted, matched by Stripe subscription id. */
async function updatePlatformSubscriptionStatus(providerSubscriptionId, { status, currentPeriodEnd, cancelledAt }) {
  const setClauses = ['status = $2', 'updated_at = now()'];
  const params = [providerSubscriptionId, status];
  if (currentPeriodEnd !== undefined) {
    params.push(currentPeriodEnd);
    setClauses.push(`current_period_end = $${params.length}`);
  }
  if (cancelledAt !== undefined) {
    params.push(cancelledAt);
    setClauses.push(`cancelled_at = $${params.length}`);
  }
  const { rows } = await pool.query(
    `UPDATE platform_subscriptions SET ${setClauses.join(', ')} WHERE provider_subscription_id = $1 RETURNING *`,
    params
  );
  return rowToPlatformSubscription(rows[0]);
}

async function setPlatformSubscriptionCancelAtPeriodEnd(username, cancelAtPeriodEnd) {
  const { rows } = await pool.query(
    `UPDATE platform_subscriptions ps SET cancel_at_period_end = $2, updated_at = now()
     FROM creators c WHERE c.id = ps.creator_id AND c.username = $1
     RETURNING ps.*`,
    [username, cancelAtPeriodEnd]
  );
  return rowToPlatformSubscription(rows[0]);
}
